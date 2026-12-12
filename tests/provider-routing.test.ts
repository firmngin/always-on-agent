import assert from 'node:assert/strict'
import test from 'node:test'
import { completionText, installMockBackend, runWake } from './support/worker-harness.ts'

for (const engine of ['pi', 'builtin'] as const) {
  for (const [provider, base, endpoint] of [
    ['openrouter', '', 'https://openrouter.ai/api/v1/chat/completions'],
    ['netra', '', 'https://api.netraruntime.com/v1/chat/completions'],
    ['sumopod', '', 'https://ai.sumopod.com/v1/chat/completions'],
    ['commandcode', 'https://ignored.example.org', 'https://api.commandcode.ai/provider/v1/chat/completions'],
    ['opencode', 'https://ignored.example.org', 'https://opencode.ai/zen/v1/chat/completions'],
    ['openai-compatible', '', 'https://api.openai.com/v1/chat/completions'],
    ['openai-compatible', 'https://proxy.example.org/team/v1/', 'https://proxy.example.org/team/v1/chat/completions'],
    ['claude-compatible', '', 'https://api.anthropic.com/v1/messages'],
    ['claude-compatible', 'https://proxy.example.org/v1', 'https://proxy.example.org/v1/messages'],
  ]) {
    test(engine + ' pins ' + provider + ' to ' + endpoint, async () => {
      const mock = installMockBackend({ engine, claimProvider: provider })
      try {
        const fallback = globalThis.fetch
        const destinations: Array<[string, string | null, string | undefined]> = []
        globalThis.fetch = async (input, init) => {
          const headers = new Headers(init?.headers)
          const credential = headers.get('x-api-key') || headers.get('Authorization')
          if (!credential?.includes('test-deployed-key')) return fallback(input, init)
          destinations.push([String(input), credential, init?.redirect])
          const response = provider === 'claude-compatible'
            ? 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n'
            : completionText('ok')
          return new Response(response, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        await runWake({ ...mock.env, MODEL_PROVIDER: provider, MODEL_BASE_URL: base, PROVIDER_MODEL_API_KEY: 'test-deployed-key' })
        assert.deepEqual(destinations, [[endpoint, provider === 'claude-compatible' ? 'test-deployed-key' : 'Bearer test-deployed-key', 'manual']])
        assert.equal(mock.patches[0].body.status, 'succeeded')
      } finally {
        mock.restore()
      }
    })
  }
}

for (const [pin, provider, base] of [
  ['openrouter', 'netra', ''],
  ['', 'sumopod', ''],
  ['', 'netra', ''],
  ['', 'commandcode', ''],
  ['', 'opencode', ''],
  ['commandcode', 'opencode', ''],
  ['opencode', 'commandcode', ''],
  ['unknown', 'unknown', ''],
  ['netra', '', ''],
  ['openai-compatible', 'openai-compatible', 'http://example.org/v1'],
  ['claude-compatible', 'claude-compatible', 'https://key@example.org/v1'],
  ['openai-compatible', 'openai-compatible', 'https://example.org/v1?secret=unsafe'],
]) {
  test('refuses unsafe deployment or claim ' + [pin, provider, base].join('/'), async () => {
    const mock = installMockBackend({ claimProvider: provider })
    try {
      await runWake({ ...mock.env, MODEL_PROVIDER: pin, MODEL_BASE_URL: base, PROVIDER_MODEL_API_KEY: 'test-deployed-key' })
      assert.equal(mock.patches[0].body.status, 'failed')
      assert.equal(mock.patches[0].body.error_code, 'MODEL_PROVIDER_INVALID')
      assert.equal(mock.completions.length, 0)
      assert.equal(mock.toolCalls.length, 0)
    } finally {
      mock.restore()
    }
  })
}

for (const [provider, base] of [
  ['netra', 'https://api.netraruntime.com/v1'],
  ['sumopod', 'https://ai.sumopod.com/v1'],
  ['commandcode', 'https://api.commandcode.ai/provider/v1'],
  ['opencode', 'https://opencode.ai/zen/v1'],
]) {
  for (const key of ['', 'replace_with_your_model_provider_key']) {
    test(provider + ' refuses a legacy secret when the selected key is ' + (key ? 'a placeholder' : 'missing'), async () => {
      const mock = installMockBackend({ claimProvider: provider })
      try {
        await assert.rejects(runWake({
          ...mock.env, MODEL_PROVIDER: provider, PROVIDER_MODEL_API_KEY: key, MODEL_API_KEY: 'test-legacy-key',
        }), /wake was refused \(503\)/)
        assert.equal(mock.completions.length, 0)
      } finally {
        mock.restore()
      }
    })
  }

  test('an unpinned claim cannot disguise ' + provider + ' as OpenRouter', async () => {
    const mock = installMockBackend({ claimBase: base })
    try {
      await runWake(mock.env)
      assert.equal(mock.patches[0].body.error_code, 'MODEL_PROVIDER_INVALID')
      assert.equal(mock.requests.some(request => request.url.startsWith(base)), false)
    } finally {
      mock.restore()
    }
  })
}
