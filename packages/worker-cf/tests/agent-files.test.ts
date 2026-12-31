/**
 * Workspace file tools on the managed Worker (`runtime/agent-files.ts`).
 *
 * Two claims: the path rules hold (no escape from `ws/<workspace>/`), and a turn
 * really reads its own stored file instead of the model being told the tool
 * exists. The bucket is the in-memory R2 double the chat tests already use.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createWorkspaceFileTools,
  MAX_WRITE_BYTES,
  normalizeWorkspacePath,
} from '../src/runtime/agent-files.ts'
import {
  completionText,
  completionToolCall,
  installMockBackend,
  memoryChatFiles,
  runWake,
  WORKSPACE_ID,
} from './support/worker-harness.ts'

function toolByName(tools: ReturnType<typeof createWorkspaceFileTools>, name: string) {
  const tool = tools.find((item) => item.name === name)
  assert.ok(tool, `expected tool ${name}`)
  return tool
}

function textOf(result: { content?: unknown }): string {
  const block = Array.isArray(result.content) ? result.content[0] as { text?: string } | undefined : undefined
  return String(block?.text ?? '')
}

test('path rules refuse every escape and keep a relative path relative', () => {
  assert.equal(normalizeWorkspacePath('notes/todo.md'), 'notes/todo.md')
  assert.equal(normalizeWorkspacePath('./notes//todo.md'), 'notes/todo.md')
  assert.equal(normalizeWorkspacePath('.'), '.')
  assert.throws(() => normalizeWorkspacePath(''), /must not be empty/)
  assert.throws(() => normalizeWorkspacePath('../x'), /traversal/)
  assert.throws(() => normalizeWorkspacePath('/x'), /absolute/)
  assert.throws(() => normalizeWorkspacePath('a\\b'), /forward slashes/)
})

test('workspace file tools write, list, read with slicing, append, and page', async () => {
  const { bucket, files } = memoryChatFiles()
  const tools = createWorkspaceFileTools(bucket as any, WORKSPACE_ID)
  const write = toolByName(tools, 'write_file')
  const read = toolByName(tools, 'read_file')
  const list = toolByName(tools, 'list_files')

  assert.equal(write.executionMode, 'sequential')

  const written = JSON.parse(textOf(await write.execute('c1', {
    path: 'logs/device-1.csv',
    content: 'ts,value\n10:00,1\n10:01,2\n10:02,3\n',
  })))
  assert.equal(written.path, 'logs/device-1.csv')
  assert.equal(written.mode, 'write')
  assert.equal(files.has(`ws/${WORKSPACE_ID}/logs/device-1.csv`), true)

  const page = JSON.parse(textOf(await read.execute('c2', {
    path: 'logs/device-1.csv', offset: 2, limit: 2,
  })))
  assert.equal(page.total_lines, 5)
  assert.equal(page.returned_lines, 2)
  assert.equal(page.truncated, true)
  assert.equal(page.content, '10:00,1\n10:01,2')

  const appended = JSON.parse(textOf(await write.execute('c3', {
    path: 'logs/device-1.csv', content: '10:03,4\n', append: true,
  })))
  assert.equal(appended.mode, 'append')
  assert.equal(appended.size, 41)

  const listed = JSON.parse(textOf(await list.execute('c4', {})))
  assert.deepEqual(listed.entries.map((entry: { path: string }) => entry.path), ['logs/device-1.csv'])
  assert.equal(listed.truncated, false)

  // Listing a subdirectory narrows the prefix instead of showing the root.
  const narrowed = JSON.parse(textOf(await list.execute('c5', { path: 'logs' })))
  assert.equal(narrowed.root, 'logs')
  assert.deepEqual(narrowed.entries.map((entry: { path: string }) => entry.path), ['logs/device-1.csv'])
})

test('workspace file tools refuse traversal, absolute paths, binary reads and oversized writes', async () => {
  const { bucket } = memoryChatFiles()
  const tools = createWorkspaceFileTools(bucket as any, WORKSPACE_ID)
  const write = toolByName(tools, 'write_file')
  const read = toolByName(tools, 'read_file')

  for (const bad of ['../secret.txt', 'a/../../secret.txt', '/etc/passwd', 'a\\b.txt', 'bad\0name']) {
    await assert.rejects(() => read.execute('r', { path: bad }))
    await assert.rejects(() => write.execute('w', { path: bad, content: 'x' }))
  }
  await assert.rejects(() => read.execute('missing', { path: 'nope.txt' }), /File not found/)
  await assert.rejects(() => write.execute('big', { path: 'big.txt', content: 'x'.repeat(MAX_WRITE_BYTES + 1) }), /exceeds/)

  // A chat-storage key is outside the workspace namespace and is not readable.
  await bucket.put(`chat/${WORKSPACE_ID}/agent/file:abc`, new TextEncoder().encode('message body'))
  await assert.rejects(() => read.execute('chat', { path: `../../chat/${WORKSPACE_ID}/agent/file:abc` }), /traversal/)

  await bucket.put(`ws/${WORKSPACE_ID}/bin.dat`, new Uint8Array([0x61, 0x00, 0x62]))
  await assert.rejects(() => read.execute('bin', { path: 'bin.dat' }), /Binary/)
})

test('a turn reads its own workspace file through read_file and is told the tools exist', async () => {
  const { bucket } = memoryChatFiles()
  await bucket.put(`ws/${WORKSPACE_ID}/logs/pump.csv`, new TextEncoder().encode('ts,value\n10:00,41\n10:01,42\n'))
  const mock = installMockBackend({
    env: { CHAT_FILES: bucket },
    completions: [
      completionToolCall('call_read', 'read_file', { path: 'logs/pump.csv', offset: 1, limit: 2 }),
      completionText('Pump readings: 41 then 42.'),
    ],
  })
  try {
    await runWake(mock.env)

    const offered = (JSON.parse(mock.completions[0]).tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)
    assert.ok(offered.includes('list_files'))
    assert.ok(offered.includes('read_file'))
    assert.ok(offered.includes('write_file'))
    assert.match(mock.completions[0], /# Workspace files/)

    const result = mock.events
      .filter((event) => event.type === 'tool.result')
      .map((event) => JSON.parse(event.content) as { name?: string, summary?: string })
      .find((entry) => entry.name === 'read_file')
    assert.match(String(result?.summary || ''), /10:00,41/)
    assert.equal(mock.patches[0].body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('read_file returns whole lines that fit and next_offset pages every row without skipping', async () => {
  const { bucket } = memoryChatFiles()
  const tools = createWorkspaceFileTools(bucket as any, WORKSPACE_ID)
  const read = toolByName(tools, 'read_file')
  // 900 lines of 300 bytes (multibyte) exceed the 256 KiB read window.
  const lines = Array.from({ length: 900 }, (_, index) => `${index}:${'°'.repeat(150)}`)
  await bucket.put(`ws/${WORKSPACE_ID}/big.txt`, new TextEncoder().encode(lines.join('\n')))

  const seen: string[] = []
  let offset: number | undefined = 1
  let pages = 0
  while (offset !== undefined && pages < 10) {
    const page = JSON.parse(textOf(await read.execute('r', { path: 'big.txt', offset, limit: 1000 })))
    assert.equal(page.line_truncated, undefined)
    const got = page.content ? page.content.split('\n') : []
    assert.equal(page.returned_lines, got.length, 'returned_lines equals the lines in content')
    seen.push(...got)
    assert.ok(got.every((line: string) => line.length > 0), 'no cut line is returned')
    assert.equal(page.truncated, page.next_offset !== null || pages === 0 ? page.truncated : false)
    offset = page.next_offset === null ? undefined : page.next_offset
    pages++
  }
  assert.equal(pages < 10, true, 'paging reaches end of file in a bounded number of pages')
  assert.deepEqual(seen, lines, 'every row survives paging')
})

test('read_file returns a cut head for an oversized first line and advances', async () => {
  const { bucket } = memoryChatFiles()
  const tools = createWorkspaceFileTools(bucket as any, WORKSPACE_ID)
  const read = toolByName(tools, 'read_file')
  const line = '😀'.repeat(70_000) // 280 KB in UTF-8, one line
  await bucket.put(`ws/${WORKSPACE_ID}/one.txt`, new TextEncoder().encode(`first\n${line}\nlast`))

  const page = JSON.parse(textOf(await read.execute('r', { path: 'one.txt', offset: 2, limit: 1 })))
  assert.equal(page.returned_lines, 1)
  assert.equal(page.line_truncated, true)
  assert.equal(page.truncated, true)
  assert.equal(page.next_offset, 3)
  assert.equal(page.content.isWellFormed?.(), true, 'never splits a surrogate pair')
  assert.ok(new TextEncoder().encode(page.content).length <= 256 * 1024)

  const next = JSON.parse(textOf(await read.execute('r', { path: 'one.txt', offset: page.next_offset, limit: 1 })))
  assert.equal(next.content, 'last')
  assert.equal(next.next_offset, null)
})

test('read_file of a 900 KB non-ASCII file is linear', async () => {
  const { bucket } = memoryChatFiles()
  const tools = createWorkspaceFileTools(bucket as any, WORKSPACE_ID)
  const read = toolByName(tools, 'read_file')
  const content = '°'.repeat(450_000) // 900 KB
  await bucket.put(`ws/${WORKSPACE_ID}/wide.txt`, new TextEncoder().encode(content))
  const started = performance.now()
  const page = JSON.parse(textOf(await read.execute('r', { path: 'wide.txt', offset: 1, limit: 1 })))
  const elapsed = performance.now() - started
  assert.equal(page.line_truncated, true)
  assert.ok(elapsed < 1000, `cut took ${elapsed} ms`)
  assert.ok(new TextEncoder().encode(page.content).length <= 256 * 1024)
  assert.equal(page.content.isWellFormed?.(), true)
})
