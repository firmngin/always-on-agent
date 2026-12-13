/**
 * Durable memory of a chat thread: the part of a summary that must survive.
 *
 * Once a thread outgrows its claim window, its older turns exist only as a
 * summary the Worker produces again and again. Whatever a pass forgets to repeat
 * is gone for good, and a running task's constraints are exactly what a
 * summarizer drops: they were stated once, several passes ago, and nothing in
 * the newest span mentions them. So the recall floor is not the model's memory,
 * it is this file:
 *
 *  - the summary call answers three labelled sections — FACTS (task facts,
 *    constraints, preferences, corrections, ids), OPEN (work still open and what
 *    the assistant promised next) and HISTORY (the rolling narrative);
 *  - FACTS and OPEN are carried forward by union: an item an earlier pass pinned
 *    stays until the budget forces it out, oldest first. HISTORY is replaced every
 *    pass, and it is the part that shrinks when the block is over budget, because
 *    a rule can never be recovered from a later span;
 *  - nothing is dropped for being absent: an item leaves only when a pass retires
 *    it. The answer may carry a RETIRE section naming the handles the stored
 *    summary was shown with (`F2`, `O1`), and only those handles leave — so a
 *    corrected fact or a finished task is retired by reference, never by a fuzzy
 *    match. Only the answer can retire (a RETIRE line inside the stored summary
 *    resolves to nothing), a handle that names nothing is ignored, and a pass that
 *    retired an item is allowed to restate it;
 *  - everything is bounded by SUMMARY_MAX_CHARS / SUMMARY_ITEM_MAX_CHARS /
 *    SUMMARY_ITEMS_MAX, so a long thread cannot inflate its own summary;
 *  - a model that ignores the format (or a summary stored by an older Worker,
 *    which was one plain line) degrades to that plain line, never to nothing:
 *    pinned items already carried are kept next to it;
 *  - no I/O, no clock, no storage — pure text, so this costs the turn nothing
 *    and is testable without a provider or a database.
 *
 * The stored value keeps the labels, so the next pass's prompt shows the model
 * the exact sections it is asked to repeat. Nothing here knows about D1; the
 * storage and its guards live in ./compaction.
 */

/** The stored summary never grows past this. */
export const SUMMARY_MAX_CHARS = 4_000
/** One pinned item contributes at most this many characters. */
export const SUMMARY_ITEM_MAX_CHARS = 240
/** Pinned items kept per section; the oldest leaves first. */
export const SUMMARY_ITEMS_MAX = 12

export const SUMMARY_FACTS_LABEL = 'FACTS:'
export const SUMMARY_OPEN_LABEL = 'OPEN:'
export const SUMMARY_HISTORY_LABEL = 'HISTORY:'
/**
 * The answer's retirement section: handles of earlier items that are no longer
 * true. It is input only — it is never part of the stored summary, because the
 * stored form is what the next pass is shown, and handles are derived from it.
 */
export const SUMMARY_RETIRE_LABEL = 'RETIRE:'

export type SummarySection = 'facts' | 'open' | 'history' | 'retire'

export interface SummarySections {
  /** Task facts, constraints, preferences and identifiers: carried by union. */
  facts: string[]
  /** Work still open and promises made: carried by union. */
  open: string[]
  /** The rolling narrative: replaced by every pass. */
  history: string
  /** Handles this answer retires (`F1`, `O2`): read from the answer, never stored. */
  retire?: string[]
  /** Whether any section label was found in the text. */
  labelled: boolean
}

/**
 * One plain line, trimmed and clipped at a word — what a summary looked like
 * before the sections existed, and what an off-format answer degrades to.
 */
