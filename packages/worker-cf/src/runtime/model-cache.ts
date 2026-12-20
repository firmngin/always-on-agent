/**
 * Per-step model response memoisation for one run.
 *
 * A re-dispatched run already resumes its tool work from the run journal, but
 * it used to ask the provider for every assistant step again — paying twice for
 * a reply it already received. This module is the small, platform-free half of
 * the fix (`docs/steer-and-durability.md` §8): a request digest and a bounded
 * per-run state of cached `AssistantMessage` replies, stored in the agent's
 * Durable Object beside the journal (`run_model_cache_v1:run:<run_id>`).
 *
 * The digest is SHA-256 over the canonical request: model id, provider
 * protocol, the transcript the request is built from, and the offered tool
 * declarations. What is deliberately *not* hashed:
 *   - `timestamp`, `durationMs`, `usage`, `responseId`, `diagnostics` and call
 *     ids — bookkeeping the provider does not reason over, and values a
 *     re-dispatch regenerates;
 *   - thinking blocks, tool result `details` and system `sections`/tool-delta
 *     declarations — this runtime does not send them to the provider (the
 *     offered tools are hashed separately, in order).
 *
 * The one volatile value that *is* in the request is the prompt clock:
 * `composeSystemPrompt` embeds `promptClock(Date.now())` down to the second.
 * For hashing only, the `Now:` line inside `# Current time` is replaced with a
 * fixed placeholder, so a re-dispatch seconds or minutes later hashes the same
 * when only the clock moved. The model still reads the real clock; a replayed
 * answer was produced under an earlier clock, which is acceptable for a
 * memoised step of the same run and is accepted explicitly here.
 *
 * Bounds: at most `MAX_MODEL_CACHE_STEPS` (16) steps, at most
 * `MAX_MODEL_CACHE_MESSAGE_BYTES` (32 KiB) of JSON per message (a larger
 * message is skipped, never truncated), and `MAX_MODEL_CACHE_BYTES` (96 KiB) of
 * total state so the value stays under the object's 128 KiB cap. A full run
 * stops recording; nothing already recorded is evicted. Entries expire after
 * `RUN_JOURNAL_TTL_MS` (2 h), matching the journal.
 */

import type {
  AssistantMessage,
  ImageContent,
  Message,
  TextContent,
  ToolCall,
} from '@earendil-works/pi-ai'
import { RUN_JOURNAL_TTL_MS } from './tool-journal'

/** One cached assistant reply, keyed by the request digest that produced it. */
export interface CachedModelStep {
  digest: string
  message: AssistantMessage
}

/** The per-run value the object stores under `run_model_cache_v1:run:<run_id>`. */
export interface RunModelCacheState {
  run_id: string
  created_at: number
  steps: CachedModelStep[]
}

export const RUN_MODEL_CACHE_KEY_PREFIX = 'run_model_cache_v1:run:'
export const RUN_MODEL_CACHE_TTL_MS = RUN_JOURNAL_TTL_MS
export const MAX_MODEL_CACHE_STEPS = 16
/** JSON bytes one cached assistant message may have; larger replies are not cached. */
export const MAX_MODEL_CACHE_MESSAGE_BYTES = 32 * 1024
/** Total JSON bytes of one run's state, kept under the Durable Object's 128 KiB value cap. */
export const MAX_MODEL_CACHE_BYTES = 96 * 1024

export function runModelCacheKey(runId: string): string {
  return `${RUN_MODEL_CACHE_KEY_PREFIX}${runId}`
}

/** One offered tool declaration, as the provider request carries it. */
export interface ModelToolDeclaration {
  name: string
  description?: string
  /** JSON schema of the arguments; canonicalised with sorted keys. */
  inputSchema?: unknown
}

export interface ModelRequestDigestInput {
  model: string
  protocol: string
  /** The pi transcript the request is built from, after `transformContext`. */
  messages: readonly Message[]
  tools: readonly ModelToolDeclaration[]
}

/**
 * The digest of one provider request: SHA-256 hex over the canonical JSON of
 * the model id, protocol, normalised transcript and offered tool declarations.
 * The platform's own `crypto.subtle.digest` is used, never a hand-rolled hash.
 */
export async function modelRequestDigest(input: ModelRequestDigestInput): Promise<string> {
  const messages: unknown[] = []
  for (const message of input.messages || []) {
    const normalised = normalizeDigestMessage(message)
    if (normalised) messages.push(normalised)
  }
  const tools = (input.tools || []).map((tool) => ({
    name: String(tool?.name ?? ''),
    description: String(tool?.description ?? ''),
    parameters: tool?.inputSchema ?? { type: 'object' },
  }))
  const canonical = canonicalJson({
    model: String(input.model ?? ''),
    protocol: String(input.protocol ?? ''),
    messages,
    tools,
  })
  return await sha256Hex(canonical)
}

/**
 * The one line `promptClock` makes volatile: `Now: <local> ... <UTC>.`. Replaced
 * for hashing only, so the rest of the clock block (the owner's zone and the
 * UTC-storage rules) still distinguishes prompts.
 */
