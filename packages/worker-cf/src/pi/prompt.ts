/**
 * System-prompt assembly, shared by both engines (the builtin step loop in
 * src/index.ts and the pi loop in src/pi/engine.ts).
 *
 * Order is deliberate: identity, then the platform rules Firmngin owns, then the
 * owner's clock and language, then the skills index, then the owner's
 * instructions. The owner's task prompt always
 * comes last (recency + ownership); platform rules are standing constraints the
 * owner may specialize but never override.
 *
 * `agent_name` is optional so an older backend keeps working: without it the
 * prompt is exactly what it was before.
 *
 * The clock block is always present: a model with no "now" reasons about dates
 * from its training cutoff, and one with a UTC clock answers a Jakarta owner in
 * the wrong day. It renders the owner's zone and names it (`runtime/timezone.ts`).
 */

import { promptClock } from '../runtime/timezone.ts'

export interface SystemPromptInput {
  agentName?: string
  platformText?: string
  skillsIndex?: string
  taskText?: string
  /** The owner's IANA zone; an unusable or absent value is rendered as UTC, stated. */
  timeZone?: string
  /** The instant the prompt describes. Defaults to now. */
  now?: number
}

/**
 * Standing rule for the text a standing task stores and the message its monitor or
 * schedule run sends: both follow the language the owner predominantly writes in.
 */
const LANGUAGE_RULE = [
  '# Language',
  "Write every monitoring or follow-up task's name and instruction, and every message you send when a monitor or a schedule runs, in the language the owner predominantly uses: English when they mostly write English, Indonesian when they mostly write Indonesian.",
  "When the conversation does not make that clear, use the language of the owner's instruction.",
].join('\n')

export function composeSystemPrompt(input: SystemPromptInput): string {
  const name = String(input.agentName || '').trim()
  const platform = String(input.platformText || '').trim()
  const skills = String(input.skillsIndex || '').trim()
  const task = String(input.taskText || '').trim()

  const sections: string[] = []
  // Quoted so the model treats it as a label, not as an instruction of its own.
  if (name) sections.push(`You are "${name}", an Always-On agent in this workspace.`)
  if (platform) sections.push(platform)
  sections.push(promptClock(input.now ?? Date.now(), input.timeZone))
  sections.push(LANGUAGE_RULE)
  if (skills) sections.push(skills)
  if (task) sections.push(platform ? `# Owner instructions\n\n${task}` : task)
  return sections.join('\n\n')
}