export function summaryPlainText(raw: string, max = SUMMARY_MAX_CHARS): string {
  const text = String(raw || '')
    .replace(/^\s*(?:summary|ringkasan)\s*[:=-]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  return clipWords(text, max)
}

/** Splits a stored summary into its labelled sections (leniently). */
export function parseSummary(raw: string): SummarySections {
  const facts: string[] = []
  const open: string[] = []
  const retire: string[] = []
  const history: string[] = []
  let section: SummarySection = 'history'
  let labelled = false
  for (const line of String(raw || '').split(/\r?\n/)) {
    const parsed = parseLine(line)
    if (parsed.section) {
      section = parsed.section
      labelled = true
    }
    if (!parsed.text) continue
    if (section === 'retire') {
      // Read the handle before an item strip would eat it: `- F1.` alone is a
      // retirement, and `- F1: pump 7 ...` retires exactly that handle.
      const handle = retirementHandle(stripBullet(parsed.text))
      if (handle) retire.push(handle)
      continue
    }
    const item = summaryItem(parsed.text)
    if (!item) continue
    if (section === 'facts') facts.push(item)
    else if (section === 'open') open.push(item)
    else history.push(item)
  }
  return { facts, open, history: history.join(' ').trim(), retire, labelled }
}

/**
 * Whether an answer says anything about the span it was given. Labels alone, or a
 * RETIRE section on its own, describe nothing: such a pass may not retire a pin
 * and may not be stored as coverage.
 */
export function hasSummaryContent(sections: SummarySections): boolean {
  return sections.facts.length > 0 || sections.open.length > 0 || sections.history.length > 0
}

/**
 * The summary so far as the summarizer must see it: the same items in the same
 * order, each pinned one prefixed with the handle it can retire (`F2`, `O1`). The
 * handle comes from the stored order, so it names the same item in the answer that
 * resolves it — nothing is matched by its text.
 */
export function summaryWithHandles(raw: string): string {
  const text = String(raw || '').trim()
  const sections = parseSummary(text)
  if (!sections.labelled) return text
  const blocks: string[] = []
  if (sections.facts.length) {
    blocks.push([SUMMARY_FACTS_LABEL, ...sections.facts.map((item, index) => `- F${index + 1}. ${item}`)].join('\n'))
  }
  if (sections.open.length) {
    blocks.push([SUMMARY_OPEN_LABEL, ...sections.open.map((item, index) => `- O${index + 1}. ${item}`)].join('\n'))
  }
  if (sections.history) blocks.push([SUMMARY_HISTORY_LABEL, sections.history].join('\n'))
  return blocks.length ? blocks.join('\n') : text
}

/**
 * The next stored summary: the incoming pass, plus every pinned item the
 * earlier passes stated that this one did not repeat and did not retire. The
 * union is what makes a constraint survive a pass that never saw it in its own
 * span; the retirements are what keep a correction from sitting next to the fact
 * it replaced.
 */
export function mergeSummary(previous: string, next: string): string {
  const carried = parseSummary(previous)
  const incoming = parseSummary(next)
  // Nothing has ever been labelled: this is the single-line summary the Worker
  // stored before the sections existed, and it is still just text.
  if (!carried.labelled && !incoming.labelled) return summaryPlainText(next)
  // The narrative is replaced, never unioned — but a legacy plain summary has to
  // be folded into it once, or the first structured pass would drop it whole.
  const history = [
    carried.labelled ? '' : summaryPlainText(previous),
    incoming.labelled ? incoming.history : summaryPlainText(next),
  ].filter(Boolean).join(' ').trim()
  const retired = retiredHandles(carried, incoming)
  return formatSummary({
    facts: unionItems(keptItems(carried.facts, 'F', retired), incoming.facts),
    open: unionItems(keptItems(carried.open, 'O', retired), incoming.open),
    history,
    labelled: true,
  })
}

/** The carried items of one section whose handle no pass retired. */
function keptItems(items: string[], prefix: 'F' | 'O', retired: Set<string>): string[] {
  return items.filter((_item, index) => !retired.has(`${prefix}${index + 1}`))
}

/**
 * The handles this answer retires, resolved against the carried order.
 *
 * Only the answer can retire: a RETIRE line that arrived inside the stored
 * summary is ignored, so a summary cannot delete the pins it is made of. A
 * retirement only counts when the same answer also says something about the span
 * it was given (facts, open items or a narrative), so a truncated, empty or
 * off-format answer can never be the reason a rule disappears. A handle that
 * names no carried item is ignored rather than guessed at.
 */
function retiredHandles(carried: SummarySections, incoming: SummarySections): Set<string> {
  const retired = new Set<string>()
  if (!incoming.labelled || !hasSummaryContent(incoming)) return retired
  for (const handle of incoming.retire || []) {
    const items = handle.startsWith('F') ? carried.facts : carried.open
    const index = Number(handle.slice(1))
    if (index >= 1 && index <= items.length) retired.add(handle)
  }
  return retired
}

/** Renders sections back into the stored form, bounded at a character budget. */
export function formatSummary(sections: SummarySections, maxChars = SUMMARY_MAX_CHARS): string {
  const facts = sections.facts.slice()
  const open = sections.open.slice()
  let history = String(sections.history || '').trim()
  if (!sections.labelled && !facts.length && !open.length) return clipWords(history, maxChars)

  // The narrative shrinks first and a pinned item leaves only when the pinned
  // sections alone are already over budget: a rule can never be recovered from a
  // later span, a narrative detail can be summarized again.
  const pinnedOnly = () => renderSummary(facts, open, '').length
  const historyRoom = () => Math.max(0, maxChars - pinnedOnly() - (pinnedOnly() ? 1 : 0) - SUMMARY_HISTORY_LABEL.length - 1)
  history = clipWords(history, historyRoom())
  let text = renderSummary(facts, open, history)
  while (text.length > maxChars && (facts.length || open.length)) {
    if (facts.length) facts.shift()
    else open.shift()
    history = clipWords(history, historyRoom())
    text = renderSummary(facts, open, history)
  }
  return clipWords(text, maxChars)
}

/** Previous items first, then the new ones, deduplicated and bounded. */
function unionItems(previous: string[], next: string[]): string[] {
  const seen = new Set<string>()
  const items: string[] = []
  for (const item of [...previous, ...next]) {
    const key = itemKey(item)
    if (!key || seen.has(key)) continue
    seen.add(key)
    items.push(item)
  }
  // The newest items are the ones worth the budget.
  return items.slice(-SUMMARY_ITEMS_MAX)
}

function itemKey(item: string): string {
  return String(item || '').toLowerCase().replace(/\s+/g, ' ').replace(/[.;,]+$/, '').trim()
}

function renderSummary(facts: string[], open: string[], history: string): string {
  const blocks: string[] = []
  if (facts.length) blocks.push([SUMMARY_FACTS_LABEL, ...facts.map((item) => `- ${item}`)].join('\n'))
  if (open.length) blocks.push([SUMMARY_OPEN_LABEL, ...open.map((item) => `- ${item}`)].join('\n'))
  if (history) blocks.push([SUMMARY_HISTORY_LABEL, history].join('\n'))
  return blocks.join('\n')
}

/** `**FACTS**: - a` and a bare `OPEN WORK` on its own line both count. */
function parseLine(raw: string): { section: SummarySection | null, text: string } {
  const line = String(raw || '')
    .replace(/^[\s*_`>#]+/, '')
    .replace(/[\s*_`]+$/, '')
  if (!line) return { section: null, text: '' }
  const at = line.search(/[:=]/)
  const section = sectionOf(at > 0 ? line.slice(0, at) : line)
  if (!section) return { section: null, text: line }
  return { section, text: at > 0 ? line.slice(at + 1) : '' }
}

function sectionOf(head: string): SummarySection | null {
  const text = String(head || '').trim().toLowerCase()
  if (!text) return null
  if (/^(?:facts?|constraints?|preferences?|requirements?|rules?)$/.test(text)) return 'facts'
  if (/^(?:open(?:\s+work)?|open\s+items?|open\s+questions?|todos?|to-do|pending|next(?:\s+steps?)?)$/.test(text)) return 'open'
  if (/^(?:history|narrative|recent|context|summary|ringkasan)$/.test(text)) return 'history'
  if (/^(?:retire[sd]?|retirements?|drop(?:ped)?|supersede[sd]?)$/.test(text)) return 'retire'
  return null
}

function summaryItem(text: string): string {
  const item = stripBullet(text)
    // A pass may repeat the handle it was shown (`F2. owner requires ...`): the
    // handle names an item for exactly one pass, it is never part of the item.
    // shortcut: an item whose own first token looks like a handle (`F16 jet`) loses it.
    .replace(/^[FO]\d{1,3}(?:[.):]\s*|\s+)/, '')
    .trim()
  return clipWords(item, SUMMARY_ITEM_MAX_CHARS)
}

/** `- item`, `* item` and `1. item` all carry the item only. */
function stripBullet(text: string): string {
  return String(text || '').replace(/^\s*(?:[-*•·]|\d+[.)])\s*/, '').trim()
}

/** `F2`, `f 2.` and `O12)` all name the item at that position. */
function retirementHandle(text: string): string {
  const match = /^([FO])\s*(\d{1,3})\b/i.exec(String(text || '').trim())
  return match ? `${match[1].toUpperCase()}${Number(match[2])}` : ''
}

/** Clip at a word boundary so a cut never lands in the middle of a token. */
function clipWords(text: string, max: number): string {
  const value = String(text || '')
  if (!value) return ''
  if (value.length <= max) return value
  const clipped = value.slice(0, Math.max(0, max))
  const lastSpace = clipped.lastIndexOf(' ')
  return (lastSpace > 0 ? clipped.slice(0, lastSpace) : clipped).trim()
}
