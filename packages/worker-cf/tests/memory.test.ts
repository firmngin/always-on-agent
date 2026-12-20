/**
 * Long-term memory (`src/runtime/memory.ts` + the `memory` internal tool).
 *
 * The unit cases run against real SQLite through the self-hosted D1 shim, so the
 * DDL, the numbered placeholders, the upsert and the LIKE search are the real
 * statements both hosts execute. The harness case drives two wakes against one
 * database: the first turn saves a note, a later turn reads it back.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { openDatabase } from '../../agent-selfhost/src/sqlite.ts'
import {
  deleteMemory,
  getMemory,
  memoryExcerpt,
  memorySearchLimit,
  MEMORY_DEFAULT_NAMESPACE,
  MEMORY_MAX_KEY_CHARS,
  MEMORY_MAX_NAMESPACE_CHARS,
  MEMORY_MAX_VALUE_BYTES,
  MEMORY_SEARCH_EXCERPT_CHARS,
  MEMORY_SEARCH_MAX_LIMIT,
  saveMemory,
  searchMemory,
  type MemoryStore,
} from '../src/runtime/memory.ts'
import {
  createAgentRuntimeTools,
  MEMORY_TOOL,
  withoutInternalNames,
} from '../src/pi/agent-tools.ts'
import {
  AGENT_ID,
  WORKSPACE_ID,
  completionText,
  completionToolCall,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'

const OTHER_AGENT_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
const OTHER_WORKSPACE_ID = 'aaaaaaaa-1111-4222-8333-444444444444'

function newDb(): D1Database {
  return openDatabase(':memory:') as unknown as D1Database
}

function store(db: D1Database, agentId = AGENT_ID, workspaceId = WORKSPACE_ID): MemoryStore {
  return { db, workspaceId, agentId }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

test('a note round-trips under the default namespace and a save replaces it', async () => {
  const db = newDb()
  const saved = await saveMemory(store(db), { key: 'pump', content: 'Pump A runs 4.2 hours a day.' }, Date.UTC(2026, 11, 20))
  assert.deepEqual(saved, {
    namespace: MEMORY_DEFAULT_NAMESPACE,
    key: 'pump',
    value: 'Pump A runs 4.2 hours a day.',
    updated_at: '2026-12-20T00:00:00.000Z',
  })
  assert.equal(MEMORY_DEFAULT_NAMESPACE, 'agent')

  const read = await getMemory(store(db), { key: 'pump' })
  assert.deepEqual(read, saved)
  assert.equal(await getMemory(store(db), { key: 'missing' }), null)

  // A second save under the same key is an update, not a duplicate.
  const replaced = await saveMemory(store(db), { key: 'pump', content: 'Pump A runs 3.5 hours a day.' }, Date.UTC(2026, 11, 21))
  assert.equal(replaced.value, 'Pump A runs 3.5 hours a day.')
  assert.equal(replaced.updated_at, '2026-12-21T00:00:00.000Z')
  assert.deepEqual(await getMemory(store(db), { key: 'pump' }), replaced)
})

test('namespaces, agents and workspaces cannot read each other', async () => {
  const db = newDb()
  await saveMemory(store(db), { key: 'pump', content: 'pump agent default' })
  await saveMemory(store(db), { namespace: 'projects', key: 'pump', content: 'pump project bucket' })
  await saveMemory(store(db, OTHER_AGENT_ID), { key: 'pump', content: 'pump other agent' })
  await saveMemory(store(db, AGENT_ID, OTHER_WORKSPACE_ID), { key: 'pump', content: 'pump other workspace' })

  assert.equal((await getMemory(store(db), { key: 'pump' }))?.value, 'pump agent default')
  assert.equal((await getMemory(store(db), { namespace: 'projects', key: 'pump' }))?.value, 'pump project bucket')
  assert.equal((await getMemory(store(db, OTHER_AGENT_ID), { key: 'pump' }))?.value, 'pump other agent')
  assert.equal((await getMemory(store(db, AGENT_ID, OTHER_WORKSPACE_ID), { key: 'pump' }))?.value, 'pump other workspace')

  // Search is scoped the same way and defaults to the agent namespace.
  const hits = await searchMemory(store(db), { query: 'pump' })
  assert.deepEqual(hits.map((hit) => hit.value), ['pump agent default'])
  const otherHits = await searchMemory(store(db, OTHER_AGENT_ID), { query: 'pump' })
  assert.deepEqual(otherHits.map((hit) => hit.value), ['pump other agent'])
})

test('search matches every word, newest first, bounded and excerpted', async () => {
  const db = newDb()
  const scope = store(db)
  await saveMemory(scope, { key: 'older', content: 'pump pressure threshold is 60' }, 1_000)
  await saveMemory(scope, { key: 'newer', content: 'pump pressure looks high today' }, 2_000)
  await saveMemory(scope, { key: 'flow', content: 'pump flow is normal' }, 3_000)
  const long = `needle ${'y'.repeat(MEMORY_SEARCH_EXCERPT_CHARS * 2)}`
  await saveMemory(scope, { key: 'long', content: long }, 4_000)

  const all = await searchMemory(scope, { query: 'pump pressure' })
  assert.deepEqual(all.map((hit) => hit.key), ['newer', 'older'], 'every word must match, newest first')

  const limited = await searchMemory(scope, { query: 'pump', limit: 1 })
  assert.deepEqual(limited.map((hit) => hit.key), ['flow'], 'limit keeps the newest note')

  assert.deepEqual(await searchMemory(scope, { query: 'nothing-matches' }), [])
  const longHit = await searchMemory(scope, { query: 'needle' })
  assert.equal(longHit.length, 1)
  assert.equal(longHit[0].value.length, MEMORY_SEARCH_EXCERPT_CHARS + 1)
  assert.ok(longHit[0].value.endsWith('…'))
  assert.equal((await getMemory(scope, { key: 'long' }))?.value, long, 'get returns the full note')

  assert.equal(memoryExcerpt('  a   b  '), 'a b')
  assert.equal(memorySearchLimit(undefined), 5)
  assert.equal(memorySearchLimit(0), 5)
  assert.equal(memorySearchLimit(99), MEMORY_SEARCH_MAX_LIMIT)
  assert.equal(memorySearchLimit(3), 3)
})

test('LIKE wildcards in a query are literals, not patterns', async () => {
  const db = newDb()
  const scope = store(db)
  await saveMemory(scope, { key: 'percent', content: 'progress is 100% done' })
  await saveMemory(scope, { key: 'plain', content: 'progress is 100 done' })
  await saveMemory(scope, { key: 'underscore', content: 'entity a_b is offline' })
  await saveMemory(scope, { key: 'letter', content: 'entity axb is offline' })

  assert.deepEqual((await searchMemory(scope, { query: '100%' })).map((hit) => hit.key), ['percent'])
  assert.deepEqual((await searchMemory(scope, { query: 'a_b' })).map((hit) => hit.key), ['underscore'])
})

test('delete removes exactly one note', async () => {
  const db = newDb()
  const scope = store(db)
  await saveMemory(scope, { key: 'keep', content: 'stays' })
  await saveMemory(scope, { key: 'drop', content: 'goes' })

  assert.equal(await deleteMemory(scope, { key: 'drop' }), true)
  assert.equal(await getMemory(scope, { key: 'drop' }), null)
  assert.equal(await deleteMemory(scope, { key: 'drop' }), false)
  assert.equal((await getMemory(scope, { key: 'keep' }))?.value, 'stays')
})

test('inputs are bounded in UTF-8 bytes with readable errors', async () => {
  const db = newDb()
  const scope = store(db)

  const exact = 'é'.repeat(MEMORY_MAX_VALUE_BYTES / 2)
  assert.equal((await saveMemory(scope, { key: 'exact', content: exact })).value.length, MEMORY_MAX_VALUE_BYTES / 2)
  await assert.rejects(
    async () => saveMemory(scope, { key: 'too-big', content: 'x'.repeat(MEMORY_MAX_VALUE_BYTES + 1) }),
    new RegExp(`at most ${MEMORY_MAX_VALUE_BYTES} bytes`),
  )
  await assert.rejects(async () => saveMemory(scope, { key: '', content: 'x' }), /"key" argument is required/)
  await assert.rejects(async () => saveMemory(scope, { key: 'k', content: '   ' }), /"content" argument is required/)
  await assert.rejects(
    async () => saveMemory(scope, { key: 'k', content: 'x', namespace: 'n'.repeat(MEMORY_MAX_NAMESPACE_CHARS + 1) }),
    new RegExp(`at most ${MEMORY_MAX_NAMESPACE_CHARS} fit`),
  )
  await assert.rejects(
    async () => saveMemory(scope, { key: 'k'.repeat(MEMORY_MAX_KEY_CHARS + 1), content: 'x' }),
    new RegExp(`at most ${MEMORY_MAX_KEY_CHARS} fit`),
  )
  await assert.rejects(async () => searchMemory(scope, { query: '   ' }), /"query" argument is required/)
  await assert.rejects(async () => getMemory(scope, { key: '  ' }), /"key" argument is required/)
})

// ---------------------------------------------------------------------------
// The internal tool
// ---------------------------------------------------------------------------

function memoryTool(chat: Parameters<typeof createAgentRuntimeTools>[0]['chat']): AgentTool {
  const tools = createAgentRuntimeTools({
    agentId: AGENT_ID,
    runId: '11111111-2222-4333-8444-555555555555',
    request: async () => ({ status: 200, body: '{}' }),
    chat,
  })
  const tool = tools.find((entry) => entry.name === MEMORY_TOOL)
  assert.ok(tool, 'the memory tool is offered with a chat store')
  return tool
}

test('the memory tool is offered only with chat storage and its name is reserved', () => {
  const withoutChat = createAgentRuntimeTools({
    agentId: AGENT_ID,
    runId: '11111111-2222-4333-8444-555555555555',
    request: async () => ({ status: 200, body: '{}' }),
  })
  assert.equal(withoutChat.some((tool) => tool.name === MEMORY_TOOL), false)

  const chat = { db: newDb(), workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId: AGENT_ID }
  const tool = memoryTool(chat)
  assert.equal(MEMORY_TOOL, 'memory')
  assert.equal(tool.executionMode, 'sequential', 'a write runs one at a time in its batch')
  // A workspace MCP server cannot take the name.
  assert.deepEqual(withoutInternalNames([{ name: MEMORY_TOOL }]), [])
})

test('the memory tool saves, reads, searches and deletes through the chat store', async () => {
  const db = newDb()
  const tool = memoryTool({ db, workspaceId: WORKSPACE_ID, agentId: AGENT_ID, conversationId: AGENT_ID })
  const text = async (args: unknown): Promise<string> => {
    const result = await tool.execute('call_memory', args)
    return (result.content[0] as { text?: string }).text || ''
  }

  assert.equal(
    await text({ action: 'save', key: 'pump', content: 'Pump A runs 4.2 hours a day.' }),
    'Saved memory "pump" in namespace "agent".',
  )
  assert.equal(
    await text({ action: 'save', namespace: 'projects', key: 'pump', content: 'Project pump B is offline.' }),
    'Saved memory "pump" in namespace "projects".',
  )

  const got = JSON.parse(await text({ action: 'get', key: 'pump' }))
  assert.deepEqual(got.memory, {
    namespace: 'agent',
    key: 'pump',
    value: 'Pump A runs 4.2 hours a day.',
    updated_at: got.memory.updated_at,
  })
  assert.match(await text({ action: 'get', key: 'missing' }), /No memory note named "missing" in namespace "agent"/)
  assert.match(await text({ action: 'get', namespace: 'projects', key: 'missing' }), /namespace "projects"/)

  const found = JSON.parse(await text({ action: 'search', query: 'pump' }))
  assert.deepEqual(found.memories.map((entry: { value: string }) => entry.value), ['Pump A runs 4.2 hours a day.'])
  assert.equal(await text({ action: 'search', query: 'no-such-word' }), 'No memory note matched.')

  assert.equal(await text({ action: 'delete', key: 'pump' }), 'Deleted memory note "pump".')
  assert.match(await text({ action: 'delete', key: 'pump' }), /No memory note named "pump"/)
  await assert.rejects(async () => tool.execute('call_bad', { action: 'forget' }), /action must be one of save, get, search or delete/)
})

// ---------------------------------------------------------------------------
// Through the engine, across two turns
// ---------------------------------------------------------------------------

test('a turn saves a memory note and a later turn reads it back', async () => {
  const db = newDb()

  const first = installMockBackend({
    chatDb: db,
    completions: [
      completionToolCall('call_mem_save', MEMORY_TOOL, {
        action: 'save',
        key: 'pump',
        content: 'Pump A runs 4.2 hours a day.',
      }),
      completionText('Noted.'),
    ],
  })
  try {
    await runWake(first.env)
    assert.equal(first.patches[0]?.body.status, 'succeeded')
    // The tool was offered to the model on the first request.
    const offered = JSON.parse(first.completions[0] || '{}') as { tools?: Array<{ function?: { name?: string } }> }
    assert.ok((offered.tools || []).some((entry) => entry.function?.name === MEMORY_TOOL))
  } finally {
    first.restore()
  }

  // The note really landed in CHAT_DB, under this workspace and agent.
  const stored = await getMemory({ db, workspaceId: WORKSPACE_ID, agentId: AGENT_ID }, { key: 'pump' })
  assert.equal(stored?.value, 'Pump A runs 4.2 hours a day.')
  assert.equal(stored?.namespace, MEMORY_DEFAULT_NAMESPACE)

  const second = installMockBackend({
    chatDb: db,
    completions: [
      completionToolCall('call_mem_get', MEMORY_TOOL, { action: 'get', key: 'pump' }),
      completionText('Pump A runs 4.2 hours a day.'),
    ],
  })
  try {
    await runWake(second.env)
    const resultEvent = second.events.find((event) => event.type === 'tool.result')
    assert.ok(resultEvent, 'the second turn got a tool result')
    const result = JSON.parse(resultEvent.content) as { name?: string, summary?: string, error?: string }
    assert.equal(result.name, MEMORY_TOOL)
    assert.equal(result.error, undefined)
    assert.match(result.summary || '', /Pump A runs 4\.2 hours a day\./)
    assert.equal(second.patches[0]?.body.status, 'succeeded')
  } finally {
    second.restore()
  }
})
