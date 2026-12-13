/**
 * Thread naming: the first turn of a chat thread also names it.
 *
 * The dashboard already derives a title from the first user message, and the
 * Worker replaces it with a short one the agent's own model writes. The backend
 * is the authority: it only accepts a name for the run that wrote the automatic
 * title, so a manual rename always wins and a replayed call is a no-op.
 */

import { INTERACTIVE_LANE, normalizeLane } from './turn.ts'

/**
 * Instruction sent with the first message; the model answers with the title.
 *
 * The title names the goal, not the message: the same thread reopens later, and a
 * label that echoes the first sentence says where the chat started instead of what
 * it is for.
 */
export const TITLE_INSTRUCTION = [
  'You name chat threads after their goal.',
  'Read the message below and reply with only a title for the goal behind it: what the owner wants to be true once this thread is done.',
  'Say it as an outcome, not as their words: start with a verb, name the thing it acts on, at most 6 words, in the same language as the message.',
  'No quotes, no trailing punctuation, no explanation, no markdown.',
].join(' ')

/** How much of the first message the naming call reads. */
export const TITLE_INPUT_MAX_CHARS = 600
/** Titles are a row label, never a sentence. */
export const TITLE_MAX_WORDS = 8
export const TITLE_MAX_CHARS = 60

/**
 * Only a new interactive thread is named. `history` is the backend's record of
 * earlier turns: anything but an explicitly empty list means this thread already
 * has a title to keep (or an older backend that cannot tell us, so it keeps the
 * raw one).
 */
export function shouldNameConversation(claim: { history?: unknown[] | null, lane?: string | null }): boolean {
  if (normalizeLane(claim.lane) !== INTERACTIVE_LANE) return false
  return Array.isArray(claim.history) && claim.history.length === 0
}

/** The message the naming call reads: bounded so one long paste stays cheap. */
export function titleInput(content: string): string {
  return String(content || '').replace(/\s+/g, ' ').trim().slice(0, TITLE_INPUT_MAX_CHARS)
}

/**
 * Model output -> a value the 200-char title column and the rail can hold.
 * Empty when the model answered with nothing usable: the caller then keeps the
 * automatic title instead of writing a placeholder.
 */
export function cleanConversationTitle(raw: string): string {
  const firstLine = String(raw || '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0) || ''
  const unquoted = firstLine
    .replace(/^(?:title|judul|goal|tujuan|objective)\s*[:=-]\s*/i, '')
    .replace(/^[#>*\-\s]+/, '')
    .replace(/^["'`*_]+|["'`*_]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!unquoted) return ''
  const suffix = /[\s,;:.!?\-–—]+$/
  const words = unquoted.split(' ').slice(0, TITLE_MAX_WORDS).join(' ').replace(suffix, '')
  if (!words) return ''
  if (words.length <= TITLE_MAX_CHARS) return words
  // Cut at a word boundary so the label does not end mid-word.
  const clipped = words.slice(0, TITLE_MAX_CHARS)
  const lastSpace = clipped.lastIndexOf(' ')
  return (lastSpace > 0 ? clipped.slice(0, lastSpace) : clipped).replace(suffix, '').trim()
}
