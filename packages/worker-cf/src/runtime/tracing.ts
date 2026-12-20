/**
 * OpenTelemetry tracing for one run: a bounded span collector and an OTLP/HTTP
 * JSON exporter, with no new dependency.
 *
 * Disabled unless `OTEL_EXPORTER_OTLP_ENDPOINT` is a valid https URL (the
 * traces URL itself, e.g. `https://collector.example.com/v1/traces`), so a
 * deployment that does not export traces pays nothing. The spans use the
 * (development) GenAI semantic-convention attribute names:
 *
 *   invoke_agent  gen_ai.operation.name, gen_ai.agent.name,
 *                 gen_ai.conversation.id, gen_ai.request.model
 *   chat          + gen_ai.usage.input_tokens, gen_ai.usage.output_tokens,
 *                   gen_ai.response.finish_reasons
 *   execute_tool  gen_ai.tool.name, gen_ai.tool.call.id, duration_ms
 *
 * The export is one best-effort request from the turn's own subrequest budget,
 * sent at turn end after the terminal report: a refused slot, an unreachable
 * collector or a timeout can never fail or hold a turn. Nothing secret is
 * recorded — no provider key, MCP token, Authorization header, prompt text or
 * tool arguments, only the identifiers and counts named above.
 */

import { fetchWithBudget, type SubrequestBudget } from './subrequest-budget.ts'

export const DEFAULT_OTEL_SERVICE_NAME = 'always-on-agent'
/** Bound on the export request: a slow collector must not hold the invocation. */
export const TRACE_EXPORT_TIMEOUT_MS = 3_000
/** Bound on spans collected for one run: root plus model/tool spans of a full turn. */
export const MAX_TRACE_SPANS = 256
/** Bound on one string attribute value. */
const MAX_ATTRIBUTE_CHARS = 512
const SCOPE_NAME = 'always-on-agent'

export interface TracingEnv {
  OTEL_EXPORTER_OTLP_ENDPOINT?: string
  OTEL_SERVICE_NAME?: string
}

export interface TracingConfig {
  /** The OTLP/HTTP traces URL the payload is POSTed to. */
  endpoint: string
  /** Resource `service.name`. */
  serviceName: string
}

export type TraceAttributeValue = string | number | boolean | readonly string[]

interface CollectedSpan {
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startMs: number
  endMs: number
  attributes: Record<string, TraceAttributeValue>
}

export interface RunTraceOptions {
  config: TracingConfig
  agentName: string
  conversationId: string
  model: string
  /** Clock seam for tests; epoch milliseconds. */
  now?: () => number
}

export interface ModelCallSpan {
  model?: string
  /** Epoch ms when the model request opened. */
  startedAt: number
  durationMs: number
  inputTokens?: number
  outputTokens?: number
  finishReason?: string
}

export interface ToolCallSpan {
  name: string
  callId: string
  startedAt: number
  durationMs: number
  isError?: boolean
}

/** The deployment's tracing configuration, or null when tracing is off/unusable. */
export function resolveTracingConfig(env: TracingEnv | null | undefined): TracingConfig | null {
  const raw = String(env?.OTEL_EXPORTER_OTLP_ENDPOINT ?? '').trim()
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:') return null
  // A URL with credentials would put them in the request and our logs.
  if (parsed.username || parsed.password) return null
  const serviceName = bounded(String(env?.OTEL_SERVICE_NAME ?? '').trim()) || DEFAULT_OTEL_SERVICE_NAME
  return { endpoint: parsed.toString(), serviceName }
}

/** One run's spans: root `invoke_agent` plus a bounded list of child spans. */
export class RunTrace {
  readonly traceId: string
  readonly rootSpanId: string
  private readonly now: () => number
  private readonly spans: CollectedSpan[] = []
  private rootEndedAt: number | null = null
  private exported = false

  constructor(private readonly options: RunTraceOptions) {
    this.now = options.now ?? (() => Date.now())
    this.traceId = randomHex(16)
    this.rootSpanId = randomHex(8)
    this.spans.push({
      spanId: this.rootSpanId,
      name: 'invoke_agent',
      kind: 1,
      startMs: this.now(),
      endMs: 0,
      attributes: {
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.name': options.agentName || 'agent',
        'gen_ai.conversation.id': options.conversationId || '',
        'gen_ai.request.model': options.model || '',
      },
    })
  }

  /** Number of spans collected (root included). */
  get spanCount(): number {
    return this.spans.length
  }

  /** Closes the root span; the first call wins. */
  end(at: number = this.now()): void {
    if (this.rootEndedAt !== null) return
    this.rootEndedAt = at
    this.spans[0].endMs = Math.max(at, this.spans[0].startMs)
  }

