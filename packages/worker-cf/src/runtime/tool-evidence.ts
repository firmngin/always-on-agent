/**
 * What this turn actually read from a tool.
 *
 * A stage 4 `external_tool` monitor compares one value a tool returned
 * (`models.AgentMonitorKindExternalTool`). The backend stores that value as the
 * observation, and it has no way to tell a measured one from a remembered or
 * estimated one — so the check has to happen where the read happened, in the turn.
 *
 * This ledger is that check. Every tool result is recorded as it is returned, and
 * an observation is only accepted when its value is quoted from a successful
 * result of the tool the caller names. Two consequences are on purpose:
 *
 *   - A value the model reasoned to is refused, because no result contains it.
 *   - A gap needs a real attempt. Reporting "timeout" without calling the tool is
 *     refused too, because a failed read is evidence and a predicted one is not.
 *
 * The ledger is per turn and in-memory: it is not a store, and no replayed or
 * redelivered turn inherits evidence it never collected.
 */

/** What a parsed tool result can be, so a leaf is a named value and never an unexplained `unknown`. */
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

export type ToolEvidenceOutcome = 'success' | 'failure'

export interface ToolEvidenceEntry {
  /** The tool name exactly as it was registered in this run. */
  tool: string
  outcome: ToolEvidenceOutcome
  /** The result text (success) or the failure message, whitespace-collapsed. */
  text: string
  /** Whether `text` was JSON, so its values were walked instead of its words. */
  structured: boolean
  /** Number and boolean leaves, exactly as a quoting caller must write them. */
  scalars: string[]
  /** String leaves, the only place a word may be quoted from. */
  texts: string[]
}

/** Results kept per turn: enough for a long tool loop, bounded per isolate. */
export const TOOL_EVIDENCE_ENTRIES = 40
/** Per-entry text kept: an observation is a short value, not a transcript. */
export const TOOL_EVIDENCE_TEXT = 4_000
/** Leaves kept per result, and their shared character budget, bounded per turn. */
const TOOL_EVIDENCE_LEAVES = 64
const TOOL_EVIDENCE_LEAF_TEXT = TOOL_EVIDENCE_TEXT * 2

/** What one result contributed: its scalars, its string leaves, and the budget they share. */
interface Collected {
  scalars: string[]
  texts: string[]
  left: number
}

export class ToolEvidenceLedger {
  private readonly entries: ToolEvidenceEntry[] = []

  record(tool: string, outcome: ToolEvidenceOutcome, text: unknown): void {
    const name = normalizeToolName(tool)
    if (!name) return
    const raw = collapseWhitespace(String(text ?? ''))
    // Values are collected from the whole result, never from the truncated copy:
    // a payload cut at 4 000 characters no longer parses, and its values would
    // then be unreachable even though the read did return them.
    const parsed = parseJson(raw)
    const structured = parsed !== undefined && parsed !== null
    const collected: Collected = { scalars: [], texts: [], left: TOOL_EVIDENCE_LEAF_TEXT }
    if (structured) collectValues(parsed, collected, 0)
    this.entries.push({
      tool: name,
      outcome,
      text: raw.slice(0, TOOL_EVIDENCE_TEXT),
      structured,
      scalars: collected.scalars,
      texts: collected.texts,
    })
    // Oldest out first: a long turn keeps its recent reads, and dropping the
    // oldest entry can only make a later observation stricter.
    if (this.entries.length > TOOL_EVIDENCE_ENTRIES) this.entries.shift()
  }

  /** Whether a successful result of this tool in this turn contains the value. */
  confirms(tool: string, value: string): boolean {
    const name = normalizeToolName(tool)
    const needle = collapseWhitespace(value).trim()
    if (!name || !needle) return false
    return this.entries.some(
      (entry) => entry.outcome === 'success' && entry.tool === name && carriesValue(entry, needle),
    )
  }

  /** Whether this tool was called at all this turn, answered or not. */
  attempted(tool: string): boolean {
    const name = normalizeToolName(tool)
    if (!name) return false
    return this.entries.some((entry) => entry.tool === name)
  }

  /** Every tool name this turn called, for the sentence that explains a refusal. */
  tools(): string[] {
    return [...new Set(this.entries.map((entry) => entry.tool))]
  }
}

function normalizeToolName(tool: string): string {
  return String(tool || '').trim().toLowerCase()
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ')
}

/**
 * Whether a result carries this value *as a value*.
 *
 * A plain substring match over the whole result let an unrelated field vouch for
 * a reading: `"12"` was "confirmed" by the `2026-12-13` inside a `checked_at`
 * timestamp. So a structured result is walked instead of scanned — a number or
 * boolean has to equal the value exactly, a string has to contain it as whole
 * words — and text that is not JSON at all falls back to the same whole-word rule.
 */
function carriesValue(entry: ToolEvidenceEntry, needle: string): boolean {
  if (entry.scalars.includes(needle)) return true
  if (entry.texts.some((leaf) => containsWordRun(leaf, needle))) return true
  return !entry.structured && containsWordRun(entry.text, needle)
}

/**
 * The needle's words, whole and in order, so `12` never matches `12.4`, `123` or
 * a date. Surrounding punctuation is ignored because a quoted value rarely comes
 * with the result's comma or closing quote attached.
 */
function containsWordRun(haystack: string, needle: string): boolean {
  const words = splitWords(haystack)
  const wanted = splitWords(needle)
  if (!wanted.length) return false
  for (let start = 0; start + wanted.length <= words.length; start++) {
    if (wanted.every((word, offset) => words[start + offset] === word)) return true
  }
  return false
}

function splitWords(text: string): string[] {
  return collapseWhitespace(text)
    .split(' ')
    .map((word) => word.replace(/^[^\w%+/-]+|[^\w%+/-]+$/g, ''))
    .filter(Boolean)
}

/**
 * Every value a result carries: strings and numbers/booleans kept apart, because
 * only a number must match exactly (`12` is not `12.4`). A text field holding a
 * JSON document is walked too — MCP puts a tool's whole payload in one string.
 *
 * shortcut: nesting is followed four levels deep and leaves are capped, enough for
 * a wrapped payload; anything past that is dropped, which is stricter, never looser.
 */
function collectValues(node: JsonValue, out: Collected, depth: number): void {
  if (typeof node === 'string') {
    const nested = depth < 4 ? parseJson(node) : undefined
    if (nested !== undefined && nested !== null) collectValues(nested, out, depth + 1)
    else if (out.texts.length < TOOL_EVIDENCE_LEAVES && out.left > 0) {
      out.texts.push(node.slice(0, out.left))
      out.left -= Math.min(node.length, out.left)
    }
    return
  }
  if (typeof node === 'number' || typeof node === 'boolean') {
    if (out.scalars.length < TOOL_EVIDENCE_LEAVES) out.scalars.push(String(node))
    return
  }
  if (Array.isArray(node)) {
    for (const item of node) collectValues(item, out, depth)
    return
  }
  if (node !== null && typeof node === 'object') {
    for (const item of Object.values(node)) collectValues(item, out, depth)
  }
}

/**
 * The parsed document, or undefined when the text is not JSON (`"12"` parses, `degraded` does not).
 *
 * The first character is checked before parsing: a plain word is the common case
 * inside a payload, and letting JSON.parse throw for each one would cost more
 * than the whole walk it feeds.
 */
function parseJson(text: string): JsonValue | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const head = trimmed[0]
  if (head !== '{' && head !== '[' && head !== '"' && head !== '-' && !/[0-9]/.test(head)) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}
