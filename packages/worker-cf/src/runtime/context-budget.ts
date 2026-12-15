/**
 * Bounded provider context (unit seam).
 *
 * Compaction only runs once, before the agent loop. A tool result that arrives
 * in the middle of a run — an MCP listing of a large workspace, a firmware
 * manifest — therefore never passes through it, and one oversized result can
 * push the next provider request past the model window. The Worker bounds that
 * request itself, deterministically, at every step:
 *
 *  1. the instructions (leading system messages) and the newest user message
 *     always reach the model,
 *  2. an assistant tool call never travels without its results,
 *  3. the oldest whole turns drop first — a turn is its question, its answer and
 *     its tool cycle, kept or dropped for what it costs as a whole — and the tool
 *     results that do travel share the room that is left,
 *  4. the same input yields the same request, and the input is never mutated.
 */
import type { ChatMessage } from '../pi/stream-fn'

/**
 * The estimate used everywhere in the Worker: characters / 4. It ignores the
 * system prompt and tool declarations, so every budget here is an absolute
 * number an operator sets well below the model window (see the default).
 */
export const CHARS_PER_TOKEN = 4

/** Tokens one provider request may carry without a deployment override. */
export const DEFAULT_CONTEXT_MAX_TOKENS = 24_000
export const MIN_CONTEXT_MAX_TOKENS = 2_000
export const MAX_CONTEXT_MAX_TOKENS = 400_000
/** Characters one tool result may carry; the head is kept, the tail is cut. */
export const TOOL_RESULT_MAX_CHARS = 8_000
export const TRUNCATION_MARKER = '…[truncated: '

export function estimateTokens(text: string): number {
  return Math.ceil(String(text || '').length / CHARS_PER_TOKEN)
}

/** `CONTEXT_MAX_TOKENS`, clamped; anything unreadable keeps the default. */
export function contextMaxTokens(raw: unknown): number {
  const parsed = Math.floor(Number(String(raw ?? '').trim()))
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_CONTEXT_MAX_TOKENS
  return Math.min(MAX_CONTEXT_MAX_TOKENS, Math.max(MIN_CONTEXT_MAX_TOKENS, parsed))
}

/** One tool result, head-kept, with the omitted length stated. */
export function clipToolResult(text: string, maxChars = TOOL_RESULT_MAX_CHARS): string {
  const value = String(text || '')
  const max = Math.max(0, Math.floor(Number(maxChars) || 0))
  if (value.length <= max) return value
  const omitted = value.length - max
  return `${value.slice(0, max)}${TRUNCATION_MARKER}${omitted} characters omitted]`
}

export interface ContextBudgetOptions {
  /** Tokens this request may carry. */
  maxTokens?: number
  /** Characters one tool result may carry. */
  toolResultMaxChars?: number
}

/**
 * The transcript that may be sent to the provider: unchanged when it fits, and
 * otherwise clipped/trimmed by the rules at the top of this file. Only the
 * request is bounded — the caller's own transcript (and its tool pairing) is
 * untouched, so the loop can keep working on the full result.
 */
export function boundProviderMessages(messages: ChatMessage[], options: ContextBudgetOptions = {}): ChatMessage[] {
  const budget = positiveInt(options.maxTokens, DEFAULT_CONTEXT_MAX_TOKENS)
  const toolMax = positiveInt(options.toolResultMaxChars, TOOL_RESULT_MAX_CHARS)
  let first = 0
  while (first < messages.length && messages[first]?.role === 'system') first++
  const system = messages.slice(0, first)
  const rest = messages.slice(first)
  if (!rest.length) return messages.slice()

  // A tool result is machine output: it is clipped where it arrives so one step
  // can never carry an unbounded listing.
  const clipped = rest.map((message) => message.role === 'tool'
    ? { ...message, content: clipToolResult(message.content, toolMax) }
    : message)
  const turns = groupTurns(clipped)
  // The turn that carries the newest user message is the step being answered: it
  // is always sent, even when it alone is over the budget. With no user row in the
  // transcript there is no such turn, and the newest one is kept instead.
  let required = turns.length - 1
  for (let index = turns.length - 1; index >= 0; index--) {
    if (turns[index][0].role === 'user') {
      required = index
      break
    }
  }
  let start = required
  let used = rowsTokens(system) + rowsTokens(turns.slice(required).flat())
  for (let index = required - 1; index >= 0; index--) {
    // A turn is kept or dropped for what it costs whole. Costing only the answer
    // let a small reply buy back the oversized question it answered, and the
    // request left the budget with one unconditional row.
    const cost = rowsTokens(turns[index])
    // Context is a suffix: a gap in the middle would read as a contradiction.
    if (used + cost > budget) break
    used += cost
    start = index
  }
  return [...system, ...boundToolResults(system, turns.slice(start).flat(), budget)]
}

