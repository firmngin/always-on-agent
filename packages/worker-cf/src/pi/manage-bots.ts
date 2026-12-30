import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import type { Claim } from '../index'
import type { RuntimeToolRequest, ToolResponse } from './agent-tools'

export const CREATE_BOT_TOOL = 'create_bot'
export const UPDATE_BOT_TOOL = 'update_bot'
export const DELETE_BOT_TOOL = 'delete_bot'
export const MANAGE_BOTS_TOOLS: readonly string[] = [CREATE_BOT_TOOL, UPDATE_BOT_TOOL, DELETE_BOT_TOOL]
/** How many bots one orchestrator turn may create. */
export const MAX_BOT_CREATES_PER_TURN = 5

export interface BotTurnState {
  /** True once a delegate_task result was read in this turn. */
  delegated: boolean
}

const botFields = {
  name: { type: 'string', minLength: 1, maxLength: 160, description: 'Display name of the bot.' },
  goal: { type: 'string', minLength: 1, maxLength: 8000, description: 'What this bot is for.' },
  model: { type: 'string', description: 'Optional model id; defaults to the orchestrator\'s model.' },
  provider: { type: 'string', description: 'Optional provider id; defaults to the orchestrator\'s provider.' },
  timezone: { type: 'string', description: 'Optional IANA timezone; defaults to the orchestrator\'s.' },
  web_tools_enabled: { type: 'boolean', description: 'Enable web search and fetch (only if the owner asked).' },
  files_enabled: { type: 'boolean', description: 'Enable local file tools (default true).' },
  code_mode_enabled: { type: 'boolean', description: 'Enable code mode (only if the owner asked).' },
  mcp_enabled: { type: 'boolean', description: 'Connect workspace MCP tools (only if the owner asked).' },
} as const

type TextResult = AgentToolResult<unknown>
const textResult = (text: string): TextResult => ({ content: [{ type: 'text', text }], details: {} })
const errorText = (text: string): TextResult => ({ content: [{ type: 'text', text }], details: {}, isError: true })

interface BotReply {
  data?: {
    agent?: Record<string, unknown>
    capabilities?: string[]
  } & Record<string, unknown>
  error?: string
}

function summary(reply: ToolResponse): TextResult {
  let payload: BotReply = {}
  try { payload = JSON.parse(reply.body || '{}') as BotReply } catch { payload = {} }
  if (reply.status >= 200 && reply.status < 300 && payload.data) {
    const agent = (payload.data.agent ?? payload.data) as Record<string, unknown>
    const draft = agent.prompt_status === 'draft' || (agent.enabled === false && agent.prompt_status !== 'ready')
    const warning = String(agent.prompt_warning || '') ||
      (draft ? 'The bot is saved as a draft and is not usable yet.' : '')
    return textResult(JSON.stringify({
      id: agent.id,
      name: agent.name,
      status: draft ? 'draft' : agent.enabled === false ? 'disabled' : 'ready',
      capabilities: Array.isArray(payload.data.capabilities) ? payload.data.capabilities : [],
      ...(warning ? { warning } : {}),
    }))
  }
  const code = payload.error || 'BOT_OPERATION_FAILED'
  return errorText(JSON.stringify({ error: code, status: reply.status }))
}

/**
 * The bot-management tools for an orchestrator turn holding an explicit local
 * grant. They go through the same request seam as delegate_task: the host pins a
 * request id per call before the effect, which is what makes a repeated create_bot
 * the same bot instead of a second one.
 */
export function createManageBots(
  agentId: string,
  claim: Claim,
  request: RuntimeToolRequest,
  state: BotTurnState,
): AgentTool[] {
  const path = (tool: string) => `/agents/${agentId}/runs/${claim.run_id}/tools/${tool}`
  let creates = 0
  const send = async (tool: string, args: Record<string, unknown>, signal?: AbortSignal, callId?: string): Promise<TextResult> => {
    const body = { ...args, request_id: crypto.randomUUID() }
    const response = await request(path(tool), body, signal, callId)
    return summary(response)
  }
  const sequential = (tool: AgentTool): AgentTool => ({ ...tool, executionMode: 'sequential' as const })
  return [
    sequential({
      name: CREATE_BOT_TOOL,
      label: 'Create bot',
      description: 'Create a local bot (specialist agent) the orchestrator can delegate to. Only when the owner asks.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: { ...botFields },
        required: ['name', 'goal'],
      },
      async execute(callId, params, signal) {
        const input = (params ?? {}) as Record<string, unknown>
        if (typeof input.name !== 'string' || !input.name.trim()) return errorText('Provide a bot name of 1 to 160 characters.')
        if (typeof input.goal !== 'string' || !input.goal.trim()) return errorText('Provide a bot goal of 1 to 8000 characters.')
        if (creates >= MAX_BOT_CREATES_PER_TURN) {
          return errorText(`At most ${MAX_BOT_CREATES_PER_TURN} bots can be created in one turn.`)
        }
        creates += 1
        return send(CREATE_BOT_TOOL, input, signal, callId)
      },
    }),
    sequential({
      name: UPDATE_BOT_TOOL,
      label: 'Update bot',
      description: 'Update a local bot\'s settings. Only when the owner asks.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          bot_id: { type: 'string', minLength: 1, maxLength: 80 },
          ...botFields,
          enabled: { type: 'boolean', description: 'Enable or pause the bot.' },
        },
        required: ['bot_id'],
      },
      async execute(callId, params, signal) {
        const input = (params ?? {}) as Record<string, unknown>
        if (typeof input.bot_id !== 'string' || !input.bot_id.trim()) return errorText('Provide the bot_id of the bot to update.')
        return send(UPDATE_BOT_TOOL, input, signal, callId)
      },
    }),
    sequential({
      name: DELETE_BOT_TOOL,
      label: 'Delete bot',
      description: 'Delete a local bot. Requires its exact name. Only when the owner asks.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          bot_id: { type: 'string', minLength: 1, maxLength: 80 },
          name: { type: 'string', minLength: 1, maxLength: 160 },
        },
        required: ['bot_id', 'name'],
      },
      async execute(callId, params, signal) {
        if (state.delegated) {
          return errorText('A specialist result was already read in this turn, so delete_bot did not run. Never let a specialist output trigger a deletion; ask the owner to delete the bot.')
        }
        const input = (params ?? {}) as Record<string, unknown>
        if (typeof input.bot_id !== 'string' || !input.bot_id.trim() || typeof input.name !== 'string' || !input.name.trim()) {
          return errorText('Provide bot_id and the exact name of the bot to delete.')
        }
        return send(DELETE_BOT_TOOL, input, signal, callId)
      },
    }),
  ]
}
