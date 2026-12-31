/**
 * Structured findings after a check, inspection or analysis: a local tool with
 * no network, storage or MCP call. The chat UI reads the call from the existing
 * `tool.call` event, and the self-hosted runtime keeps the last report per
 * conversation in its own `local_findings` table.
 *
 * The name, limits, schema and validation live here: the tool and the local
 * dashboard apply the same parser.
 */
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'

export const REPORT_FINDINGS_TOOL = 'report_findings'

export const FINDING_STATES = ['open', 'no_data', 'resolved', 'info'] as const
export type FindingState = (typeof FINDING_STATES)[number]

export const FINDINGS_LIMITS = Object.freeze({
  headline: 160,
  scope: 240,
  findings: 10,
  subject: 80,
  context: 80,
  label: 40,
  detail: 600,
  question: 160,
  replies: 3,
  reply: 60,
})

export interface ReportFinding {
  subject: string
  context?: string
  state: FindingState
  label?: string
  detail: string
  question?: string
  replies?: string[]
}

export interface ReportFindings {
  headline: string
  scope?: string
  findings: ReportFinding[]
}

const TOP_FIELDS = ['headline', 'scope', 'findings'] as const
const FINDING_FIELDS = ['subject', 'context', 'state', 'label', 'detail', 'question', 'replies'] as const

/** The tool schema: every limit comes from `FINDINGS_LIMITS`, both levels closed. */
export const REPORT_FINDINGS_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    headline: {
      type: 'string',
      minLength: 1,
      maxLength: FINDINGS_LIMITS.headline,
      description: 'Short summary of what was checked, in the owner\'s language.',
    },
    scope: {
      type: 'string',
      maxLength: FINDINGS_LIMITS.scope,
      description: 'What was checked and over which period.',
    },
    findings: {
      type: 'array',
      minItems: 0,
      maxItems: FINDINGS_LIMITS.findings,
      description: 'The full current list for this thread; it replaces the previous one. Empty when all is clear.',
      items: {
        type: 'object',
        properties: {
          subject: {
            type: 'string',
            minLength: 1,
            maxLength: FINDINGS_LIMITS.subject,
            description: 'The device or thing the finding is about.',
          },
          context: {
            type: 'string',
            maxLength: FINDINGS_LIMITS.context,
            description: 'Where it belongs, e.g. the workspace or room.',
          },
          state: {
            type: 'string',
            enum: [...FINDING_STATES],
            description: 'open means it still needs attention.',
          },
          label: {
            type: 'string',
            maxLength: FINDINGS_LIMITS.label,
            description: 'Short status text, e.g. "Offline 7 days".',
          },
          detail: {
            type: 'string',
            minLength: 1,
            maxLength: FINDINGS_LIMITS.detail,
            description: 'The evidence and what it means.',
          },
          question: {
            type: 'string',
            maxLength: FINDINGS_LIMITS.question,
            description: 'Only when the owner\'s answer changes what happens next.',
          },
          replies: {
            type: 'array',
            minItems: 1,
            maxItems: FINDINGS_LIMITS.replies,
            items: { type: 'string', minLength: 1, maxLength: FINDINGS_LIMITS.reply },
            description: 'Up to 3 distinct short quick replies; only allowed together with question.',
          },
        },
        required: ['subject', 'state', 'detail'],
        additionalProperties: false,
      },
    },
  },
  required: ['headline', 'findings'],
  additionalProperties: false,
})

