/**
 * Anthropic prompt caching: the Messages request carries the system prompt as a
 * cacheable text block and marks the last tool definition as the second cache
 * breakpoint. The rest of the request stays exactly what it was.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { callModel } from '../src/pi/stream-fn.ts'
import { createSubrequestBudget } from '../src/runtime/subrequest-budget.ts'

test('an Anthropic request caches the system prompt and the last tool definition', async () => {
  const originalFetch = globalThis.fetch
  const urls: string[] = []
  let body: Record<string, unknown> | undefined
  globalThis.fetch = async (input, init) => {
    urls.push(String(input))
    body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
    return new Response(
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\ndata: {"type":"message_stop"}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }
  try {
    const turn = await callModel(
      createSubrequestBudget(),
      'claude-test',
      [
        { role: 'system', content: 'You are terse.' },
        { role: 'user', content: 'hello' },
      ],
      [
        { name: 'first_tool', description: 'First.', inputSchema: { type: 'object' } },
        { name: 'second_tool', description: 'Second.', inputSchema: { type: 'object' } },
      ],
      async () => {},
      { baseUrl: 'https://api.anthropic.com', protocol: 'anthropic', apiKey: 'test-key', maxTokens: 512 },
    )

    assert.equal(turn.content, 'ok')
    assert.deepEqual(urls, ['https://api.anthropic.com/v1/messages'])
    assert.deepEqual(body, {
      model: 'claude-test',
      max_tokens: 512,
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
      system: [{ type: 'text', text: 'You are terse.', cache_control: { type: 'ephemeral' } }],
      tools: [
        { name: 'first_tool', description: 'First.', input_schema: { type: 'object' } },
        {
          name: 'second_tool',
          description: 'Second.',
          input_schema: { type: 'object' },
          cache_control: { type: 'ephemeral' },
        },
      ],
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})
