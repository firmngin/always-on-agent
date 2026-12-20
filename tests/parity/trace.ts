/**
 * The trace format both halves of the parity harness share.
 *
 * One line per outbound request the runtime made, in call order:
 *
 *   { seq, method, url_path, body_sha256, headers_of_interest }
 *
 * Bodies and secret-bearing headers are **hashed, never stored**: a model
 * request carries the provider key and a backend request carries the workspace
 * token. A hash is still enough to prove the two runtimes sent the same thing,
 * which is the whole point of comparing traces.
 *
 * Two runs of the same scenario must produce byte-identical lines, so every
 * value a runtime generates for itself is replaced by a placeholder before it is
 * hashed: ids become `<uuid#1>`, `<uuid#2>`, … in first-appearance order (so a
 * reordering still changes the hash), timestamps become `<ts>`, epoch numbers
 * under a volatile key become `<num>`, and long hex digests become `<hex>`.
 *
 * The placeholder numbering is per-run and per-line, never global: a line's hash
 * depends only on that line, which is what lets one scenario be replayed.
 */

import { createHash } from 'node:crypto'

/** Header values readable in the trace. Everything else is hashed. */
const READABLE_HEADERS = new Set(['accept', 'content-type', 'mcp-protocol-version'])

/** Transport bookkeeping whose value carries no behaviour. */
const IGNORED_HEADERS = new Set(['connection', 'content-length', 'host', 'transfer-encoding', 'accept-encoding'])

/** Keys whose value a runtime invents per run, normalized to `<num>`. */
const VOLATILE_NUMBER_KEYS = new Set([
  'accepted_at', 'at', 'created_at', 'duration_ms', 'expires_at', 'finished_at', 'now',
  'opened_at', 'started_at', 'timestamp', 'ts', 'updated_at',
])

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g
const LONG_HEX = /\b[0-9a-f]{32,}\b/gi
// OTLP span ids are 16 hex chars (not caught by LONG_HEX), and their epoch
// timestamps/measured durations are decimal strings, not ISO/volatile keys.
const OTLP_ID = /("(?:traceId|spanId|parentSpanId)":")([0-9a-f]+)(")/gi
const OTLP_NANO = /("(?:startTimeUnixNano|endTimeUnixNano)":")\d+(")/g
const OTLP_DURATION_ATTR = /("key":"duration_ms","value":\{"intValue":")\d+(")/g
/** `ts` is not the only spelling of a millisecond clock in a JSON payload. */
const VOLATILE_NUMBER = new RegExp(String.raw`("(?:${[...VOLATILE_NUMBER_KEYS].join('|')})"\s*:\s*)-?\d+`, 'g')
/**
 * The same keys one level down: a stream event's `content` is itself a JSON
 * document carried as a string, so its keys arrive escaped (`\"duration_ms\":3`).
 */
const ESCAPED_VOLATILE_NUMBER = new RegExp(String.raw`(\\"(?:${[...VOLATILE_NUMBER_KEYS].join('|')})\\"\s*:\s*)-?\d+`, 'g')

export interface RawRecord {
  seq: number
  method: string
  url: string
  headers: Record<string, string>
  body: string
}

export interface TraceLine {
  seq: number
  method: string
  url_path: string
  body_sha256: string
  headers_of_interest: Record<string, string>
}

/** One raw in-isolate record → one trace line. Pure and deterministic. */
export function toTraceLine(record: RawRecord): TraceLine {
  const parsed = safeUrl(record.url)
  return {
    seq: record.seq,
    method: record.method.toUpperCase(),
    url_path: `${parsed.pathname}${normalize(parsed.search)}`,
    body_sha256: sha256(normalizeBody(record.body)),
    headers_of_interest: headersOfInterest(record.headers),
  }
}

/** The whole log, in call order. */
export function toTraceLines(records: RawRecord[]): TraceLine[] {
  return [...records].sort((left, right) => left.seq - right.seq).map(toTraceLine)
}

/** The JSONL the two halves are compared on: one line per request, LF endings. */
export function toJsonl(lines: TraceLine[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join('')
}

/**
 * A body is canonicalised before it is hashed: object keys sorted, volatile
 * values placeholdered, whitespace dropped. A body that is not JSON is hashed as
 * text with the same placeholders applied, so a form or SSE payload still
 * compares.
 */
export function normalizeBody(body: string | undefined | null): string {
  const text = String(body ?? '')
  if (!text) return ''
  let canonical = text
  try {
    canonical = stableJson(JSON.parse(text))
  } catch {
    // Not JSON: normalize the text itself.
  }
  return normalize(canonical)
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Placeholder substitution. Numbering is by first appearance, per call. */
export function normalize(text: string): string {
  const seen = new Map<string, string>()
  const placeholder = (kind: string, value: string): string => {
    const key = `${kind}:${value.toLowerCase()}`
    const existing = seen.get(key)
    if (existing) return existing
    const count = [...seen.keys()].filter((entry) => entry.startsWith(`${kind}:`)).length + 1
    const rendered = `<${kind}#${count}>`
    seen.set(key, rendered)
    return rendered
  }
  return text
    .replace(UUID, (match) => placeholder('uuid', match))
    .replace(ISO_TIMESTAMP, (match) => placeholder('ts', match))
    .replace(OTLP_ID, (_match, prefix: string, value: string, suffix: string) => `${prefix}${placeholder('hex', value)}${suffix}`)
    .replace(OTLP_NANO, (_match, prefix: string, suffix: string) => `${prefix}<num>${suffix}`)
    .replace(OTLP_DURATION_ATTR, (_match, prefix: string, suffix: string) => `${prefix}<num>${suffix}`)
    .replace(LONG_HEX, (match) => placeholder('hex', match))
    .replace(VOLATILE_NUMBER, (_match, prefix: string) => `${prefix}"<num>"`)
    .replace(ESCAPED_VOLATILE_NUMBER, (_match, prefix: string) => `${prefix}"<num>"`)
}

/** Secret-bearing values are hashed; the safe ones are kept readable. */
function headersOfInterest(headers: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers || {})) {
    const key = name.toLowerCase()
    if (IGNORED_HEADERS.has(key)) continue
    result[key] = READABLE_HEADERS.has(key) ? normalize(String(value)) : `sha256:${sha256(`${key}:${value}`).slice(0, 16)}`
  }
  return result
}

function safeUrl(url: string): URL {
  try {
    return new URL(url)
  } catch {
    return new URL('https://unparseable.invalid/')
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}