/**
 * Split a transcript into whole turns: a `user` message opens one, and the
 * answer plus its tool cycle belong to it. A turn is the unit that is kept or
 * dropped, so a call, its results and the question they answer always travel
 * together. A transcript with no question at all — a claim that carries only
 * answers — has no user turn to open one, so each answer opens its own instead;
 * otherwise the whole transcript would be one unit and nothing could drop.
 */
function groupTurns(messages: ChatMessage[]): ChatMessage[][] {
  const asked = messages.some((message) => message.role === 'user')
  const turns: ChatMessage[][] = []
  let turn: ChatMessage[] = []
  for (const message of messages) {
    const opens = asked ? message.role === 'user' : message.role !== 'tool'
    if (opens && turn.length) {
      turns.push(turn)
      turn = []
    }
    turn.push(message)
  }
  if (turn.length) turns.push(turn)
  return turns
}

/**
 * The tool results that travel share what the request has left. The step being
 * answered cannot be dropped, so many results in one turn are cut together to
 * the remaining room instead of each holding its own cap. Nothing is cut when
 * the rows that must travel already spend the budget: there is no honest cut
 * left to make.
 */
function boundToolResults(system: ChatMessage[], keep: ChatMessage[], budget: number): ChatMessage[] {
  const results = keep.filter((message) => message.role === 'tool' && String(message.content || ''))
  if (!results.length) return keep
  const fixed = rowsChars(system) + keep.reduce(
    (total, message) => total + (message.role === 'tool' ? 0 : rowsChars([message])),
    0,
  )
  // Every cut states how much it left out, and that marker costs characters too.
  const overhead = results.length * (TRUNCATION_MARKER.length + ' characters omitted]'.length + 10)
  const room = budget * CHARS_PER_TOKEN - fixed - overhead
  const total = results.reduce((sum, message) => sum + String(message.content).length, 0)
  if (room <= 0 || total <= room) return keep
  const shares = evenShares(results.map((message) => String(message.content).length), room)
  let index = 0
  return keep.map((message) => {
    if (message.role !== 'tool' || !String(message.content || '')) return message
    const share = shares[index++]
    return String(message.content).length <= share ? message : { ...message, content: clipToolResult(message.content, share) }
  })
}

/** Splits `room` characters over `lengths`: the short ones keep all they have. */
function evenShares(lengths: number[], room: number): number[] {
  const shares = lengths.map(() => 0)
  let pending = lengths.map((_length, index) => index)
  let left = room
  while (pending.length) {
    const share = Math.floor(left / pending.length)
    const fits = pending.filter((index) => lengths[index] <= share)
    if (!fits.length) {
      for (const index of pending) shares[index] = Math.max(0, share)
      break
    }
    for (const index of fits) {
      shares[index] = lengths[index]
      left -= lengths[index]
    }
    pending = pending.filter((index) => !fits.includes(index))
  }
  return shares
}

function rowsChars(messages: ChatMessage[]): number {
  let chars = 0
  for (const message of messages) {
    chars += String(message.content || '').length
    for (const call of message.tool_calls || []) {
      chars += String(call.function?.name || '').length + String(call.function?.arguments || '').length
    }
  }
  return chars
}

function rowsTokens(messages: ChatMessage[]): number {
  return Math.ceil(rowsChars(messages) / CHARS_PER_TOKEN)
}

function positiveInt(raw: unknown, fallback: number): number {
  const parsed = Math.floor(Number(raw))
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return parsed
}