const PROMPT_CLOCK_LINE = /(^# Current time\n)Now: [^\n]*/gm

/** A system prompt copy with the volatile `Now:` line neutralised for hashing. */
export function normalizePromptClockForDigest(text: string): string {
  return String(text ?? '').replace(PROMPT_CLOCK_LINE, '$1Now: <clock omitted from digest>')
}

/** The semantic shape of one transcript message, or null when it sends nothing. */
function normalizeDigestMessage(message: Message): unknown | null {
  if (!message || typeof message !== 'object') return null
  if (message.role === 'system') {
    const text = normalizePromptClockForDigest(contentText(message.content))
    // An empty system row carries tool declarations only (`getCurrentTools`
    // replays them; the offered tools are hashed separately) and is skipped by
    // the wire flattening exactly as it is here.
    if (!text) return null
    return { role: 'system', content: text }
  }
  if (message.role === 'user') {
    if (typeof message.content === 'string') return { role: 'user', content: message.content }
    const blocks = Array.isArray(message.content) ? message.content : []
    const text = contentText(blocks)
    const images = blocks
      .filter((block): block is ImageContent => block?.type === 'image')
      .map((image) => ({ mimeType: image.mimeType, data: image.data }))
    return { role: 'user', content: text, ...(images.length ? { images } : {}) }
  }
  if (message.role === 'assistant') {
    const blocks = Array.isArray(message.content) ? message.content : []
    const text = contentText(blocks)
    const toolCalls = blocks
      .filter((block): block is ToolCall => block?.type === 'toolCall')
      .map((call) => ({ name: call.name, arguments: call.arguments ?? {} }))
    // Empty assistant turns are dropped on the wire too (several providers
    // reject them), so they contribute nothing to the digest.
    if (!text && !toolCalls.length) return null
    return { role: 'assistant', content: text, ...(toolCalls.length ? { toolCalls } : {}) }
  }
  if (message.role === 'toolResult') {
    return {
      role: 'toolResult',
      toolName: String(message.toolName ?? ''),
      content: contentText(message.content),
      isError: message.isError === true,
    }
  }
  return null
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is TextContent => block?.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

/** Deterministic JSON: object keys sorted at every level, JSON scalar rules. */
function canonicalJson(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return 'null'
  const type = typeof value
  if (type === 'string') return JSON.stringify(value)
  if (type === 'number') return Number.isFinite(value as number) ? String(value) : 'null'
  if (type === 'boolean') return value ? 'true' : 'false'
  if (type !== 'object') return JSON.stringify(String(value))
  if (depth >= 64) return '"[deep]"'
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, depth + 1)).join(',')}]`
  const record = value as Record<string, unknown>
  const parts: string[] = []
  for (const key of Object.keys(record).sort()) {
    const item = record[key]
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
    parts.push(`${JSON.stringify(key)}:${canonicalJson(item, depth + 1)}`)
  }
  return `{${parts.join(',')}}`
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('')
}

// ---------------------------------------------------------------------------
// State helpers: TTL, duplicate skip, bounds. Pure, so both hosts share them.
// ---------------------------------------------------------------------------

/** The stored state when it still lives, or null when missing/expired. */
export function liveRunModelCache(state: RunModelCacheState | null | undefined, now: number): RunModelCacheState | null {
  if (!state || !state.run_id || !Array.isArray(state.steps)) return null
  if (now - Number(state.created_at || 0) > RUN_MODEL_CACHE_TTL_MS) return null
  return { ...state, steps: [...state.steps] }
}

/** UTF-8 JSON bytes of one message, or Infinity when it cannot be serialised. */
export function modelMessageBytes(message: unknown): number {
  try {
    const json = JSON.stringify(message)
    return json ? new TextEncoder().encode(json).length : 0
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

/** True when one assistant message fits the per-message cache bound. */
export function cacheableModelMessage(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const bytes = modelMessageBytes(message)
  return bytes > 0 && bytes <= MAX_MODEL_CACHE_MESSAGE_BYTES
}

/**
 * Appends one step to the run's state, or returns null when nothing may be
 * recorded (duplicate digest, full, oversized, or a malformed step). Nothing is
 * evicted to make room: the earliest steps are the ones a re-dispatch replays.
 */
export function recordModelStepState(
  state: RunModelCacheState | null | undefined,
  runId: string,
  step: CachedModelStep,
  now: number,
): RunModelCacheState | null {
  const id = String(runId || '')
  const digest = String(step?.digest || '')
  if (!id || !digest || !step?.message || typeof step.message !== 'object') return null
  const live = liveRunModelCache(state, now)
  const current = live && live.run_id === id ? live : null
  const steps = current ? current.steps : []
  if (steps.some((entry) => entry.digest === digest)) return null
  if (steps.length >= MAX_MODEL_CACHE_STEPS) return null
  const bytes = modelMessageBytes(step.message)
  if (!Number.isFinite(bytes) || bytes > MAX_MODEL_CACHE_MESSAGE_BYTES) return null
  const next: RunModelCacheState = current
    ? { run_id: id, created_at: current.created_at, steps: [...steps, { digest, message: step.message }] }
    : { run_id: id, created_at: now, steps: [{ digest, message: step.message }] }
  if (modelMessageBytes(next) > MAX_MODEL_CACHE_BYTES) return null
  return next
}
