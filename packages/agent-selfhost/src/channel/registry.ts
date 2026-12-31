import { randomUUID } from 'node:crypto'
import { readBoundedRequestBody, RequestBodyTooLargeError } from '../../../worker-cf/src/runtime/bounded-body.ts'
import { isTimeZone } from '../../../worker-cf/src/runtime/timezone.ts'
import { providerIsOpenRouter } from '../../../worker-cf/src/pi/image-generation.ts'
import { generateInstructions } from '../../../worker-cf/src/pi/enhance.ts'
import { modelConnection } from '../../../worker-cf/src/pi/stream-fn.ts'
import { BootError } from '../env.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import { DEFAULT_CHANNEL_HISTORY_LIMIT, parseChannelConfig, type ChannelAgentConfig } from './config.ts'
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

export interface RegistryReply {
  status: number
  body: Record<string, unknown>
}

export interface LocalRegistry {
  get(id: string): Promise<LocalAgent | null>
  list(): Promise<LocalAgent[]>
  hasDefaultOverride(): Promise<boolean>
  capabilities(agent: LocalAgent): string[]
  /** Mounted only behind the channel HTTP bearer-token check. */
  handle(request: Request): Promise<Response>
  /** Bot management (the orchestrator's tools), through the same validation/CAS path as HTTP. */
  createBot(input: Record<string, unknown>, options?: { id?: string }): Promise<RegistryReply>
  updateBot(id: string, patch: Record<string, unknown>): Promise<RegistryReply>
  deleteBot(id: string, name: string): Promise<RegistryReply>
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const error = (code: string, status = 400) => json({ error: code }, status)
const missing = () => error('AGENT_NOT_FOUND', 404)
const reply = (status: number, body: Record<string, unknown>): RegistryReply => ({ status, body })
const managerPrompt = 'Coordinate available specialists and summarize their results.'
const MAX_BOTS = 50
type Version = Pick<LocalAgent, 'goal' | 'task_prompt' | 'prompt_warning'>
const route = /^\/local\/v1\/agents(?:\/([A-Za-z0-9_-]{1,80})(\/prompt-versions)?)?$/

export function createLocalRegistry(
  db: D1DatabaseLike,
  getConfig: () => ChannelAgentConfig,
  env: ChannelTurnEnv,
  filesAvailable: boolean,
  onDeleted?: (agentId: string) => void | Promise<void>,
): LocalRegistry {
  const { workspace_id: workspace, id: primary } = getConfig()
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(primary)) throw new BootError('Invalid local registry agent id')
  // The built-in orchestrator's id, kept clear of the primary agent's own id.
  const orchestratorId = primary === 'orchestrator' ? 'local-orchestrator' : 'orchestrator'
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

  async function storedRows(): Promise<LocalAgent[]> {
    await ensure()
    const rows = await db.prepare('SELECT config FROM local_agents WHERE workspace=? ORDER BY rowid')
      .bind(workspace).all<{ config: string }>()
    return rows.results.map(row => JSON.parse(row.config) as LocalAgent)
  }

  function hasUsableModel(agent: { model?: string; provider?: string }): boolean {
    if (!String(agent.model || '').trim()) return false
    try {
      modelConnection(env, { provider: agent.provider || env.MODEL_PROVIDER })
      return true
    } catch {
      return false
    }
  }

  type Inherited = Pick<ChannelAgentConfig, 'model' | 'provider' | 'timezone'>
  function inheritFrom(agent: LocalAgent): Inherited {
    return {
      model: agent.model,
      ...(agent.provider ? { provider: agent.provider } : {}),
      ...(agent.timezone ? { timezone: agent.timezone } : {}),
    }
  }

  // The model/provider/timezone the built-in orchestrator uses right now: the
  // primary agent's when it has a usable model, else the first enabled bot's.
  function inherited(rows: LocalAgent[]): Inherited | null {
    const primaryAgent = rows.find(a => a.id === primary) ?? legacy()
    if (hasUsableModel(primaryAgent)) return inheritFrom(primaryAgent)
    const bot = rows.find(a => a.id !== primary && !a.is_orchestrator && a.enabled &&
      a.workspace_id === workspace && hasUsableModel(a))
    return bot ? inheritFrom(bot) : null
  }

