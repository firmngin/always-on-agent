/**
 * Bounded provider context (unit seam).
 *
 * Compaction only runs once, before the agent loop. A tool result that arrives
 * in the middle of a run — an MCP listing of a large workspace, a firmware
 * manifest — therefore never passes through it, and one oversized result can
 * push the next provider request past the model window. The Worker bounds that
 * request itself, deterministically, at every step:
 *
 *  1. the instructions (system messages) and the newest user message always
 *     reach the model,
 *  2. an assistant tool call never travels without its results,
 *  3. the oldest whole turns drop first — a turn is its question, its answer and
 *     its tool cycle, kept or dropped for what it costs as a whole — and the tool
 *     results that do travel share the room that is left,
 *  4. the same input yields the same request, and the input is never mutated.
 *
 * The rules run once, over a shape-free row model, so the two engines bound
 * identically: the builtin loop calls `boundProviderMessages` on its
 * `ChatMessage[]` right before the request, and the pi engine calls
 * `boundTranscriptMessages` on its transcript from the loop's `transformContext`
 * hook — the same point in pi's request lifecycle.
 */
import type { Message } from '@earendil-works/pi-ai'
import { contentText } from '@earendil-works/pi-ai'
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

// ---------------------------------------------------------------------------
// The shape-free row the rules run on
// ---------------------------------------------------------------------------

type RowKind = 'system' | 'user' | 'assistant' | 'tool'

/**
 * One row of a provider request as the bounding rules see it. `kind` decides
 * grouping and what may be cut, `chars` is what the row costs, and a tool row
 * carries the text a cut may shorten plus the way to rebuild itself with it.
 */
interface BudgetRow<M> {
  message: M
  kind: RowKind
  chars: number
  result?: { text: string, shorten: (text: string) => { message: M, chars: number } }
}

function boundRows<M>(rows: BudgetRow<M>[], options: ContextBudgetOptions): M[] {
  const budget = positiveInt(options.maxTokens, DEFAULT_CONTEXT_MAX_TOKENS)
  const toolMax = positiveInt(options.toolResultMaxChars, TOOL_RESULT_MAX_CHARS)
  if (!rows.length) return []
  let first = 0
  while (first < rows.length && rows[first]?.kind === 'system') first++
  const system = rows.slice(0, first)
  const rest = rows.slice(first)
  if (!rest.length) return rows.map((row) => row.message)

  // A tool result is machine output: it is clipped where it arrives so one step
  // can never carry an unbounded listing.
  const clipped = rest.map((row) => row.result && row.result.text.length > toolMax
    ? shortenRow(row, clipToolResult(row.result.text, toolMax))
    : row)
  // Instructions that travel mid-transcript (pi's tool-declaration deltas) are
  // declarations, not conversation: they are never dropped with an old turn.
  const pinned = clipped.filter((row) => row.kind === 'system')
  const turns = groupTurns(clipped.filter((row) => row.kind !== 'system'))
  // The turn that carries the newest user message is the step being answered: it
  // is always sent, even when it alone is over the budget. With no user row in the
  // transcript there is no such turn, and the newest one is kept instead.
  let required = turns.length - 1
  for (let index = turns.length - 1; index >= 0; index--) {
    if (turns[index][0].kind === 'user') {
      required = index
      break
    }
  }
  const pinnedTokens = tokensOf(pinned)
  let start = required
  let used = tokensOf(system) + pinnedTokens + tokensOf(turns.slice(required).flat())
  for (let index = required - 1; index >= 0; index--) {
    // A turn is kept or dropped for what it costs whole. Costing only the answer
    // let a small reply buy back the oversized question it answered, and the
    // request left the budget with one unconditional row.
    const cost = tokensOf(turns[index])
    // Context is a suffix: a gap in the middle would read as a contradiction.
    if (used + cost > budget) break
    used += cost
    start = index
  }
  const kept = turns.slice(start).flat()
  return [
    ...system,
    ...pinned,
    ...boundToolResults(system, pinned, kept, budget),
  ].map((row) => row.message)
}

/**
 * Split a transcript into whole turns: a `user` message opens one, and the
 * answer plus its tool cycle belong to it. A turn is the unit that is kept or
 * dropped, so a call, its results and the question they answer always travel
 * together. A transcript with no question at all — a claim that carries only
 * answers — has no user turn to open one, so each answer opens its own instead;
 * otherwise the whole transcript would be one unit and nothing could drop.
 */
