/**
 * Thread naming through a real Worker turn.
 *
 * The first turn of a chat thread is named by the agent's own model. The write
 * travels one of two ways, and only one of them per turn: the run's MCP tool
 * `set_conversation_title` when the turn has an MCP client, the runtime endpoint
 * `POST /runs/:run_id/title` when it does not. These cases drive one signed
 * /v1/wake each, because the choice is only observable at the transport seam.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { TITLE_INSTRUCTION } from '../src/runtime/title.ts'
import {
  AGENT_ID,
  MCP_URL,
  RUN_ID,
  completionText,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'

const TITLE = 'Pump Station Check'
const ANSWER = 'Two devices: living-room-sensor is online, garage-door is offline.'
const TITLE_PATH = `/agents/${AGENT_ID}/runs/${RUN_ID}/title`

/** The naming call starts beside the answer, so the model serves the title prompt
 * first and the reply second — one completion per request, exactly like any other
 * prompt. A wrong order fails loudly on the report assertion below. */
const NAMING_COMPLETIONS = [completionText(TITLE), completionText(ANSWER)]

/** Thread-title writes the Worker sent to the runtime endpoint. */
function titlePosts(mock: { requests: Array<{ method: string, url: string, body: string }> }) {
  return mock.requests
    .filter((request) => request.method === 'POST' && request.url.endsWith(TITLE_PATH))
    .map((request) => JSON.parse(request.body))
}

test('a first turn names the thread through the run MCP tool, not the runtime endpoint', async () => {
  const mock = installMockBackend({ history: [], completions: NAMING_COMPLETIONS })
  try {
    await runWake(mock.env)

    // The title prompt is the first model request of the turn, the answer the second.
    const bodies = mock.completions.map((body) => JSON.parse(body))
    assert.equal(bodies.length, 2, 'one request for the title, one for the answer')
    assert.ok(
      String(bodies[0].messages?.[0]?.content || '').includes(TITLE_INSTRUCTION),
      'the title prompt is served first',
    )

    // The label went out as the agent tool and carried nothing else.
    assert.deepEqual(mock.toolCalls, ['set_conversation_title'])
    assert.deepEqual(mock.toolCallArgs, [{ title: TITLE }])
    // The runtime endpoint stayed untouched: one write per turn, not two.
    assert.deepEqual(titlePosts(mock), [])

    // Naming never touches the reply the run reports.
    assert.equal(mock.patches.length, 1)
    assert.equal(mock.patches[0].body.status, 'succeeded')
    assert.equal(mock.patches[0].body.content, ANSWER)
  } finally {
    mock.restore()
  }
})

test('a turn without an MCP client names the thread through the runtime endpoint', async () => {
  const mock = installMockBackend({ history: [], mcpEnabled: false, completions: NAMING_COMPLETIONS })
  try {
    await runWake(mock.env)

    assert.deepEqual(titlePosts(mock), [{ title: TITLE }])
    // No MCP at all: no token exchange, no client, no tool call.
    assert.equal(mock.requests.some((request) => request.url.includes('/mcp-token')), false)
    assert.equal(mock.requests.some((request) => request.url.startsWith(MCP_URL)), false)
    assert.deepEqual(mock.toolCalls, [])

    assert.equal(mock.patches.length, 1)
    assert.equal(mock.patches[0].body.status, 'succeeded')
    assert.equal(mock.patches[0].body.content, ANSWER)
  } finally {
    mock.restore()
  }
})

test('a failing naming call is logged and never fails the turn', async () => {
  // Both transports are best effort: the label is worth a warning, never a report.
  const cases = [
    { name: 'MCP tool error', options: { mcpToolError: 'title write rejected' }, reason: /title write rejected/ },
    { name: 'MCP tool error over SSE', options: { mcpToolError: 'unknown tool "set_conversation_title"', mcpToolErrorSse: true }, reason: /^unknown tool "set_conversation_title"$/ },
    { name: 'runtime endpoint 500', options: { mcpEnabled: false, titleStatus: 500 }, reason: /HTTP 500/ },
  ]
  for (const current of cases) {
    const mock = installMockBackend({ history: [], completions: NAMING_COMPLETIONS, ...current.options })
    try {
      await runWake(mock.env)

      const staged = mock.logs.filter((entry) => entry.stage === 'title_unavailable')
      assert.equal(staged.length, 1, `${current.name}: the failure is logged once`)
      assert.match(String(staged[0].reason), current.reason, `${current.name}: with the reason`)

      assert.equal(mock.patches.length, 1, `${current.name}: the answer is still reported`)
      assert.equal(mock.patches[0].body.status, 'succeeded', `${current.name}: as a success`)
      assert.equal(mock.patches[0].body.content, ANSWER)
      assert.equal(mock.events.some((event) => event.type === 'error'), false, `${current.name}: no error event`)
    } finally {
      mock.restore()
    }
  }
})
