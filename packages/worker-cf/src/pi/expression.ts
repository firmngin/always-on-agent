/**
 * The agent's mascot expression: a local, cosmetic tool with no network,
 * storage or MCP call. The chat UI already receives every `tool.call` event
 * with its arguments, so the expression travels on the existing wire.
 *
 * The name and the expression list live here, and the schema and validation
 * derive from the list: adding an expression is a one-line change.
 */
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'

export const SET_EXPRESSION_TOOL = 'set_expression'

/** Every expression the chat UI knows how to draw. */
export const EXPRESSIONS = [
  'neutral', 'happy', 'surprised', 'sleepy', 'thinking', 'confused', 'sorry', 'dizzy', 'waiting',
] as const

export type Expression = (typeof EXPRESSIONS)[number]

/** The tool schema, derived from `EXPRESSIONS`: the enum is the list itself. */
export const SET_EXPRESSION_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    expression: {
      type: 'string',
      enum: [...EXPRESSIONS],
      description: 'The expression the mascot shows.',
    },
  },
  required: ['expression'],
  additionalProperties: false,
})

function invalidExpressionText(): string {
  return `${SET_EXPRESSION_TOOL} needs "expression" to be one of: ${EXPRESSIONS.join(', ')}.`
}

/** The validated expression, or an error the model can act on listing the valid values. */
export function parseExpression(params: unknown): Expression {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw new Error(invalidExpressionText())
  }
  const input = params as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (key !== 'expression') {
      throw new Error(`${SET_EXPRESSION_TOOL} accepts only "expression". ${invalidExpressionText()}`)
    }
  }
  const expression = input.expression
  if (typeof expression !== 'string' || !(EXPRESSIONS as readonly string[]).includes(expression)) {
    throw new Error(invalidExpressionText())
  }
  return expression as Expression
}

export function createSetExpressionTool(): AgentTool {
  return {
    name: SET_EXPRESSION_TOOL,
    label: SET_EXPRESSION_TOOL,
    description:
      'Optional and cosmetic: change how your mascot looks to the owner. ' +
      'Use it only when the mood really changes (sorry after a failure, confused when input is ambiguous, waiting when you need an answer, happy when a task completes), at most once or twice a turn. ' +
      'Send it in the same step as other tool calls rather than spending a step only on it; it never replaces saying something in the reply.',
    parameters: SET_EXPRESSION_PARAMETERS,
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const expression = parseExpression(params)
      return { content: [{ type: 'text', text: `Expression set to ${expression}.` }], details: { expression } }
    },
  }
}