  function orchestratorAgent(storedAgent: LocalAgent | null, inherit: Inherited | null): LocalAgent {
    if (!storedAgent) {
      const model = inherit?.model ?? ''
      const usable = hasUsableModel(inherit ?? {})
      return {
        id: orchestratorId, workspace_id: workspace, name: 'Orchestrator',
        model,
        ...(inherit?.provider ? { provider: inherit.provider } : {}),
        ...(inherit?.timezone ? { timezone: inherit.timezone } : {}),
        task_prompt: managerPrompt, goal: '', history_limit: DEFAULT_CHANNEL_HISTORY_LIMIT,
        files_enabled: false, web_tools_enabled: false, code_mode_enabled: false, mcp_enabled: false,
        is_orchestrator: true, enabled: usable, prompt_status: usable ? 'ready' : 'draft',
        prompt_warning: '', config_revision: 0,
      }
    }
    const ownModel = String(storedAgent.model || '').trim()
    const model = ownModel || inherit?.model || ''
    const provider = storedAgent.provider ?? (ownModel ? undefined : inherit?.provider)
    const timezone = storedAgent.timezone ?? (ownModel ? undefined : inherit?.timezone)
    // A stored manager row is always on: its id and model are kept so its threads
    // survive, a missing prompt uses the built-in one, and disabled/draft is ignored.
    const active = Boolean(String(model).trim()) && (ownModel ? true : Boolean(inherit))
    return {
      ...storedAgent,
      name: storedAgent.name || 'Orchestrator',
      model,
      ...(provider ? { provider } : {}),
      ...(timezone ? { timezone } : {}),
      task_prompt: storedAgent.task_prompt || managerPrompt,
      prompt_status: storedAgent.task_prompt && storedAgent.prompt_status !== 'draft' ? storedAgent.prompt_status : 'ready',
      prompt_warning: storedAgent.prompt_warning || '',
      enabled: active,
      ...(active ? {} : { prompt_status: 'draft' as const }),
      is_orchestrator: true,
      files_enabled: false, web_tools_enabled: false, code_mode_enabled: false, mcp_enabled: false,
      config_revision: storedAgent.config_revision,
    }
  }

  async function normalizeStored(agent: LocalAgent, rows?: LocalAgent[]): Promise<LocalAgent> {
    if (!agent.is_orchestrator) return agent
    if (String(agent.model || '').trim()) return orchestratorAgent(agent, null)
    return orchestratorAgent(agent, inherited(rows ?? await storedRows()))
  }

  async function currentOrchestrator(rows?: LocalAgent[]): Promise<LocalAgent> {
    await ensure()
    const row = await db.prepare('SELECT config FROM local_agents WHERE workspace=? AND manager=1')
      .bind(workspace).first<{ config: string }>()
    if (row) return normalizeStored(JSON.parse(row.config) as LocalAgent, rows)
    return orchestratorAgent(null, inherited(rows ?? await storedRows()))
  }

  async function get(id: string): Promise<LocalAgent | null> {
    const row = await stored(id)
    if (row) return normalizeStored(JSON.parse(row.config) as LocalAgent)
    if (id === primary) return legacy()
    if (id === orchestratorId) {
      await ensure()
      const manager = await db.prepare('SELECT config FROM local_agents WHERE workspace=? AND manager=1')
        .bind(workspace).first<{ config: string }>()
      if (manager) return null
      return orchestratorAgent(null, inherited(await storedRows()))
    }
    return null
  }