function groupTurns<M>(rows: BudgetRow<M>[]): BudgetRow<M>[][] {
  const asked = rows.some((row) => row.kind === 'user')
  const turns: BudgetRow<M>[][] = []
  let turn: BudgetRow<M>[] = []
  for (const row of rows) {
    const opens = asked ? row.kind === 'user' : row.kind !== 'tool'
    if (opens && turn.length) {
      turns.push(turn)
      turn = []
    }
    turn.push(row)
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
function boundToolResults<M>(
  system: BudgetRow<M>[],
  pinned: BudgetRow<M>[],
  keep: BudgetRow<M>[],
  budget: number,
): BudgetRow<M>[] {
  const results = keep.filter((row) => row.kind === 'tool' && row.result && row.result.text.length > 0)
  if (!results.length) return keep
  const fixed = charactersOf(system) + charactersOf(pinned) + keep.reduce(
    (total, row) => total + (row.kind === 'tool' ? 0 : row.chars),
    0,
  )
  // Every cut states how much it left out, and that marker costs characters too.
  const overhead = results.length * (TRUNCATION_MARKER.length + ' characters omitted]'.length + 10)
  const room = budget * CHARS_PER_TOKEN - fixed - overhead
  const total = results.reduce((sum, row) => sum + row.result!.text.length, 0)
  if (room <= 0 || total <= room) return keep
  const shares = evenShares(results.map((row) => row.result!.text.length), room)
  let index = 0
  return keep.map((row) => {
    if (row.kind !== 'tool' || !row.result || row.result.text.length === 0) return row
    const share = shares[index++]
    return row.result.text.length <= share ? row : shortenRow(row, clipToolResult(row.result.text, share))
  })
}

/** The row with its tool-result text replaced — `result.text` follows, so a later cut sees the short text. */
function shortenRow<M>(row: BudgetRow<M>, text: string): BudgetRow<M> {
  return { ...row, ...row.result!.shorten(text), result: { ...row.result!, text } }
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

function charactersOf<M>(rows: BudgetRow<M>[]): number {
  let chars = 0
  for (const row of rows) chars += row.chars
  return chars
}

function tokensOf<M>(rows: BudgetRow<M>[]): number {
  return Math.ceil(charactersOf(rows) / CHARS_PER_TOKEN)
}

function positiveInt(raw: unknown, fallback: number): number {
  const parsed = Math.floor(Number(raw))
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return parsed
}

// ---------------------------------------------------------------------------
// The two message shapes the engines speak
// ---------------------------------------------------------------------------

/** The builtin engine's OpenAI-shaped row. */
function chatRow(message: ChatMessage): BudgetRow<ChatMessage> {
  const kind: RowKind = message.role === 'system' ? 'system'
    : message.role === 'user' ? 'user'
      : message.role === 'assistant' ? 'assistant' : 'tool'
  let chars = String(message.content || '').length
  for (const call of message.tool_calls || []) {
    chars += String(call.function?.name || '').length + String(call.function?.arguments || '').length
  }
  return {
    message,
    kind,
    chars,
    ...(kind === 'tool'
      ? {
          result: {
            text: String(message.content || ''),
            shorten: (text: string) => ({ message: { ...message, content: text }, chars: text.length }),
          },
        }
      : {}),
  }
}

/** A pi transcript row: the system prompt, a turn, or a tool result. */
function piRow(message: Message): BudgetRow<Message> {
  const kind: RowKind = message.role === 'system' ? 'system'
    : message.role === 'user' ? 'user'
      : message.role === 'assistant' ? 'assistant' : 'tool'
  let chars = 0
  if (message.role === 'assistant') {
    for (const block of message.content) {
      if (block.type === 'toolCall') {
        chars += String(block.name || '').length + JSON.stringify(block.arguments ?? {}).length
      } else if (block.type === 'text') {
        chars += String(block.text || '').length
      }
    }
  } else {
    chars = contentText(message.content).length
  }
  return {
    message,
    kind,
    chars,
    ...(kind === 'tool'
      ? {
          result: {
            text: contentText(message.content),
            shorten: (text: string) => ({
              message: { ...message, content: [{ type: 'text' as const, text }] },
              chars: text.length,
            }),
          },
        }
      : {}),
  }
}

/**
 * The transcript that may be sent to the provider: unchanged when it fits, and
 * otherwise clipped/trimmed by the rules at the top of this file. Only the
 * request is bounded — the caller's own transcript (and its tool pairing) is
 * untouched, so the loop can keep working on the full result.
 */
export function boundProviderMessages(messages: ChatMessage[], options: ContextBudgetOptions = {}): ChatMessage[] {
  return boundRows(messages.map(chatRow), options)
}

/**
 * The same bounding over a pi transcript, from the loop's `transformContext`
 * hook. One set of rules, one call site per request, so a deployment on either
 * engine sends the same-shaped request for the same conversation.
 */
export function boundTranscriptMessages(messages: Message[], options: ContextBudgetOptions = {}): Message[] {
  return boundRows(messages.map(piRow), options)
}
