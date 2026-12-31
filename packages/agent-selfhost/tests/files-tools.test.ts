import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  completionToolCalls,
  installMockBackend,
} from '../../worker-cf/tests/support/worker-harness.ts'
import { createLocalFileTools, MAX_WRITE_BYTES } from '../src/channel/files-tools.ts'
import { createChannelIntake } from '../src/channel/intake.ts'
import { saveChannelConfig } from '../src/channel/config.ts'
import { loadConfig } from '../src/env.ts'
import { shimWorker, tempDataDir, WORKSPACE_ID } from './support/harness.ts'

function toolByName(tools: ReturnType<typeof createLocalFileTools>, name: string) {
  const tool = tools.find((item) => item.name === name)
  assert.ok(tool, `expected tool ${name}`)
  return tool
}

/** The tool's text content: enough of the AgentToolResult shape for these checks. */
async function toolText(result: { content: Array<{ type: string, text?: string }> }): Promise<string> {
  const block = result.content[0]
  assert.ok(block && block.type === 'text' && typeof block.text === 'string', 'expected text content')
  return block.text
}

test('local file tools write, list, read with slicing, and append inside workspace', async (t) => {
  const root = join(tempDataDir(t), 'workspace')
  const tools = createLocalFileTools(root)
  const write = toolByName(tools, 'write_file')
  const read = toolByName(tools, 'read_file')
  const list = toolByName(tools, 'list_files')

  assert.equal(write.executionMode, 'sequential')

  const written = JSON.parse(await toolText(await write.execute('c1', {
    path: 'notes/todo.txt',
    content: 'line 1\nline 2\nline 3',
  })))
  assert.equal(written.path, 'notes/todo.txt')
  assert.equal(written.mode, 'write')
  assert.equal(readFileSync(join(root, 'notes/todo.txt'), 'utf8'), 'line 1\nline 2\nline 3')

  await write.execute('c2', { path: 'notes/todo.txt', content: '\nline 4', append: true })

  const listed = JSON.parse(await toolText(await list.execute('c3', {})))
  assert.deepEqual(
    listed.entries.map((entry: { path: string }) => entry.path),
    ['notes/', 'notes/todo.txt'],
  )

  const partial = JSON.parse(await toolText(await read.execute('c4', { path: 'notes/todo.txt', offset: 2, limit: 2 })))
  assert.equal(partial.total_lines, 4)
  assert.equal(partial.returned_lines, 2)
  assert.equal(partial.truncated, true)
  assert.equal(partial.content, 'line 2\nline 3')

  await assert.rejects(
    () => write.execute('c5', { path: 'big.txt', content: 'a'.repeat(MAX_WRITE_BYTES + 1) }),
    /exceeds/,
  )
})

test('local file tools reject traversal, absolute paths, backslashes, binary files and symlinks', async (t) => {
  const base = tempDataDir(t)
  const root = join(base, 'workspace')
  const outside = join(base, 'secret.txt')
  mkdirSync(root, { recursive: true })
  writeFileSync(outside, 'TOP_SECRET')
  writeFileSync(join(root, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]))
  symlinkSync(outside, join(root, 'link.txt'))
  symlinkSync(base, join(root, 'dirlink'))

  const tools = createLocalFileTools(root)
  const write = toolByName(tools, 'write_file')
  const read = toolByName(tools, 'read_file')
  const list = toolByName(tools, 'list_files')

  for (const bad of ['../secret.txt', 'a/../../secret.txt', outside, 'a\\b.txt', 'bad\0name']) {
    await assert.rejects(() => read.execute('r', { path: bad }))
    await assert.rejects(() => write.execute('w', { path: bad, content: 'x' }))
  }
  await assert.rejects(() => read.execute('sym1', { path: 'link.txt' }), /symlink/i)
  await assert.rejects(() => write.execute('sym2', { path: 'dirlink/pwn.txt', content: 'x' }), /symlink/i)
  await assert.rejects(() => read.execute('bin', { path: 'bin.dat' }), /binary/i)

  const listed = JSON.parse(await toolText(await list.execute('l', {})))
  assert.deepEqual(listed.entries.map((entry: { path: string }) => entry.path), ['bin.dat'])
})

test('standalone env enables workspace filesDir by default and can disable it', (t) => {
  const dataDir = tempDataDir(t)
  const enabled = loadConfig({
    SELFHOST_MODE: 'standalone',
    PROVIDER_MODEL_API_KEY: 'test-key',
    DATA_DIR: dataDir,
  })
  assert.equal(enabled.filesEnabled, true)
  assert.equal(enabled.filesDir, join(dataDir, 'workspace'))

  const disabled = loadConfig({
    SELFHOST_MODE: 'standalone',
    PROVIDER_MODEL_API_KEY: 'test-key',
    DATA_DIR: dataDir,
    AGENT_FILES_ENABLED: 'false',
  })
  assert.equal(disabled.filesEnabled, false)
  assert.equal(disabled.filesDir, undefined)
})