  async function list(): Promise<LocalAgent[]> {
    const rows = await storedRows()
    const inherit = inherited(rows)
    const primaryAgent = rows.find(a => a.id === primary) ?? legacy()
    const managerRow = rows.find(a => a.is_orchestrator)
    const orchestrator = managerRow ? orchestratorAgent(managerRow, inherit) : orchestratorAgent(null, inherit)
    const bots = rows.filter(a => a.id !== primary && !a.is_orchestrator)
    return [primaryAgent, orchestrator, ...bots]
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

  async function save(before: LocalAgent | null, agent: LocalAgent, newVersion: boolean): Promise<RegistryReply> {
    // The legacy config can still be edited on disk via the single-agent endpoint
    // while the first model call is in flight. Subsequent writes use SQLite CAS.
    // This fence belongs to the primary agent only: the virtual orchestrator also
    // starts at revision 0 and is not `legacy()`.
    if (before?.id === primary && before.config_revision === 0 && JSON.stringify(legacy()) !== JSON.stringify(before)) {
      return reply(409, { error: 'AGENT_CONFLICT' })
    }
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
    return saved.meta.changes ? reply(before ? 200 : 201, { agent }) : reply(409, { error: 'AGENT_CONFLICT' })
  }

  async function cleanupDeleted(id: string) {
    const scope = JSON.stringify([workspace, id])
    const { results } = await db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('local_chat_jobs','local_chat_schedules','local_delegations','local_findings')",
    ).all<{ name: string }>()
    const tables = new Set(results.map(row => row.name))
    const statements = [db.prepare('DELETE FROM local_agent_prompts WHERE workspace=? AND agent=?').bind(workspace, id)]
    if (tables.has('local_chat_jobs')) {
      statements.push(db.prepare('DELETE FROM local_chat_jobs WHERE scope=?').bind(scope))
    }
    if (tables.has('local_chat_schedules')) {
      statements.push(db.prepare('DELETE FROM local_chat_schedules WHERE scope=?').bind(scope))
    }
    if (tables.has('local_delegations')) {
      statements.push(db.prepare(`UPDATE local_delegations SET status='failed', approval=NULL
        WHERE workspace=? AND agent_id=? AND status IN ('queued','waiting_approval')`).bind(workspace, id))
    }
    if (tables.has('local_findings')) {
      statements.push(db.prepare('DELETE FROM local_findings WHERE workspace_id=? AND agent_id=?').bind(workspace, id))
    }
    await db.batch(statements)
    await onDeleted?.(id)
  }

  async function remove(id: string): Promise<RegistryReply> {
    const before = await get(id)
    if (!before) return reply(404, { error: 'AGENT_NOT_FOUND' })
    if (before.id === primary) return reply(409, { error: 'PRIMARY_PROTECTED' })
    if (before.is_orchestrator) return reply(409, { error: 'ORCHESTRATOR_PROTECTED' })
    await ensure()
    const [deleted] = await db.batch([db.prepare('DELETE FROM local_agents WHERE workspace=? AND id=? AND revision=?')
      .bind(workspace, before.id, before.config_revision)])
    if (!deleted.meta.changes) return reply(409, { error: 'AGENT_CONFLICT' })
    await cleanupDeleted(before.id)
    return reply(200, { ok: true })
  }

