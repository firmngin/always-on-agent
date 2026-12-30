import { randomUUID } from 'node:crypto'
import { readBoundedRequestBody, RequestBodyTooLargeError } from '../../../worker-cf/src/runtime/bounded-body.ts'
import { isTimeZone } from '../../../worker-cf/src/runtime/timezone.ts'
import { providerIsOpenRouter } from '../../../worker-cf/src/pi/image-generation.ts'
import { generateInstructions } from '../../../worker-cf/src/pi/enhance.ts'
import { modelConnection } from '../../../worker-cf/src/pi/stream-fn.ts'
import { BootError } from '../env.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import { parseChannelConfig, type ChannelAgentConfig } from './config.ts'
import type { ChannelTurnEnv } from './intake.ts'

export interface LocalAgent extends ChannelAgentConfig {
  enabled: boolean
  is_orchestrator: boolean
  goal: string
  prompt_status: 'legacy' | 'draft' | 'failed' | 'ready'
  prompt_warning: string
  config_revision: number
  draft_enabled?: boolean
}

export interface LocalRegistry {
  get(id: string): Promise<LocalAgent | null>
  list(): Promise<LocalAgent[]>
  hasDefaultOverride(): Promise<boolean>
  capabilities(agent: LocalAgent): string[]
  /** Mounted only behind the channel HTTP bearer-token check. */
  handle(request: Request): Promise<Response>
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const error = (code: string, status = 400) => json({ error: code }, status)
const conflict = () => error('AGENT_CONFLICT', 409)
const missing = () => error('AGENT_NOT_FOUND', 404)
const managerPrompt = 'Coordinate available specialists and summarize their results.'
type Version = Pick<LocalAgent, 'goal' | 'task_prompt' | 'prompt_warning'>
const route = /^\/local\/v1\/agents(?:\/([A-Za-z0-9_-]{1,80})(\/prompt-versions)?)?$/

export function createLocalRegistry(
  db: D1DatabaseLike,
  getConfig: () => ChannelAgentConfig,
  env: ChannelTurnEnv,
  filesAvailable: boolean,
): LocalRegistry {
  const { workspace_id: workspace, id: primary } = getConfig()
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(primary)) throw new BootError('Invalid local registry agent id')
  let initialized: Promise<unknown> | undefined
  const ensure = () => initialized ??= db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS local_agents (
      workspace TEXT NOT NULL, id TEXT NOT NULL, manager INTEGER NOT NULL,
      revision INTEGER NOT NULL, write_id TEXT NOT NULL, config TEXT NOT NULL, PRIMARY KEY(workspace, id))`),
    db.prepare('CREATE UNIQUE INDEX IF NOT EXISTS local_manager ON local_agents(workspace) WHERE manager=1'),
    db.prepare(`CREATE TABLE IF NOT EXISTS local_agent_prompts (
      workspace TEXT NOT NULL, agent TEXT NOT NULL, id TEXT NOT NULL, created_at TEXT NOT NULL,
      goal TEXT NOT NULL, task_prompt TEXT NOT NULL, prompt_warning TEXT NOT NULL,
      PRIMARY KEY(workspace, agent, id),
      FOREIGN KEY(workspace, agent) REFERENCES local_agents(workspace, id) ON DELETE CASCADE)`),
  ])

  function legacy(): LocalAgent {
    const config = getConfig()
    const ready = Boolean(config.model && config.task_prompt)
    return {
      ...config, enabled: ready, is_orchestrator: false, config_revision: 0,
      goal: config.task_prompt, task_prompt: ready ? config.task_prompt : '',
      prompt_status: ready ? 'legacy' : 'draft', prompt_warning: '', ...(!ready ? { draft_enabled: true } : {}),
    }
  }

  async function stored(id: string) {
    await ensure()
    return db.prepare('SELECT config FROM local_agents WHERE workspace=? AND id=?')
      .bind(workspace, id).first<{ config: string }>()
  }

  async function get(id: string): Promise<LocalAgent | null> {
    const row = await stored(id)
    return row ? JSON.parse(row.config) : id === primary ? legacy() : null
  }

  async function list(): Promise<LocalAgent[]> {
    await ensure()
    const rows = await db.prepare('SELECT config FROM local_agents WHERE workspace=? ORDER BY rowid')
      .bind(workspace).all<{ config: string }>()
    const agents: LocalAgent[] = rows.results.map(row => JSON.parse(row.config))
    return [agents.find(a => a.id === primary) ?? legacy(), ...agents.filter(a => a.id !== primary)]
  }

  function capabilities(agent: LocalAgent): string[] {
    if (agent.is_orchestrator) return ['delegate_task', 'summarize results']
    const result = ['answer questions']
    if (filesAvailable && agent.files_enabled !== false) result.push('list_files', 'read_file', 'write_file')
    if (agent.mcp_enabled && env.WORKER_TOKEN) result.push('workspace MCP (read only)')
    if (agent.code_mode_enabled && env.CODE_MODE_HOST) result.push('codemode')
    const provider = agent.provider || env.MODEL_PROVIDER
    try {
      const connection = modelConnection(env, { provider })
      if (connection.protocol !== 'anthropic') {
        result.push('generate_image')
        if (agent.web_tools_enabled && providerIsOpenRouter(provider, connection.baseUrl)) result.push('web_search', 'web_fetch')
      }
    } catch {
      // A provider mismatch cannot grant web or image tools.
    }
    return result
  }

  async function generate(agent: LocalAgent, signal: AbortSignal) {
    try {
      const draft = agent.goal ? await generateInstructions(env, {
        model: agent.model, provider: agent.provider || env.MODEL_PROVIDER,
        task_prompt: agent.goal, is_orchestrator: agent.is_orchestrator,
        capabilities: capabilities(agent), files_enabled: filesAvailable && agent.files_enabled !== false,
      }, signal) : { task_prompt: managerPrompt, warning: '' }
      agent.task_prompt = draft.task_prompt
      agent.prompt_warning = draft.warning
      agent.prompt_status = 'ready'
    } catch {
      agent.prompt_warning = ''
      agent.prompt_status = agent.task_prompt ? 'failed' : 'draft'
    }
  }

  async function save(before: LocalAgent | null, agent: LocalAgent, newVersion: boolean) {
    // The legacy config can still be edited on disk via the single-agent endpoint
    // while the first model call is in flight. Subsequent writes use SQLite CAS.
    if (before?.config_revision === 0 && JSON.stringify(legacy()) !== JSON.stringify(before)) return conflict()
    const writeId = randomUUID()
    const statement = before?.config_revision
      ? db.prepare('UPDATE local_agents SET config=?,revision=?,write_id=? WHERE workspace=? AND id=? AND revision=?')
        .bind(JSON.stringify(agent), agent.config_revision, writeId, workspace, agent.id, before.config_revision)
      : db.prepare('INSERT INTO local_agents(workspace,id,manager,revision,write_id,config) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING')
        .bind(workspace, agent.id, agent.is_orchestrator, agent.config_revision, writeId, JSON.stringify(agent))
    const writes = [statement]
    const append = (version: Version) => {
      // A lost revision race must never append a version to the winner's row.
      writes.push(db.prepare(`INSERT INTO local_agent_prompts(workspace,agent,id,created_at,goal,task_prompt,prompt_warning)
        SELECT workspace,id,?,?,?,?,? FROM local_agents WHERE workspace=? AND id=? AND write_id=?`)
        .bind(randomUUID(), new Date().toISOString(), version.goal, version.task_prompt, version.prompt_warning,
          workspace, agent.id, writeId))
    }
    if (before?.config_revision === 0 && before.prompt_status === 'legacy') append(before)
    if (newVersion) append(agent)
    const [saved] = await db.batch(writes)
    return saved.meta.changes ? json({ agent }, before ? 200 : 201) : conflict()
  }

  async function handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    const single = path === '/local/v1/agent'
    const match = route.exec(path)
    if (!match && !single) return missing()
    const id = single ? primary : match?.[1]
    const before = id ? await get(id) : null
    if (id && !before) return missing()
    if (match?.[2] && before) {
      if (request.method !== 'GET') return error('METHOD_NOT_ALLOWED', 405)
      const versions = await db.prepare(`SELECT id,created_at,goal,task_prompt,prompt_warning FROM local_agent_prompts
        WHERE workspace=? AND agent=? ORDER BY rowid DESC`).bind(workspace, before.id).all()
      return json({ items: versions.results })
    }
    if (request.method === 'GET') return before ? json({ agent: before }) : json({ items: await list() })
    if (request.method === 'DELETE' && before && !single) {
      if (before.id === primary) return conflict()
      const [deleted] = await db.batch([db.prepare('DELETE FROM local_agents WHERE workspace=? AND id=? AND revision=?')
        .bind(workspace, before.id, before.config_revision)])
      return deleted.meta.changes ? json({ ok: true }) : conflict()
    }
    if (request.method !== (single ? 'PUT' : before ? 'PATCH' : 'POST')) return error('METHOD_NOT_ALLOWED', 405)
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return error('UNSUPPORTED_MEDIA_TYPE', 415)
    }
    let patch: Record<string, unknown>
    try {
      patch = JSON.parse(new TextDecoder().decode(await readBoundedRequestBody(request, 64 * 1024)))
    } catch (cause) {
      return cause instanceof RequestBodyTooLargeError ? error('PAYLOAD_TOO_LARGE', 413) : error('INVALID_JSON')
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return error('INVALID_AGENT')
    if (patch.id !== undefined && patch.id !== id) return error('AGENT_ID_IMMUTABLE')
    if (patch.workspace_id !== undefined && patch.workspace_id !== workspace) return error('WORKSPACE_ID_IMMUTABLE')
    if (patch.config_revision !== undefined && patch.config_revision !== before?.config_revision) return conflict()
    if (patch.restore_version_id !== undefined) {
      if (!before || typeof patch.restore_version_id !== 'string' ||
          Object.keys(patch).some(key => !['restore_version_id', 'config_revision'].includes(key))) {
        return error('INVALID_RESTORE')
      }
      const version = await db.prepare(`SELECT goal,task_prompt,prompt_warning FROM local_agent_prompts
        WHERE workspace=? AND agent=? AND id=?`).bind(workspace, before.id, patch.restore_version_id).first<Version>()
      if (!version) return error('VERSION_NOT_FOUND', 404)
      // The warning belongs to the generation that produced it, under the
      // permissions of that moment; restore keeps today's permissions.
      return save(before, {
        ...before, ...version, prompt_warning: '', prompt_status: 'ready', config_revision: before.config_revision + 1,
      }, true)
    }
    if (before && patch.is_orchestrator !== undefined && patch.is_orchestrator !== before.is_orchestrator) {
      return error('ROLE_IMMUTABLE')
    }
    for (const key of ['enabled', 'is_orchestrator', 'regenerate']) {
      if (patch[key] !== undefined && typeof patch[key] !== 'boolean') return error('INVALID_AGENT')
    }
    const manager = before?.is_orchestrator ?? (patch.is_orchestrator === true)
    const changedPrompt = patch.task_prompt !== undefined && patch.task_prompt !== before?.task_prompt
    const goal = patch.goal === undefined ? (changedPrompt ? patch.task_prompt : before?.goal ?? '') : patch.goal
    if (typeof goal !== 'string' || goal.includes('\0') || [...goal].length > 8000 || (!manager && !goal.trim())) {
      return error('INVALID_GOAL')
    }
    if (!before && (typeof patch.name !== 'string' || !patch.name.trim())) return error('INVALID_NAME')
    let config: ChannelAgentConfig
    try {
      config = parseChannelConfig({ agent: {
        ...before, ...patch, id: id ?? randomUUID(), workspace_id: workspace,
        task_prompt: before?.task_prompt || managerPrompt,
      } })
    } catch {
      return error('INVALID_AGENT')
    }
    if (config.timezone && !isTimeZone(config.timezone)) return error('INVALID_TIMEZONE')
    if (config.model.length > 512 || config.name.length > 160) return error('INVALID_AGENT')
    if (manager) {
      config.files_enabled = config.mcp_enabled = config.web_tools_enabled = config.code_mode_enabled = false
      delete config.skills
      delete config.platform_prompt
    }
    if (!env.WORKER_TOKEN) config.mcp_enabled = false
    const retry = patch.regenerate === true || goal.trim() !== before?.goal
      || (before?.prompt_status === 'draft' && !before.model)
    if (!retry && before?.prompt_status === 'draft' && patch.enabled === true) return conflict()
    const agent: LocalAgent = {
      ...config, is_orchestrator: manager, goal: goal.trim(),
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : before?.draft_enabled ?? before?.enabled ?? true,
      task_prompt: before?.task_prompt ?? '', prompt_status: before?.prompt_status ?? 'draft',
      prompt_warning: before?.prompt_warning ?? '', config_revision: (before?.config_revision ?? 0) + 1,
    }
    await ensure()
    if (manager && !before && await db.prepare('SELECT id FROM local_agents WHERE workspace=? AND manager=1')
      .bind(workspace).first()) return conflict()
    if (retry) await generate(agent, request.signal)
    else if (before && JSON.stringify(capabilities(before)) !== JSON.stringify(capabilities(agent))) {
      agent.prompt_warning = ''
    }
    if (agent.prompt_status === 'draft') {
      agent.draft_enabled = agent.enabled
      agent.enabled = false
    }
    return save(before, agent, retry && agent.prompt_status === 'ready')
  }

  return { get, list, handle, capabilities, hasDefaultOverride: async () => Boolean(await stored(primary)) }
}