test('workspace self-host env enables local file tools by default', (t) => {
  const dataDir = tempDataDir(t)
  const enabled = loadConfig({
    SELFHOST_MODE: 'workspace',
    WORKER_TOKEN: 'fng_aow_test-token',
    PROVIDER_MODEL_API_KEY: 'test-key',
    DATA_DIR: dataDir,
  })
  assert.equal(enabled.filesEnabled, true)
  assert.equal(enabled.filesDir, join(dataDir, 'workspace'))
})

test('channel turn offers local file tools, writes via journal, and respects files_enabled=false', async (t) => {
  const dataDir = tempDataDir(t)
  const filesDir = join(dataDir, 'workspace')
  const mock = installMockBackend({
    completions: [
      completionToolCalls([{ id: 'tc-write', name: 'write_file', args: { path: 'hello.md', content: 'halo dunia' } }]),
      completionToolCalls([{ id: 'tc-read', name: 'read_file', args: { path: 'hello.md' } }]),
      completionText('Sudah ditulis dan dibaca.'),
      completionText('File tools dimatikan.'),
    ],
  })
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    URL_SERVICES: mock.env.URL_BACKEND,
  })
  t.after(async () => { mock.restore(); await worker.namespace.shutdown(); worker.db.close() })

  let config = saveChannelConfig(dataDir, {
    id: 'local-files',
    workspace_id: WORKSPACE_ID,
    name: 'File Agent',
    model: 'openai/gpt-4o-mini',
    provider: 'openai-compatible',
    task_prompt: 'You can manage files.',
    files_enabled: true,
    history_limit: 20,
  })
  const intake = createChannelIntake({
    db: worker.db,
    env: worker.env as any,
    config,
    getConfig: () => config,
    filesDir,
  })

  const first = await intake.handle({ app: 'local-http', channelId: 'c1', messageId: 'm1', text: 'Create hello.md' })
  assert.deepEqual(first, { status: 'answered', text: 'Sudah ditulis dan dibaca.' })
  assert.equal(existsSync(join(filesDir, 'hello.md')), true)
  assert.equal(readFileSync(join(filesDir, 'hello.md'), 'utf8'), 'halo dunia')

  const offeredFirst = (JSON.parse(mock.completions[0]).tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)
  assert.ok(offeredFirst.includes('list_files'))
  assert.ok(offeredFirst.includes('read_file'))
  assert.ok(offeredFirst.includes('write_file'))
  assert.match(mock.completions[0], /# Workspace files/)

  config = saveChannelConfig(dataDir, { ...config, files_enabled: false })
  const second = await intake.handle({ app: 'local-http', channelId: 'c1', messageId: 'm2', text: 'Now check tools' })
  assert.equal(second.status, 'answered')
  const offeredAfterOff = (JSON.parse(mock.completions[3]).tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)
  assert.equal(offeredAfterOff.includes('write_file'), false)
  assert.equal(offeredAfterOff.includes('read_file'), false)
})

test('local read_file returns whole lines that fit and next_offset pages every row without skipping', async (t) => {
  const root = join(tempDataDir(t), 'workspace')
  mkdirSync(root, { recursive: true })
  const lines = Array.from({ length: 900 }, (_, index) => `${index}:${'°'.repeat(150)}`)
  writeFileSync(join(root, 'big.txt'), lines.join('\n'))
  const tools = createLocalFileTools(root)
  const read = toolByName(tools, 'read_file')

  const seen: string[] = []
  let offset: number | undefined = 1
  let pages = 0
  while (offset !== undefined && pages < 10) {
    const page = JSON.parse(await toolText(await read.execute('r', { path: 'big.txt', offset, limit: 1000 })))
    assert.equal(page.line_truncated, undefined)
    const got = page.content ? page.content.split('\n') : []
    assert.equal(page.returned_lines, got.length)
    seen.push(...got)
    offset = page.next_offset === null ? undefined : page.next_offset
    pages++
  }
  assert.equal(pages < 10, true, 'paging reaches end of file in a bounded number of pages')
  assert.deepEqual(seen, lines, 'every row survives paging')
})

test('local read_file returns a cut head for an oversized first line and is linear on non-ASCII', async (t) => {
  const root = join(tempDataDir(t), 'workspace')
  mkdirSync(root, { recursive: true })
  const longLine = '😀'.repeat(70_000)
  writeFileSync(join(root, 'one.txt'), `first\n${longLine}\nlast`)
  writeFileSync(join(root, 'wide.txt'), '°'.repeat(450_000))
  const tools = createLocalFileTools(root)
  const read = toolByName(tools, 'read_file')

  const page = JSON.parse(await toolText(await read.execute('r', { path: 'one.txt', offset: 2, limit: 1 })))
  assert.equal(page.returned_lines, 1)
  assert.equal(page.line_truncated, true)
  assert.equal(page.next_offset, 3)
  assert.equal(page.content.isWellFormed?.(), true)
  assert.ok(Buffer.byteLength(page.content, 'utf8') <= 256 * 1024)

  const started = performance.now()
  const wide = JSON.parse(await toolText(await read.execute('r', { path: 'wide.txt', offset: 1, limit: 1 })))
  const elapsed = performance.now() - started
  assert.equal(wide.line_truncated, true)
  assert.ok(elapsed < 1000, `cut took ${elapsed} ms`)
  assert.equal(wide.content.isWellFormed?.(), true)
})