  async function write(id: string | undefined, isCreate: boolean, patch: Record<string, unknown>,
    signal?: AbortSignal): Promise<RegistryReply> {
    const before = id ? await get(id) : null
    if (isCreate && before) return reply(409, { error: 'AGENT_CONFLICT' })
    if (!isCreate && id && !before) return reply(404, { error: 'AGENT_NOT_FOUND' })
    if (patch.id !== undefined && patch.id !== id) return reply(400, { error: 'AGENT_ID_IMMUTABLE' })
    if (patch.workspace_id !== undefined && patch.workspace_id !== workspace) return reply(400, { error: 'WORKSPACE_ID_IMMUTABLE' })
    if (patch.config_revision !== undefined && patch.config_revision !== before?.config_revision) {
      return reply(409, { error: 'AGENT_CONFLICT' })
    }
    if (patch.restore_version_id !== undefined) {
      if (!before || typeof patch.restore_version_id !== 'string' ||
          Object.keys(patch).some(key => !['restore_version_id', 'config_revision'].includes(key))) {
        return reply(400, { error: 'INVALID_RESTORE' })
      }
      const version = await db.prepare(`SELECT goal,task_prompt,prompt_warning FROM local_agent_prompts
        WHERE workspace=? AND agent=? AND id=?`).bind(workspace, before.id, patch.restore_version_id).first<Version>()
      if (!version) return reply(404, { error: 'VERSION_NOT_FOUND' })
      // The warning belongs to the generation that produced it, under the
      // permissions of that moment; restore keeps today's permissions.
      return save(before, {
        ...before, ...version, prompt_warning: '', prompt_status: 'ready', config_revision: before.config_revision + 1,
      }, true)
    }
    if (before && patch.is_orchestrator !== undefined && patch.is_orchestrator !== before.is_orchestrator) {
      return reply(400, { error: 'ROLE_IMMUTABLE' })
    }
    for (const key of ['enabled', 'is_orchestrator', 'regenerate']) {
      if (patch[key] !== undefined && typeof patch[key] !== 'boolean') return reply(400, { error: 'INVALID_AGENT' })
    }
    const manager = before?.is_orchestrator ?? (patch.is_orchestrator === true)
    if (isCreate && patch.is_orchestrator === true) return reply(409, { error: 'AGENT_CONFLICT' })
    if (!isCreate && patch.is_orchestrator === true) return reply(409, { error: 'AGENT_CONFLICT' })
    if (manager && patch.enabled === false) return reply(400, { error: 'ORCHESTRATOR_PROTECTED' })
    const changedPrompt = patch.task_prompt !== undefined && patch.task_prompt !== before?.task_prompt
    const goal = patch.goal === undefined ? (changedPrompt ? patch.task_prompt : before?.goal ?? '') : patch.goal
    if (typeof goal !== 'string' || goal.includes('\0') || [...goal].length > 8000 || (!manager && !goal.trim())) {
      return reply(400, { error: 'INVALID_GOAL' })
    }
    if (!before && (typeof patch.name !== 'string' || !patch.name.trim())) return reply(400, { error: 'INVALID_NAME' })
    if (before && patch.name !== undefined && (typeof patch.name !== 'string' || !patch.name.trim())) {
      return reply(400, { error: 'INVALID_NAME' })
    }
    let config: ChannelAgentConfig
    try {
      config = parseChannelConfig({ agent: {
        ...before, ...patch, id: before?.id ?? id ?? randomUUID(), workspace_id: workspace,
        task_prompt: before?.task_prompt || managerPrompt,
      } })
    } catch {
      return reply(400, { error: 'INVALID_AGENT' })
    }
    if (config.timezone && !isTimeZone(config.timezone)) return reply(400, { error: 'INVALID_TIMEZONE' })
    if (config.model.length > 512 || config.name.length > 160) return reply(400, { error: 'INVALID_AGENT' })
    if (manager) {
      config.files_enabled = config.mcp_enabled = config.web_tools_enabled = config.code_mode_enabled = false
      delete config.skills
      delete config.platform_prompt
    }
    if (!env.WORKER_TOKEN) config.mcp_enabled = false
    const retry = patch.regenerate === true || goal.trim() !== before?.goal
      || (before?.prompt_status === 'draft' && !before.model)
    if (!retry && before?.prompt_status === 'draft' && patch.enabled === true) return reply(409, { error: 'AGENT_CONFLICT' })
    const agent: LocalAgent = {
      ...config, is_orchestrator: manager, goal: goal.trim(),
      enabled: manager ? true : (typeof patch.enabled === 'boolean' ? patch.enabled : before?.draft_enabled ?? before?.enabled ?? true),
      task_prompt: before?.task_prompt ?? '', prompt_status: before?.prompt_status ?? 'draft',
      prompt_warning: before?.prompt_warning ?? '', config_revision: (before?.config_revision ?? 0) + 1,
    }
    await ensure()
    if (retry) await generate(agent, signal ?? new AbortController().signal)
    else if (before && JSON.stringify(capabilities(before)) !== JSON.stringify(capabilities(agent))) {
      agent.prompt_warning = ''
    }
    if (manager && !String(agent.model || '').trim()) {
      agent.enabled = false
      agent.prompt_status = 'draft'
    }
    if (agent.prompt_status === 'draft') {
      agent.draft_enabled = agent.enabled
      agent.enabled = false
    }
    return save(before, agent, retry && agent.prompt_status === 'ready')
  }

