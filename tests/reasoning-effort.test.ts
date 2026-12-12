import assert from 'node:assert/strict'
import test from 'node:test'
import { installMockBackend, runWake } from './support/worker-harness.ts'

/** The chat completion body the Worker sent to the provider, parsed. */
function completionBody(mock: ReturnType<typeof installMockBackend>, host: string): Record<string, any> {
  const request = mock.requests.find((item) => item.url.includes(host))
  assert.ok(request, `no model request to ${host}`)
  return JSON.parse(request.body)
}

for (const engine of ['pi', 'builtin'] as const) {
  test(engine + ' sends the claim effort as the OpenRouter reasoning object', async () => {
    const mock = installMockBackend({ engine, claimReasoningEffort: 'high' })
    try {
      await runWake(mock.env)
      const body = completionBody(mock, 'provider.test.local')
      assert.deepEqual(body.reasoning, { effort: 'high' })
      assert.equal(body.reasoning_effort, undefined)
    } finally {
      mock.restore()
    }
  })

  test(engine + ' sends the claim effort as reasoning_effort on OpenAI', async () => {
    const mock = installMockBackend({ engine, claimProvider: 'openai-compatible', claimBase: '', claimReasoningEffort: 'low' })
    try {
      await runWake({ ...mock.env, MODEL_PROVIDER: 'openai-compatible', MODEL_BASE_URL: '' })
      const body = completionBody(mock, 'api.openai.com')
      assert.equal(body.reasoning_effort, 'low')
      assert.equal(body.reasoning, undefined)
    } finally {
      mock.restore()
    }
  })

  test(engine + ' sends no reasoning field when the claim has no effort', async () => {
    const mock = installMockBackend({ engine })
    try {
      await runWake(mock.env)
      const body = completionBody(mock, 'provider.test.local')
      assert.equal(body.reasoning, undefined)
      assert.equal(body.reasoning_effort, undefined)
    } finally {
      mock.restore()
    }
  })
}
