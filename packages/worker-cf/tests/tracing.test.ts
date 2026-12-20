/**
 * OTLP tracing (`src/runtime/tracing.ts`): env-gated, bounded, best-effort, and
 * nothing secret in the payload.
 *
 * The unit cases pin the OTLP JSON shape and the GenAI attribute names; the
 * runWake cases prove tracing stays off when the env is unset (or not https) and
 * that a real turn exports its root span, model spans and tool span after the
 * terminal report.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_OTEL_SERVICE_NAME,
  MAX_TRACE_SPANS,
  resolveTracingConfig,
  RunTrace,
  type TracingConfig,
} from '../src/runtime/tracing.ts'
import { createSubrequestBudget, SubrequestBudget } from '../src/runtime/subrequest-budget.ts'
import {
  AGENT_ID,
  API,
  CONVERSATION_ID,
  MCP_URL,
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  completionToolCall,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'

const OTEL_ENDPOINT = 'https://otel.test.local/v1/traces'
const SERVICE_NAME = 'tracing-test-service'
const MODEL = 'openai/gpt-4o-mini'

function config(overrides: Partial<TracingConfig> = {}): TracingConfig {
  return { endpoint: OTEL_ENDPOINT, serviceName: DEFAULT_OTEL_SERVICE_NAME, ...overrides }
}

type OtlpValue = {
  stringValue?: string
  intValue?: string
  boolValue?: boolean
  arrayValue?: { values: Array<{ stringValue?: string }> }
}
type OtlpSpan = {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: Array<{ key: string, value: OtlpValue }>
}

function attrs(span: OtlpSpan): Record<string, OtlpValue> {
  return Object.fromEntries(span.attributes.map((entry) => [entry.key, entry.value]))
}

function spansOf(payload: unknown): OtlpSpan[] {
  const resourceSpans = (payload as { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> }).resourceSpans
  return resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

test('tracing is configured only by a valid https OTLP endpoint', () => {
  assert.equal(resolveTracingConfig(undefined), null)
  assert.equal(resolveTracingConfig({}), null)
  assert.equal(resolveTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: '   ' }), null)
  assert.equal(resolveTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'not a url' }), null)
  assert.equal(resolveTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.test.local/v1/traces' }), null)
  assert.equal(resolveTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: 'https://user:pass@collector.test.local/v1/traces' }), null)

  assert.deepEqual(resolveTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: `  ${OTEL_ENDPOINT}  ` }), {
    endpoint: OTEL_ENDPOINT,
    serviceName: DEFAULT_OTEL_SERVICE_NAME,
  })
  assert.equal(DEFAULT_OTEL_SERVICE_NAME, 'always-on-agent')
  assert.deepEqual(
    resolveTracingConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: OTEL_ENDPOINT, OTEL_SERVICE_NAME: '  my-service  ' }),
    { endpoint: OTEL_ENDPOINT, serviceName: 'my-service' },
  )
})

// ---------------------------------------------------------------------------
// The collector and the OTLP payload
// ---------------------------------------------------------------------------

test('one run records the invoke_agent root and GenAI chat/execute_tool child spans', () => {
  const now = (): number => Date.UTC(2026, 11, 20, 10, 0, 0)
  const trace = new RunTrace({
    config: config({ serviceName: SERVICE_NAME }),
    agentName: 'Pump Agent',
    conversationId: 'conversation-1',
    model: MODEL,
    now,
  })
  trace.recordModelCall({
    model: MODEL,
    startedAt: now(),
    durationMs: 250,
    inputTokens: 120,
    outputTokens: 30,
    finishReason: 'toolUse',
  })
  trace.recordToolCall({ name: 'list_devices', callId: 'call_1', startedAt: now() + 250, durationMs: 42 })
  trace.end(now() + 500)

  const payload = trace.toOtlp()
  const resource = (payload as any).resourceSpans[0].resource
  assert.deepEqual(resource.attributes, [{ key: 'service.name', value: { stringValue: SERVICE_NAME } }])

  const spans = spansOf(payload)
  assert.equal(spans.length, 3)
  const [root, chat, tool] = spans

  assert.equal(root.name, 'invoke_agent')
  assert.match(root.traceId, /^[0-9a-f]{32}$/)
  assert.match(root.spanId, /^[0-9a-f]{16}$/)
  assert.equal(root.parentSpanId, undefined)
  assert.equal(root.startTimeUnixNano, String(BigInt(now()) * 1_000_000n))
  assert.equal(root.endTimeUnixNano, String(BigInt(now() + 500) * 1_000_000n))
  const rootAttrs = attrs(root)
  assert.equal(rootAttrs['gen_ai.operation.name'].stringValue, 'invoke_agent')
  assert.equal(rootAttrs['gen_ai.agent.name'].stringValue, 'Pump Agent')
  assert.equal(rootAttrs['gen_ai.conversation.id'].stringValue, 'conversation-1')
  assert.equal(rootAttrs['gen_ai.request.model'].stringValue, MODEL)

  assert.equal(chat.name, 'chat')
  assert.equal(chat.traceId, root.traceId)
  assert.equal(chat.parentSpanId, root.spanId)
  const chatAttrs = attrs(chat)
  assert.equal(chatAttrs['gen_ai.operation.name'].stringValue, 'chat')
  assert.equal(chatAttrs['gen_ai.request.model'].stringValue, MODEL)
  assert.equal(chatAttrs['gen_ai.usage.input_tokens'].intValue, '120')
  assert.equal(chatAttrs['gen_ai.usage.output_tokens'].intValue, '30')
  assert.deepEqual(
    chatAttrs['gen_ai.response.finish_reasons'].arrayValue?.values.map((value) => value.stringValue),
    ['tool_calls'],
  )

  assert.equal(tool.name, 'execute_tool')
  assert.equal(tool.parentSpanId, root.spanId)
  const toolAttrs = attrs(tool)
  assert.equal(toolAttrs['gen_ai.operation.name'].stringValue, 'execute_tool')
  assert.equal(toolAttrs['gen_ai.tool.name'].stringValue, 'list_devices')
  assert.equal(toolAttrs['gen_ai.tool.call.id'].stringValue, 'call_1')
  assert.equal(toolAttrs.duration_ms.intValue, '42')
  assert.equal(tool.endTimeUnixNano, String(BigInt(now() + 250 + 42) * 1_000_000n))
})

test('the collector is bounded and drops spans past the cap only', () => {
  const trace = new RunTrace({ config: config(), agentName: 'A', conversationId: 'C', model: MODEL, now: () => 1000 })
  for (let index = 0; index < MAX_TRACE_SPANS * 2; index++) {
    trace.recordToolCall({ name: 'list_devices', callId: `call_${index}`, startedAt: 1000, durationMs: 1 })
  }
  assert.equal(trace.spanCount, MAX_TRACE_SPANS)
  const spans = spansOf(trace.toOtlp())
  assert.equal(spans[0].name, 'invoke_agent')
  assert.equal(spans.filter((span) => span.name === 'execute_tool').length, MAX_TRACE_SPANS - 1)
})

// ---------------------------------------------------------------------------
// The exporter
// ---------------------------------------------------------------------------

test('the OTLP export is one POST, JSON, best-effort and carries no secrets', async () => {
  const requests: Array<{ url: string, method: string, body: string, headers: Record<string, string> }> = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init: any = {}) => {
    requests.push({
      url: String(input?.url || input),
      method: String(init?.method || 'GET').toUpperCase(),
      body: String(init?.body || ''),
      headers: (init?.headers || {}) as Record<string, string>,
    })
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  try {
    const trace = new RunTrace({
      config: config({ serviceName: SERVICE_NAME }),
      agentName: 'Pump Agent',
      conversationId: 'conversation-1',
      model: MODEL,
      now: () => 1_700_000_000_000,
    })
    trace.recordModelCall({ model: MODEL, startedAt: 1_700_000_000_000, durationMs: 10, inputTokens: 5, outputTokens: 2, finishReason: 'stop' })
    const budget = createSubrequestBudget(200)
    assert.equal(await trace.export(budget), true)
    assert.equal(await trace.export(budget), false, 'only one flush per run')

    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, OTEL_ENDPOINT)
    assert.equal(requests[0].method, 'POST')
    assert.equal(requests[0].headers['content-type'], 'application/json')

    const raw = requests[0].body
    const payload = JSON.parse(raw)
    assert.equal(spansOf(payload)[0].name, 'invoke_agent')
    assert.doesNotMatch(raw, new RegExp(MODEL_API_KEY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.doesNotMatch(raw, /fng_aow_|mcp-test-token|Bearer|sk-test-key/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('an export that cannot be paid for or delivered never throws', async () => {
  let calls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    calls += 1
    throw new Error('collector unreachable')
  }) as typeof fetch
  try {
    const trace = new RunTrace({ config: config(), agentName: 'A', conversationId: 'C', model: MODEL, now: () => 1000 })
    assert.equal(await trace.export(createSubrequestBudget(200)), false)
    assert.equal(calls, 1)

    // A budget too small for bestEffort traffic refuses without a fetch at all.
    const refused = new RunTrace({ config: config(), agentName: 'A', conversationId: 'C', model: MODEL, now: () => 1000 })
    assert.equal(await refused.export(new SubrequestBudget(1)), false)
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

// ---------------------------------------------------------------------------
// A real turn
// ---------------------------------------------------------------------------

test('no tracing fetch happens when the endpoint is unset or not https', async () => {
  for (const env of [{}, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel.test.local/v1/traces' }]) {
    const mock = installMockBackend({ completions: [completionText('ok')], env })
    try {
      await runWake(mock.env)
      assert.equal(mock.requests.some((request) => request.url.includes('otel.test.local')), false)
      assert.equal(
        mock.requests.every((request) =>
          request.url.startsWith(MODEL_BASE) || request.url.startsWith(API) || request.url.startsWith(MCP_URL)),
        true,
        'every request went to the backend, provider or MCP — never a collector',
      )
      assert.equal(mock.requests.some((request) => request.body.includes('resourceSpans')), false)
    } finally {
      mock.restore()
    }
  }
})

test('a real turn exports one OTLP payload with root, chat and execute_tool spans after the report', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_living', 'list_devices', { limit: 5 }),
      completionText('living-room-sensor is online.'),
    ],
    claimUsage: { prompt: 120, completion: 30 },
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: OTEL_ENDPOINT, OTEL_SERVICE_NAME: SERVICE_NAME },
  })
  try {
    await runWake(mock.env)

    const traceRequests = mock.requests.filter((request) => request.url === OTEL_ENDPOINT)
    assert.equal(traceRequests.length, 1, 'one flush per run')
    assert.equal(traceRequests[0].method, 'POST')

    const patchIndex = mock.requests.findIndex((request) =>
      request.method === 'PATCH' && request.url.includes(`/agents/${AGENT_ID}/runs/`))
    const traceIndex = mock.requests.findIndex((request) => request.url === OTEL_ENDPOINT)
    assert.ok(patchIndex >= 0, 'the terminal report was sent')
    assert.ok(traceIndex > patchIndex, 'the trace is flushed after the report')

    const raw = traceRequests[0].body
    const payload = JSON.parse(raw)
    const resource = (payload as any).resourceSpans[0].resource
    assert.deepEqual(resource.attributes, [{ key: 'service.name', value: { stringValue: SERVICE_NAME } }])

    const spans = spansOf(payload)
    const root = spans.find((span) => span.name === 'invoke_agent')
    assert.ok(root, 'the root span is always present')
    const rootAttrs = attrs(root)
    assert.equal(rootAttrs['gen_ai.operation.name'].stringValue, 'invoke_agent')
    assert.equal(rootAttrs['gen_ai.agent.name'].stringValue, AGENT_ID)
    assert.equal(rootAttrs['gen_ai.conversation.id'].stringValue, CONVERSATION_ID)
    assert.equal(rootAttrs['gen_ai.request.model'].stringValue, MODEL)
    assert.match(root.traceId, /^[0-9a-f]{32}$/)
    assert.match(root.spanId, /^[0-9a-f]{16}$/)

    // Two model steps, each a chat child of the root span.
    const chats = spans.filter((span) => span.name === 'chat')
    assert.equal(chats.length, 2)
    for (const chat of chats) {
      assert.equal(chat.parentSpanId, root.spanId)
      assert.equal(chat.traceId, root.traceId)
      const chatAttrs = attrs(chat)
      assert.equal(chatAttrs['gen_ai.operation.name'].stringValue, 'chat')
      assert.equal(chatAttrs['gen_ai.request.model'].stringValue, MODEL)
      assert.equal(chatAttrs['gen_ai.usage.input_tokens'].intValue, '120')
      assert.equal(chatAttrs['gen_ai.usage.output_tokens'].intValue, '30')
    }
    assert.deepEqual(
      chats.map((span) => attrs(span)['gen_ai.response.finish_reasons'].arrayValue?.values.map((value) => value.stringValue)),
      [['tool_calls'], ['stop']],
    )

    // The MCP tool call is one execute_tool child.
    const tool = spans.find((span) => span.name === 'execute_tool')
    assert.ok(tool)
    assert.equal(tool.parentSpanId, root.spanId)
    const toolAttrs = attrs(tool)
    assert.equal(toolAttrs['gen_ai.operation.name'].stringValue, 'execute_tool')
    assert.equal(toolAttrs['gen_ai.tool.name'].stringValue, 'list_devices')
    assert.equal(toolAttrs['gen_ai.tool.call.id'].stringValue, 'call_living')
    assert.ok(Number(toolAttrs.duration_ms.intValue) >= 0)

    // Nothing secret or conversational is carried in the payload.
    assert.doesNotMatch(raw, /sk-test-key-never-leaked|fng_aow_mock_workspace_token|mcp-test-token|Bearer/)
    assert.doesNotMatch(raw, /Which devices are online\?/)
    assert.equal(mock.patches[0]?.body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})
