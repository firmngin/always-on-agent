/**
 * OpenRouter server tools: web_search and web_fetch.
 *
 * Offered only when the agent's provider is OpenRouter AND the claim's
 * `web_tools_enabled` switch is true (default off). The nested call goes to
 * OpenRouter's Responses API and its answer reaches the model as a tool result.
 * Whatever the state, the system prompt always tells the agent the capability
 * exists, and when off or unsupported how to answer the owner.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MODEL_BASE,
  completionText,
  completionToolCall,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'
import { createWebTools, WEB_SEARCH_MAX_QUERY_CHARS } from '../src/pi/web-tools.ts'
import {
  splitTurnTools,
  withoutInternalNames,
  WEB_FETCH_TOOL,
  WEB_SEARCH_TOOL,
} from '../src/pi/agent-tools.ts'
import { composeSystemPrompt } from '../src/pi/prompt.ts'
import { createSubrequestBudget } from '../src/runtime/subrequest-budget.ts'
import type { ModelConnection } from '../src/pi/stream-fn.ts'

const NOW = Date.UTC(2026, 0, 15, 14, 30)
const SEARCH_RESULT = 'Cloudflare Workers allow 50 subrequests on the free plan. Source: https://developers.cloudflare.com/workers/platform/limits/'
const FETCH_RESULT = 'Main content: the guide explains subrequest limits and how to raise them.'

function offeredToolNames(rawBody: string): string[] {
  const parsed = JSON.parse(rawBody || '{}') as { tools?: Array<{ function?: { name?: string } }> }
  return (parsed.tools || []).map((entry) => String(entry.function?.name || ''))
}

function systemText(rawBody: string): string {
  const parsed = JSON.parse(rawBody || '{}') as { messages?: Array<{ role?: string, content?: unknown }> }
  const system = (parsed.messages || []).find((message) => message.role === 'system')
  return String(system?.content || '')
}

function toolResults(mock: { events: Array<{ type: string, content: string }> }) {
  return mock.events
    .filter((event) => event.type === 'tool.result')
    .map((event) => JSON.parse(event.content) as { name?: string, summary?: string, error?: string })
}

function responsesBodies(mock: ReturnType<typeof installMockBackend>): Record<string, any>[] {
  return mock.requests
    .filter((request) => request.url.endsWith('/responses'))
    .map((request) => JSON.parse(request.body))
}

function stubTool(connection: ModelConnection, provider = 'openrouter') {
  return createWebTools({
    connection,
    provider,
    baseUrl: MODEL_BASE,
    model: 'openai/gpt-4o-mini',
    budget: createSubrequestBudget(10),
  })
}

const CONNECTION: ModelConnection = {
  protocol: 'openai',
  baseUrl: MODEL_BASE,
  apiKey: 'sk-test-key-never-leaked',
  maxTokens: 512,
  reasoningEffort: '',
}

// ---------------------------------------------------------------------------
// Enabled on OpenRouter
// ---------------------------------------------------------------------------

test('web_search on OpenRouter calls the Responses API and its answer reaches the model', async () => {
  const mock = installMockBackend({
    webToolsEnabled: true,
    webResponseText: SEARCH_RESULT,
    completions: [
      completionToolCall('call_search', WEB_SEARCH_TOOL, { query: 'cloudflare workers subrequest limit' }),
      completionText('The free plan allows 50 subrequests.'),
    ],
  })
  try {
    const stream = await runWake(mock.env)
    assert.match(stream, /"type":"complete"/)

    // Both web tools are offered to the model on the first chat request.
    const offered = offeredToolNames(mock.completions[0])
    assert.ok(offered.includes(WEB_SEARCH_TOOL), 'web_search is offered when enabled')
    assert.ok(offered.includes(WEB_FETCH_TOOL), 'web_fetch is offered when enabled')

    // The nested OpenRouter Responses call names the server tool and carries the query.
    const responses = mock.requests.filter((request) => request.url.endsWith('/responses'))
    assert.equal(responses.length, 1, 'one nested web_search call was made')
    assert.equal(responses[0].method, 'POST')
    const sent = JSON.parse(responses[0].body)
    assert.equal(sent.model, 'openai/gpt-4o-mini')
    assert.deepEqual(sent.tools, [{ type: 'openrouter:web_search' }])
    assert.match(String(sent.input), /cloudflare workers subrequest limit/)

    // The result the nested call returned is what the model read on its next step.
    const second = JSON.parse(mock.completions[1]) as { messages?: Array<{ role?: string, content?: unknown }> }
    const toolMessage = (second.messages || []).find((message) => message.role === 'tool')
    assert.match(String(toolMessage?.content), /Cloudflare Workers allow 50 subrequests/)

    // The nested provider call is not a chat completion: the queue was untouched.
    assert.equal(mock.completions.length, 2)
    assert.equal(mock.patches.at(-1)?.body?.status, 'succeeded')
    assert.equal(mock.patches.at(-1)?.body?.content, 'The free plan allows 50 subrequests.')
  } finally {
    mock.restore()
  }
})

test('web_fetch on OpenRouter fetches the URL through the web_fetch server tool', async () => {
  const mock = installMockBackend({
    webToolsEnabled: true,
    webResponseText: FETCH_RESULT,
    completions: [
      completionToolCall('call_fetch', WEB_FETCH_TOOL, { url: 'https://example.com/guide' }),
      completionText('The guide explains subrequest limits.'),
    ],
  })
  try {
    await runWake(mock.env)
    const sent = responsesBodies(mock)
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].tools, [{ type: 'openrouter:web_fetch' }])
    assert.match(String(sent[0].input), /https:\/\/example\.com\/guide/)
    const second = JSON.parse(mock.completions[1]) as { messages?: Array<{ role?: string, content?: unknown }> }
    const toolMessage = (second.messages || []).find((message) => message.role === 'tool')
    assert.match(String(toolMessage?.content), /the guide explains subrequest limits/)
    assert.equal(mock.patches.at(-1)?.body?.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

// ---------------------------------------------------------------------------
// Off by default, unsupported elsewhere
// ---------------------------------------------------------------------------

test('web tools are off by default: not offered, and the prompt tells the agent how to enable them', async () => {
  const mock = installMockBackend({ completions: [completionText('Web tools are off.')] })
  try {
    await runWake(mock.env)
    const offered = offeredToolNames(mock.completions[0])
    assert.equal(offered.includes(WEB_SEARCH_TOOL), false, 'web_search is absent when off')
    assert.equal(offered.includes(WEB_FETCH_TOOL), false, 'web_fetch is absent when off')
    const system = systemText(mock.completions[0])
    assert.match(system, /# Web tools/)
    assert.match(system, /turned off for this agent \(the default\)/)
    assert.match(system, /enable "web search & fetch" for this agent in its settings/)
    assert.equal(mock.requests.some((request) => request.url.endsWith('/responses')), false)
  } finally {
    mock.restore()
  }
})

test('a non-OpenRouter provider never offers web tools even with the switch on', async () => {
  const mock = installMockBackend({
    webToolsEnabled: true,
    claimProvider: 'openai-compatible',
    completions: [completionText('Web tools are not available here.')],
  })
  try {
    await runWake(mock.env)
    const offered = offeredToolNames(mock.completions[0])
    assert.equal(offered.includes(WEB_SEARCH_TOOL), false)
    assert.equal(offered.includes(WEB_FETCH_TOOL), false)
    const system = systemText(mock.completions[0])
    assert.match(system, /# Web tools/)
    assert.match(system, /only available when the agent's provider is OpenRouter/)
    assert.equal(mock.requests.some((request) => request.url.endsWith('/responses')), false)
  } finally {
    mock.restore()
  }
})

// ---------------------------------------------------------------------------
// Errors and validation
// ---------------------------------------------------------------------------

test('web_fetch rejects a non-http URL before any provider call', async () => {
  const mock = installMockBackend({
    webToolsEnabled: true,
    completions: [
      completionToolCall('call_bad_fetch', WEB_FETCH_TOOL, { url: 'file:///etc/passwd' }),
      completionText('That URL cannot be fetched.'),
    ],
  })
  try {
    await runWake(mock.env)
    assert.equal(mock.requests.some((request) => request.url.endsWith('/responses')), false, 'no nested call was made')
    const result = toolResults(mock).find((entry) => entry.name === WEB_FETCH_TOOL)
    assert.match(String(result?.error), /only fetches http or https URLs/)
    assert.equal(mock.patches.at(-1)?.body?.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('an HTTP error from the nested call surfaces as a tool error without echoing the body', async () => {
  const mock = installMockBackend({
    webToolsEnabled: true,
    webResponseStatus: 502,
    completions: [
      completionToolCall('call_search', WEB_SEARCH_TOOL, { query: 'latest news' }),
      completionText('The web search failed.'),
    ],
  })
  try {
    await runWake(mock.env)
    const result = toolResults(mock).find((entry) => entry.name === WEB_SEARCH_TOOL)
    assert.match(String(result?.error), /Web search failed \(HTTP 502\)/)
    assert.doesNotMatch(String(result?.error), /mock web tool failure/, 'the provider body is never echoed')
    assert.equal(mock.patches.at(-1)?.body?.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('web tools validate their arguments and are parent-only', async () => {
  const [search, fetchTool] = stubTool(CONNECTION)
  assert.equal(search!.name, WEB_SEARCH_TOOL)
  assert.equal(fetchTool!.name, WEB_FETCH_TOOL)

  await assert.rejects(() => search!.execute('call', { query: '   ' }), /needs a non-empty search query/)
  await assert.rejects(
    () => search!.execute('call', { query: 'x'.repeat(WEB_SEARCH_MAX_QUERY_CHARS + 1) }),
    /query is too long/,
  )
  await assert.rejects(() => fetchTool!.execute('call', { url: '   ' }), /needs a URL/)
  await assert.rejects(() => fetchTool!.execute('call', { url: 'not a url' }), /needs a valid http or https URL/)
  await assert.rejects(() => fetchTool!.execute('call', { url: 'ftp://example.com/file' }), /only fetches http or https URLs/)
  await assert.rejects(
    () => fetchTool!.execute('call', { url: 'https://user:pass@example.com/' }),
    /does not accept URLs with credentials/,
  )

  // Internal tools are not delegated to sub-agents: the web tools are parent-only.
  const split = splitTurnTools([], stubTool(CONNECTION))
  assert.deepEqual(split.parent.map((tool) => tool.name).sort(), [WEB_FETCH_TOOL, WEB_SEARCH_TOOL])
  assert.deepEqual(split.delegable, [])
  assert.deepEqual(split.locked, [])
})

test('a workspace MCP server cannot shadow web_search or web_fetch', async () => {
  assert.deepEqual(withoutInternalNames([{ name: WEB_SEARCH_TOOL }, { name: WEB_FETCH_TOOL }]), [])
  for (const name of [WEB_SEARCH_TOOL, WEB_FETCH_TOOL]) {
    const mock = installMockBackend({
      mcpWriteTool: name,
      completions: [completionText('No web tool here.')],
    })
    try {
      await runWake(mock.env)
      assert.equal(offeredToolNames(mock.completions[0]).includes(name), false, `${name} stays reserved`)
      assert.deepEqual(mock.toolCalls, [], 'the workspace server never answered it')
    } finally {
      mock.restore()
    }
  }
})

// ---------------------------------------------------------------------------
// Prompt: all three states are always stated and deterministic
// ---------------------------------------------------------------------------

test('the prompt states the web-tools capability in enabled, off and unsupported states', () => {
  const base = { platformText: 'PLATFORM', skillsIndex: 'SKILLS', taskText: 'TASK', now: NOW }
  const enabled = composeSystemPrompt({ ...base, webTools: 'enabled' })
  const off = composeSystemPrompt({ ...base, webTools: 'off' })
  const unsupported = composeSystemPrompt({ ...base, webTools: 'unsupported' })

  assert.match(enabled, /# Web tools\n`web_search` and `web_fetch` are enabled \(OpenRouter server tools\)\./)
  assert.match(enabled, /cite the source URLs/)
  assert.match(off, /# Web tools\nWeb search and fetch are available on OpenRouter but are turned off for this agent \(the default\)\./)
  assert.match(off, /enable "web search & fetch" for this agent in its settings/)
  assert.match(unsupported, /# Web tools\nWeb search and fetch are only available when the agent's provider is OpenRouter/)

  // Absent means off; the same input always renders the same prompt.
  assert.equal(composeSystemPrompt(base), off)
  assert.equal(composeSystemPrompt({ ...base, webTools: 'enabled' }), enabled)
  assert.equal(composeSystemPrompt({ ...base, webTools: 'unsupported' }), unsupported)
  assert.notEqual(enabled, off)
  assert.notEqual(off, unsupported)
  // The section is a standing rule before the skills index and owner instructions.
  for (const prompt of [enabled, off, unsupported]) {
    assert.ok(prompt.indexOf('# Web tools') > prompt.indexOf('# Language'))
    assert.ok(prompt.indexOf('# Web tools') < prompt.indexOf('SKILLS'))
    assert.ok(prompt.indexOf('# Web tools') < prompt.indexOf('# Owner instructions'))
  }
})