  async function createBot(input: Record<string, unknown>, options: { id?: string } = {}): Promise<RegistryReply> {
    await ensure()
    const id = options.id ?? randomUUID()
    if (id === primary || id === orchestratorId) return reply(409, { error: 'AGENT_CONFLICT' })
    const existing = await stored(id)
    if (existing) {
      const agent = JSON.parse(existing.config) as LocalAgent
      if (agent.is_orchestrator) return reply(409, { error: 'AGENT_CONFLICT' })
      // A repeated create with the same derived id returns the same bot.
      return reply(200, { agent })
    }
    const count = await db.prepare('SELECT count(*) AS n FROM local_agents WHERE workspace=? AND manager=0 AND id<>?')
      .bind(workspace, primary).first<{ n: number }>()
    if (Number(count?.n ?? 0) >= MAX_BOTS) return reply(409, { error: 'BOT_LIMIT' })
    const orchestrator = await currentOrchestrator()
    for (const key of ['model', 'provider', 'timezone', 'name', 'goal'] as const) {
      if (input[key] !== undefined && typeof input[key] !== 'string') return reply(400, { error: 'INVALID_AGENT' })
    }
    const model = typeof input.model === 'string' ? input.model : (orchestrator.model || '')
    if (!String(model).trim()) return reply(400, { error: 'NO_MODEL' })
    const patch: Record<string, unknown> = {
      name: input.name, goal: input.goal, model,
      files_enabled: input.files_enabled ?? true,
      web_tools_enabled: input.web_tools_enabled ?? false,
      code_mode_enabled: input.code_mode_enabled ?? false,
      mcp_enabled: input.mcp_enabled ?? false,
      enabled: true,
      is_orchestrator: false,
    }
    const provider = input.provider !== undefined ? input.provider : orchestrator.provider
    if (provider !== undefined) patch.provider = provider
    const timezone = input.timezone !== undefined ? input.timezone : orchestrator.timezone
    if (timezone !== undefined) patch.timezone = timezone
    for (const key of ['web_tools_enabled', 'files_enabled', 'code_mode_enabled', 'mcp_enabled'] as const) {
      if (typeof patch[key] !== 'boolean') return reply(400, { error: 'INVALID_AGENT' })
    }
    return write(id, true, patch)
  }

  async function updateBot(id: string, patch: Record<string, unknown>): Promise<RegistryReply> {
    const before = await get(id)
    if (!before) return reply(404, { error: 'AGENT_NOT_FOUND' })
    if (before.is_orchestrator) return reply(409, { error: 'ORCHESTRATOR_PROTECTED' })
    // Only the fields the tool declares: never a role, revision, skill or raw prompt.
    const allowed = ['name', 'goal', 'model', 'provider', 'timezone', 'enabled',
      'web_tools_enabled', 'files_enabled', 'code_mode_enabled', 'mcp_enabled']
    return write(id, false, Object.fromEntries(allowed.filter(key => patch[key] !== undefined).map(key => [key, patch[key]])))
  }

  async function deleteBot(id: string, name: string): Promise<RegistryReply> {
    const before = await get(id)
    if (!before) return reply(404, { error: 'AGENT_NOT_FOUND' })
    if (before.id === primary) return reply(409, { error: 'PRIMARY_PROTECTED' })
    if (before.is_orchestrator) return reply(409, { error: 'ORCHESTRATOR_PROTECTED' })
    if (typeof name !== 'string' || name !== before.name) return reply(409, { error: 'NAME_MISMATCH' })
    return remove(id)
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
      const result = await remove(before.id)
      return json(result.body, result.status)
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
    const result = await write(id, !before, patch, request.signal)
    return json(result.body, result.status)
  }

  return {
    get, list, handle, capabilities,
    hasDefaultOverride: async () => Boolean(await stored(primary)),
    createBot, updateBot, deleteBot,
  }
}
