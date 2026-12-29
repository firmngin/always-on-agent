/**
 * The local channel agent config: `<DATA_DIR>/channel-agents.json`.
 *
 * Direct chat-app turns (Discord first) run against an agent defined here —
 * edited by the owner on disk, with no Firmngin involvement. An absent file
 * means channels are off; a file that exists and is invalid refuses to start
 * with one line naming the file and the field.
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BootError } from '../env.ts'

export const CHANNEL_CONFIG_FILE = 'channel-agents.json'

/** The fixed workspace id a local channel agent belongs to when the file names none. */
export const LOCAL_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001'

export const DEFAULT_CHANNEL_AGENT_ID = 'local'
export const DEFAULT_CHANNEL_HISTORY_LIMIT = 20
export const MIN_CHANNEL_MAX_STEPS = 1
export const MAX_CHANNEL_MAX_STEPS = 64
export const MIN_CHANNEL_HISTORY_LIMIT = 1
export const MAX_CHANNEL_HISTORY_LIMIT = 200

export interface ChannelSkillConfig {
  name: string
  description?: string
  content?: string
  markdown?: string
}

export interface ChannelAgentConfig {
  id: string
  workspace_id: string
  name: string
  model: string
  provider?: string
  task_prompt: string
  platform_prompt?: string
  timezone?: string
  skills?: ChannelSkillConfig[]
  web_tools_enabled?: boolean
  /** Allow sandboxed local file tools (`list_files`, `read_file`, `write_file`) when AGENT_FILES_DIR is active. */
  files_enabled?: boolean
  /** Offer the `codemode` script tool (off unless true). */
  code_mode_enabled?: boolean
  /**
   * Connect the agent's workspace MCP server (device logs, alarms, OTA,
   * location, ...). Off unless true; needs a workspace-mode deployment with a
   * Worker token, because the MCP token is minted by the backend.
   */
  mcp_enabled?: boolean
  /** Unset means the deployment's MAX_STEPS (or 8). */
  max_steps?: number
  history_limit: number
}

function fail(field: string, message: string): never {
  throw new BootError(field ? `${CHANNEL_CONFIG_FILE}: ${field} ${message}` : `${CHANNEL_CONFIG_FILE}: ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') fail(field, 'must be a string')
  const trimmed = value.trim()
  return trimmed || undefined
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(field, 'must be a non-empty string')
  return value.trim()
}

function boundedInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    fail(field, `must be an integer between ${min} and ${max}`)
  }
  return value
}

function parseSkills(value: unknown): ChannelSkillConfig[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) fail('agent.skills', 'must be an array of skill objects')
  return value.map((entry, index) => {
    const field = `agent.skills[${index}]`
    if (!isRecord(entry)) fail(field, 'must be an object with a name')
    const name = requiredString(entry.name, `${field}.name`)
    const skill: ChannelSkillConfig = { name }
    for (const key of ['description', 'content', 'markdown'] as const) {
      if (entry[key] === undefined || entry[key] === null) continue
      if (typeof entry[key] !== 'string') fail(`${field}.${key}`, 'must be a string')
      skill[key] = entry[key] as string
    }
    return skill
  })
}

export function parseChannelConfig(parsed: unknown): ChannelAgentConfig {
  if (!isRecord(parsed)) fail('', 'root must be a JSON object')
  if (!isRecord(parsed.agent)) fail('agent', 'must be a JSON object')

  const agent = parsed.agent
  const id = optionalString(agent.id, 'agent.id') || DEFAULT_CHANNEL_AGENT_ID
  const model = requiredString(agent.model, 'agent.model')
  const taskPrompt = requiredString(agent.task_prompt, 'agent.task_prompt')
  const workspaceId = optionalString(agent.workspace_id, 'agent.workspace_id') || LOCAL_WORKSPACE_ID
  const name = optionalString(agent.name, 'agent.name') || id
  const provider = optionalString(agent.provider, 'agent.provider')
  const platformPrompt = optionalString(agent.platform_prompt, 'agent.platform_prompt')
  const timezone = optionalString(agent.timezone, 'agent.timezone')
  if (agent.web_tools_enabled !== undefined && typeof agent.web_tools_enabled !== 'boolean') {
    fail('agent.web_tools_enabled', 'must be a boolean')
  }
  const webToolsEnabled = agent.web_tools_enabled as boolean | undefined
  if (agent.files_enabled !== undefined && typeof agent.files_enabled !== 'boolean') {
    fail('agent.files_enabled', 'must be a boolean')
  }
  const filesEnabled = agent.files_enabled as boolean | undefined
  if (agent.code_mode_enabled !== undefined && typeof agent.code_mode_enabled !== 'boolean') {
    fail('agent.code_mode_enabled', 'must be a boolean')
  }
  const codeModeEnabled = agent.code_mode_enabled as boolean | undefined
  if (agent.mcp_enabled !== undefined && typeof agent.mcp_enabled !== 'boolean') {
    fail('agent.mcp_enabled', 'must be a boolean')
  }
  const mcpEnabled = agent.mcp_enabled as boolean | undefined
  const maxSteps = agent.max_steps === undefined || agent.max_steps === null
    ? undefined
    : boundedInteger(agent.max_steps, 'agent.max_steps', MIN_CHANNEL_MAX_STEPS, MAX_CHANNEL_MAX_STEPS)
  const historyLimit = agent.history_limit === undefined || agent.history_limit === null
    ? DEFAULT_CHANNEL_HISTORY_LIMIT
    : boundedInteger(agent.history_limit, 'agent.history_limit', MIN_CHANNEL_HISTORY_LIMIT, MAX_CHANNEL_HISTORY_LIMIT)
  const skills = parseSkills(agent.skills)

  return {
    id,
    workspace_id: workspaceId,
    name,
    model,
    ...(provider ? { provider } : {}),
    task_prompt: taskPrompt,
    ...(platformPrompt ? { platform_prompt: platformPrompt } : {}),
    ...(timezone ? { timezone } : {}),
    ...(skills ? { skills } : {}),
    ...(webToolsEnabled !== undefined ? { web_tools_enabled: webToolsEnabled } : {}),
    ...(filesEnabled !== undefined ? { files_enabled: filesEnabled } : {}),
    ...(codeModeEnabled !== undefined ? { code_mode_enabled: codeModeEnabled } : {}),
    ...(mcpEnabled !== undefined ? { mcp_enabled: mcpEnabled } : {}),
    ...(maxSteps !== undefined ? { max_steps: maxSteps } : {}),
    history_limit: historyLimit,
  }
}

/** Atomically writes `<dataDir>/channel-agents.json` with validated agent settings. */
export function saveChannelConfig(dataDir: string, agent: ChannelAgentConfig): ChannelAgentConfig {
  const validated = parseChannelConfig({ agent })
  const target = join(dataDir, CHANNEL_CONFIG_FILE)
  const temporary = join(dataDir, `${CHANNEL_CONFIG_FILE}.${randomUUID()}.tmp`)
  writeFileSync(temporary, JSON.stringify({ agent: validated }, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(temporary, target)
  return validated
}

/**
 * Loads `<dataDir>/channel-agents.json`. An absent file returns null (the
 * channel feature is off); an unreadable or invalid one throws a BootError
 * naming the file and the field.
 */
export function loadChannelConfig(dataDir: string): ChannelAgentConfig | null {
  let raw: string
  try {
    raw = readFileSync(join(dataDir, CHANNEL_CONFIG_FILE), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    fail('', `could not be read: ${error instanceof Error ? error.message : String(error)}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    fail('', `is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  return parseChannelConfig(parsed)
}
