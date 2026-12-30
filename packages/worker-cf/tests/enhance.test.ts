import assert from 'node:assert/strict'
import test from 'node:test'
import { generateInstructions } from '../src/pi/enhance.ts'
import { completionText, installMockBackend, signedWorkerRequest, MODEL_BASE } from './support/worker-harness.ts'

const input = new TextEncoder().encode(JSON.stringify({
  provider: 'openrouter', model: 'openai/gpt-4o-mini', model_base_url: MODEL_BASE, model_protocol: 'openai',
  task_prompt: 'Monitor the pump', capabilities: ['devices:read'], is_orchestrator: false,
  history: [{ role: 'user', content: 'unrelated private chat' }],
}))

test('enhance verifies its own path and sends only the goal and capabilities without tools', async () => {
  const result = { task_prompt: 'Report pump status.', warning: 'Control is unavailable.' }
  const mock = installMockBackend({ completions: [completionText(JSON.stringify(result))] })
  try {
    const bad = await signedWorkerRequest(mock.env, '/v1/enhance', input, '/v1/wake')
    assert.equal(bad.status, 401)
    assert.equal(mock.requests.length, 0)
    const response = await signedWorkerRequest(mock.env, '/v1/enhance', input)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), result)
    assert.equal(mock.requests.length, 1)
    const body = JSON.parse(mock.completions[0])
    assert.equal(body.tools, undefined)
    assert.deepEqual(body.messages.map((m: any) => m.role), ['system', 'user'])
    assert.match(mock.completions[0], /Monitor the pump/)
    assert.match(mock.completions[0], /devices:read/)
    assert.match(mock.completions[0], /generate_image/)
    assert.doesNotMatch(mock.completions[0], /unrelated private chat/)
  } finally { mock.restore() }
})

test('local shadow describes only enabled capabilities without giving the model tools', async () => {
  const text = JSON.stringify({ task_prompt: 'Check the report.', warning: '' })
  const anthropic = 'data: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } }) + '\n\n'
  const mock = installMockBackend({ completions: [completionText(text), anthropic, completionText(text)] })
  try {
    const goal = { ...JSON.parse(new TextDecoder().decode(input)), capabilities: ['web_search', 'web_fetch', 'generate_image', 'read_file'] }
    await generateInstructions(mock.env, { ...goal, files_enabled: true })
    await generateInstructions(mock.env, { ...goal, files_enabled: false, model_protocol: 'anthropic' })
    await generateInstructions(mock.env, { ...goal, files_enabled: true, is_orchestrator: true })
    const [local, locked, manager] = mock.completions
    assert.match(local, /read_file/)
    assert.match(local, /web_search/)
    assert.doesNotMatch(locked, /read_file|generate_image|web_search/)
    assert.doesNotMatch(manager, /read_file|generate_image|web_search/)
    for (const payload of mock.completions) {
      assert.equal(JSON.parse(payload).tools, undefined)
      assert.doesNotMatch(payload, /unrelated private chat/)
    }
  } finally { mock.restore() }
})

test('an invalid draft never becomes owner instructions', async () => {
  const mock = installMockBackend({ completions: [completionText('No structured output')] })
  try {
    assert.equal((await signedWorkerRequest(mock.env, '/v1/enhance', input)).status, 502)
  } finally { mock.restore() }
})
