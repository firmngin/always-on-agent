import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  completionToolCalls,
  installMockBackend,
} from '../../worker-cf/tests/support/worker-harness.ts'
import { saveChannelConfig } from '../src/channel/config.ts'
import { createChannelIntake } from '../src/channel/intake.ts'
import { createQuickJSCodemodeHost } from '../src/codemode.ts'
import { shimWorker, tempDataDir, WORKSPACE_ID } from './support/harness.ts'

function offeredTools(completion: string): string[] {
  return (JSON.parse(completion).tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)
}

test('codemode runs a script that reads a workspace file and returns only the shaped result', async (t) => {
  const dataDir = tempDataDir(t)
  const filesDir = join(dataDir, 'workspace')
  mkdirSync(join(filesDir, 'logs'), { recursive: true })
  writeFileSync(
    join(filesDir, 'logs', 'pump.csv'),
    ['ts,value', '1,10', '2,42', '3,7'].join('\n'),
  )
  const mock = installMockBackend({
    completions: [
      completionToolCalls([{
        id: 'tc-code',
        name: 'codemode',
        args: {
          code: [
            'const file = await tools.read_file({ path: "logs/pump.csv" })',
            'const rows = file.content.trim().split("\\n").slice(1).map((line) => Number(line.split(",")[1]))',
            'console.log("rows", rows.length)',
            'await tools.write_file({ path: "logs/summary.txt", content: `max=${Math.max(...rows)}` })',
            'return { max: Math.max(...rows), count: rows.length }',
          ].join('\n'),
        },
      }]),
      completionText('Nilai maksimum 42.'),
    ],
  })
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    URL_SERVICES: mock.env.URL_BACKEND,
  })
  t.after(async () => { mock.restore(); await worker.namespace.shutdown(); worker.db.close() })

  const config = saveChannelConfig(dataDir, {
    id: 'local-code',
    workspace_id: WORKSPACE_ID,
    name: 'Code Agent',
    model: 'openai/gpt-4o-mini',
    provider: 'openai-compatible',
    task_prompt: 'You can manage files.',
    files_enabled: true,
    code_mode_enabled: true,
    history_limit: 20,
  })
  const intake = createChannelIntake({
    db: worker.db,
    env: { ...worker.env, CODE_MODE_HOST: createQuickJSCodemodeHost() } as any,
    config,
    getConfig: () => config,
    filesDir,
  })

  const result = await intake.handle({ app: 'local-http', channelId: 'c1', messageId: 'm1', text: 'Find the maximum reading' })
  assert.deepEqual(result, { status: 'answered', text: 'Nilai maksimum 42.' })

  assert.ok(offeredTools(mock.completions[0]).includes('codemode'))
  assert.equal(readFileSync(join(filesDir, 'logs', 'summary.txt'), 'utf8'), 'max=42')

  // The model reads the shaped result, never the whole file it came from.
  const second = JSON.parse(mock.completions[1])
  const toolMessage = (second.messages ?? []).find((m: { role: string }) => m.role === 'tool')
  const toolResult = JSON.parse(String(toolMessage?.content ?? '{}'))
  assert.deepEqual(toolResult.result, { max: 42, count: 3 })
  assert.equal(toolResult.logs, 'rows 3')
  assert.deepEqual(toolResult.calls, ['read_file:ok', 'write_file:ok'])
  assert.doesNotMatch(String(toolMessage?.content ?? ''), /ts,value/)
})

test('codemode is not offered unless the agent enables it', async (t) => {
  const dataDir = tempDataDir(t)
  const mock = installMockBackend({ completions: [completionText('Halo.')] })
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    URL_SERVICES: mock.env.URL_BACKEND,
  })
  t.after(async () => { mock.restore(); await worker.namespace.shutdown(); worker.db.close() })

  const config = saveChannelConfig(dataDir, {
    id: 'local-off',
    workspace_id: WORKSPACE_ID,
    name: 'Plain Agent',
    model: 'openai/gpt-4o-mini',
    provider: 'openai-compatible',
    task_prompt: 'Plain assistant.',
    history_limit: 20,
  })
  const intake = createChannelIntake({
    db: worker.db,
    env: { ...worker.env, CODE_MODE_HOST: createQuickJSCodemodeHost() } as any,
    config,
    getConfig: () => config,
  })
  const result = await intake.handle({ app: 'local-http', channelId: 'c2', messageId: 'm1', text: 'hi' })
  assert.equal(result.status, 'answered')
  assert.equal(offeredTools(mock.completions[0]).includes('codemode'), false)
  assert.equal(existsSync(join(dataDir, 'workspace', 'summary.txt')), false)
})

test('codemode surfaces a script error to the model instead of failing the turn', async (t) => {
  const dataDir = tempDataDir(t)
  const mock = installMockBackend({
    completions: [
      completionToolCalls([{
        id: 'tc-code',
        name: 'codemode',
        args: { code: 'const bad = await tools.read_file({ path: "../escape.txt" }); return bad' },
      }]),
      completionText('Maaf, tidak bisa dibaca.'),
    ],
  })
  const worker = shimWorker(dataDir, {
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
    URL_SERVICES: mock.env.URL_BACKEND,
  })
  t.after(async () => { mock.restore(); await worker.namespace.shutdown(); worker.db.close() })

  const config = saveChannelConfig(dataDir, {
    id: 'local-err',
    workspace_id: WORKSPACE_ID,
    name: 'Err Agent',
    model: 'openai/gpt-4o-mini',
    provider: 'openai-compatible',
    task_prompt: 'You can manage files.',
    files_enabled: true,
    code_mode_enabled: true,
    history_limit: 20,
  })
  const intake = createChannelIntake({
    db: worker.db,
    env: { ...worker.env, CODE_MODE_HOST: createQuickJSCodemodeHost() } as any,
    config,
    getConfig: () => config,
    filesDir: join(dataDir, 'workspace'),
  })
  const result = await intake.handle({ app: 'local-http', channelId: 'c3', messageId: 'm1', text: 'read escape' })
  assert.equal(result.status, 'answered')
  const second = JSON.stringify(JSON.parse(mock.completions[1]).messages ?? [])
  assert.match(second, /codemode|error/i)
})