  recordModelCall(call: ModelCallSpan): void {
    if (!this.canAdd()) return
    const duration = Math.max(0, Math.trunc(Number(call.durationMs) || 0))
    const tokenCount = (value: unknown): number => Math.max(0, Math.trunc(Number(value) || 0))
    this.addChild({
      name: 'chat',
      startMs: Number.isFinite(call.startedAt) ? call.startedAt : Math.max(0, this.now() - duration),
      durationMs: duration,
      attributes: {
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': call.model || this.options.model || '',
        'gen_ai.usage.input_tokens': tokenCount(call.inputTokens),
        'gen_ai.usage.output_tokens': tokenCount(call.outputTokens),
        'gen_ai.response.finish_reasons': [finishReason(call.finishReason)],
      },
    })
  }

  recordToolCall(call: ToolCallSpan): void {
    if (!this.canAdd()) return
    const duration = Math.max(0, Math.trunc(Number(call.durationMs) || 0))
    this.addChild({
      name: 'execute_tool',
      startMs: Number.isFinite(call.startedAt) ? call.startedAt : Math.max(0, this.now() - duration),
      durationMs: duration,
      attributes: {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': call.name || '',
        'gen_ai.tool.call.id': call.callId || '',
        duration_ms: duration,
      },
    })
  }

  /** The OTLP/HTTP JSON `ExportTraceServiceRequest` for the collected spans. */
  toOtlp(): Record<string, unknown> {
    const rootEnd = this.rootEndedAt ?? this.now()
    const spans = this.spans.map((span) => ({
      traceId: this.traceId,
      spanId: span.spanId,
      ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
      name: span.name,
      kind: span.kind,
      startTimeUnixNano: unixNanos(span.startMs),
      endTimeUnixNano: unixNanos(span.parentSpanId ? span.endMs : Math.max(rootEnd, span.startMs)),
      attributes: Object.entries(span.attributes).map(([key, value]) => ({ key, value: otlpValue(value) })),
    }))
    return {
      resourceSpans: [{
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: this.options.config.serviceName } }],
        },
        scopeSpans: [{
          scope: { name: SCOPE_NAME },
          spans,
        }],
      }],
    }
  }

  /**
   * Sends the spans once, from the invocation's best-effort budget. Never
   * throws: an export that cannot be paid for or delivered is simply dropped.
   */
  async export(budget: SubrequestBudget): Promise<boolean> {
    if (this.exported) return false
    this.exported = true
    this.end()
    if (!budget.allows('bestEffort')) return false
    try {
      const response = await fetchWithBudget(budget, this.options.config.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(this.toOtlp()),
        signal: AbortSignal.timeout(TRACE_EXPORT_TIMEOUT_MS),
      }, 'bestEffort')
      try {
        await response.body?.cancel()
      } catch {
        // Best effort: the spans were sent; an unreadable body changes nothing.
      }
      return response.ok
    } catch {
      return false
    }
  }

  private canAdd(): boolean {
    return this.spans.length < MAX_TRACE_SPANS
  }

  private addChild(input: { name: string, startMs: number, durationMs: number, attributes: Record<string, TraceAttributeValue> }): void {
    this.spans.push({
      spanId: randomHex(8),
      parentSpanId: this.rootSpanId,
      name: input.name,
      kind: 1,
      startMs: input.startMs,
      endMs: input.startMs + input.durationMs,
      attributes: input.attributes,
    })
  }
}

/** Random hex of `bytes` bytes: 16 -> 32-char trace id, 8 -> 16-char span id. */
function randomHex(bytes: number): string {
  const raw = new Uint8Array(bytes)
  crypto.getRandomValues(raw)
  // An all-zero id is not a valid trace/span id; the odds are negligible but the cost is one byte.
  if (raw.every((value) => value === 0)) raw[bytes - 1] = 1
  return [...raw].map((value) => value.toString(16).padStart(2, '0')).join('')
}

function unixNanos(ms: number): string {
  const whole = Math.max(0, Math.trunc(Number(ms) || 0))
  return (BigInt(whole) * 1_000_000n).toString()
}

function otlpValue(value: TraceAttributeValue): Record<string, unknown> {
  if (typeof value === 'boolean') return { boolValue: value }
  if (typeof value === 'number') return { intValue: String(Math.trunc(Number.isFinite(value) ? value : 0)) }
  if (typeof value === 'string') return { stringValue: bounded(value) }
  return { arrayValue: { values: value.map((entry) => ({ stringValue: bounded(String(entry)) })) } }
}

function bounded(value: string): string {
  return value.length > MAX_ATTRIBUTE_CHARS ? value.slice(0, MAX_ATTRIBUTE_CHARS) : value
}

/** pi's StopReason -> the GenAI convention's finish reason. */
function finishReason(reason: string | undefined): string {
  const raw = String(reason || '').trim()
  if (!raw) return 'stop'
  if (raw === 'toolUse') return 'tool_calls'
  return raw.toLowerCase()
}