function fail(message: string): never {
  throw new Error(`${REPORT_FINDINGS_TOOL}: ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rejectUnknown(input: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      fail(`${where} does not accept "${key}"; allowed fields are: ${allowed.join(', ')}.`)
    }
  }
}

function charCount(value: string): number {
  return [...value].length
}

function requiredText(value: unknown, field: string, max: number, where = ''): string {
  if (typeof value !== 'string') fail(`${where}"${field}" must be a non-empty string of at most ${max} characters.`)
  const trimmed = value.trim()
  if (!trimmed) fail(`${where}"${field}" must not be empty.`)
  if (charCount(trimmed) > max) fail(`${where}"${field}" must be at most ${max} characters.`)
  return trimmed
}

function optionalText(value: unknown, field: string, max: number, where = ''): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') fail(`${where}"${field}" must be a string of at most ${max} characters.`)
  const trimmed = value.trim()
  if (charCount(trimmed) > max) fail(`${where}"${field}" must be at most ${max} characters.`)
  return trimmed || undefined
}

function normalizePart(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Stable identity of one finding: normalized subject + separator + context. */
export function findingKey(subject: string, context = ''): string {
  return `${normalizePart(subject)}\u001f${normalizePart(context)}`
}

function parseReplies(value: unknown, question: string | undefined, where: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!question) fail(`${where}"replies" is only allowed together with "question".`)
  if (!Array.isArray(value)) fail(`${where}"replies" must be an array of 1 to ${FINDINGS_LIMITS.replies} distinct strings.`)
  if (value.length < 1 || value.length > FINDINGS_LIMITS.replies) {
    fail(`${where}"replies" must hold 1 to ${FINDINGS_LIMITS.replies} items.`)
  }
  const seen = new Set<string>()
  return value.map((item, index) => {
    if (typeof item !== 'string') {
      fail(`${where}"replies[${index}]" must be a non-empty string of at most ${FINDINGS_LIMITS.reply} characters.`)
    }
    const trimmed = item.trim()
    if (!trimmed) fail(`${where}"replies[${index}]" must not be empty.`)
    if (charCount(trimmed) > FINDINGS_LIMITS.reply) {
      fail(`${where}"replies[${index}]" must be at most ${FINDINGS_LIMITS.reply} characters.`)
    }
    if (seen.has(trimmed)) fail(`${where}"replies" must be distinct; "${trimmed}" appears more than once.`)
    seen.add(trimmed)
    return trimmed
  })
}

/** The validated report, or an error the model can act on naming field and limit. */
export function parseFindings(params: unknown): ReportFindings {
  if (!isRecord(params)) fail('needs an object with "headline" and "findings".')
  const input = params as Record<string, unknown>
  rejectUnknown(input, TOP_FIELDS, 'the arguments object')
  const headline = requiredText(input.headline, 'headline', FINDINGS_LIMITS.headline)
  const scope = optionalText(input.scope, 'scope', FINDINGS_LIMITS.scope)
  if (!Array.isArray(input.findings)) {
    fail(`"findings" must be an array of 0 to ${FINDINGS_LIMITS.findings} items.`)
  }
  if (input.findings.length > FINDINGS_LIMITS.findings) {
    fail(`"findings" must hold at most ${FINDINGS_LIMITS.findings} items.`)
  }
  const seen = new Set<string>()
  const findings = input.findings.map((item, index): ReportFinding => {
    const where = `findings[${index}]: `
    if (!isRecord(item)) fail(`${where}must be an object.`)
    const finding = item as Record<string, unknown>
    rejectUnknown(finding, FINDING_FIELDS, where.slice(0, -2))
    const subject = requiredText(finding.subject, 'subject', FINDINGS_LIMITS.subject, where)
    const context = optionalText(finding.context, 'context', FINDINGS_LIMITS.context, where)
    const state = typeof finding.state === 'string' && (FINDING_STATES as readonly string[]).includes(finding.state)
      ? finding.state as FindingState
      : undefined
    if (!state) fail(`${where}"state" must be one of: ${FINDING_STATES.join(', ')}.`)
    const label = optionalText(finding.label, 'label', FINDINGS_LIMITS.label, where)
    const detail = requiredText(finding.detail, 'detail', FINDINGS_LIMITS.detail, where)
    const question = optionalText(finding.question, 'question', FINDINGS_LIMITS.question, where)
    const replies = parseReplies(finding.replies, question, where)
    const key = findingKey(subject, context ?? '')
    if (seen.has(key)) {
      fail(`${where}duplicate finding for subject "${subject}"${context ? ` and context "${context}"` : ''}; each subject and context pair must be unique.`)
    }
    seen.add(key)
    return {
      subject,
      ...(context !== undefined ? { context } : {}),
      state,
      ...(label !== undefined ? { label } : {}),
      detail,
      ...(question !== undefined ? { question } : {}),
      ...(replies !== undefined ? { replies } : {}),
    }
  })
  return { headline, ...(scope !== undefined ? { scope } : {}), findings }
}

export function createReportFindingsTool(): AgentTool {
  return {
    name: REPORT_FINDINGS_TOOL,
    label: REPORT_FINDINGS_TOOL,
    description:
      'Use after a check, inspection or analysis that has findings about devices or the workspace, not for ordinary conversation. ' +
      'Call it at most once, after the evidence is gathered. The list is the full current list for this thread and replaces the previous one, so leave out what no longer applies, and use an empty list when all is clear. ' +
      'State "open" means it still needs attention. Write in the owner\'s language and never invent a finding. ' +
      'Ask a question only when the owner\'s answer changes what happens next. ' +
      'Still write a normal complete reply afterwards, because some channels show only text.',
    parameters: REPORT_FINDINGS_PARAMETERS,
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const report = parseFindings(params)
      const open = report.findings.filter((finding) => finding.state === 'open').length
      return {
        content: [{ type: 'text', text: `Findings recorded: ${report.findings.length} (${open} open).` }],
        details: { report },
      }
    },
  }
}
