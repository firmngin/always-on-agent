/**
 * The direct channel runtime: local agent config + local history + adapters.
 *
 * With local HTTP enabled, a missing config starts an empty draft. A file
 * that exists and is invalid throws a BootError naming the file and the field,
 * the same way any other boot misconfiguration fails. With a valid config the
 * runtime creates the intake and one adapter per configured chat app; Discord
 * is the first, enabled by `DISCORD_BOT_TOKEN`.
 */

import { BootError } from '../env.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import { createLocalRegistry, type LocalAgent } from './registry.ts'
import { createLocalOrchestration } from './orchestration.ts'
import { LOCAL_WORKSPACE_ID, DEFAULT_CHANNEL_AGENT_ID, DEFAULT_CHANNEL_HISTORY_LIMIT, loadChannelConfig, saveChannelConfig, type ChannelAgentConfig } from './config.ts'
import { createDiscordAdapter } from './discord.ts'
import { createChannelIntake, type ChannelTurnEnv } from './intake.ts'
import { createChannelHttp } from './http.ts'
import { createLocalMcp } from './mcp.ts'
import { createChannelQueue } from './queue.ts'
import { createDashboardApi, type DashboardApi } from './dashboard-api.ts'
import { createDashboardAuth } from './dashboard-auth.ts'
import { createWorkspaceIdentity, type WorkspaceIdentity } from './workspace-identity.ts'
import { createLocalMonitors } from './monitor.ts'
import { businessReader, localEndpoints } from './business.ts'
import { legacyActions } from './legacy.ts'
import { refreshReport } from './convert.ts'
import type { ObjectNamespace } from '../namespace.ts'

export const DISCORD_BOT_TOKEN_ENV = 'DISCORD_BOT_TOKEN'
export const DISCORD_CHANNEL_IDS_ENV = 'DISCORD_CHANNEL_IDS'

export interface ChannelRuntimeOptions {
  dataDir: string
  workspaceMode?: boolean
  localApiToken?: string
  localApprovalToken?: string
  /** Enables the local MCP endpoint at POST /mcp (Authorization: Bearer <token>). */
  mcpToken?: string
  business?: { origin: string; token: string }
  integration?: { origin: string; token: string; approvalToken: string }
  filesDir?: string
  /** LOCAL_FIRST=1: answer /api/v1/always-on/* from local SQLite. */
  localFirst?: boolean
  /** Parallel executing runs (LOCAL_FIRST_RUN_CONCURRENCY). */
  runConcurrency?: number
  /** Cloud origin used to verify Firmngin access tokens (URL_SERVICES). */
  servicesUrl?: string
  env: Record<string, unknown> & { CHAT_DB?: D1DatabaseLike }
  log?: (line: string) => void
}

export interface ChannelRuntime {
  fetch?: (request: Request) => Promise<Response | undefined>
  /** The local-first dashboard handler, present only with LOCAL_FIRST=1. */
  dashboard?: DashboardApi
  /** The learned cloud workspace identity (present with LOCAL_FIRST=1). */
  workspaceIdentity?: WorkspaceIdentity
  /** Names of the adapters this runtime starts. */
  adapters: string[]
  start(): Promise<void>
  stop(): Promise<void>
}

export function createChannelRuntime(options: ChannelRuntimeOptions): ChannelRuntime | null {
  const { dataDir, env, log } = options
  const file = loadChannelConfig(dataDir)
  const config: ChannelAgentConfig | null = file ?? (options.localApiToken ? {
    id: DEFAULT_CHANNEL_AGENT_ID, workspace_id: LOCAL_WORKSPACE_ID, name: 'Local agent',
    model: '', task_prompt: '', history_limit: DEFAULT_CHANNEL_HISTORY_LIMIT,
  } : null)
  if (!file && options.mcpToken) throw new BootError('MCP_TOKEN requires DATA_DIR/channel-agents.json')
  if (!config) return null
  let currentConfig: ChannelAgentConfig = config

  const envDb = env.CHAT_DB
  if (!envDb) throw new BootError('channel runtime requires CHAT_DB (the local SQLite binding)')
  const db: D1DatabaseLike = envDb

  // SAFETY: workerEnv is the assembled Worker binding object; ChannelTurnEnv is
  // the subset of it the intake and runChannelTurn read (CHAT_DB, the model env,
  // SUBREQUEST_BUDGET, WORKSPACE_AGENT), all supplied by main.ts.
  const bindings = env as unknown as ChannelTurnEnv
  // Other agents/users' queues by agent id, so a deleted bot's queue can be stopped.
  const otherQueues = new Map<string, Promise<ReturnType<typeof createChannelQueue>>>()
  const registry = options.localApiToken ? createLocalRegistry(db, () => currentConfig, bindings, Boolean(options.filesDir), async id => {
    const pending = otherQueues.get(id)
    if (!pending) return
    otherQueues.delete(id)
    await (await pending).stop().catch(() => {})
  }) : undefined
  const orchestration = registry ? createLocalOrchestration(db, bindings, registry, config.workspace_id, options.filesDir) : undefined
  const intake = createChannelIntake({
    resolveAgent: registry ? () => registry.get(config.id) : undefined,
    orchestration,
    db,
    env: bindings,
    config,
    getConfig: () => currentConfig,
    filesDir: options.filesDir,
    log,
  })
  const scope = JSON.stringify([config.workspace_id, config.id])
  let writing = Promise.resolve()
  const refresh = () => {
    writing = writing.catch(() => {}).then(() => refreshReport(db,currentConfig,dataDir))
    return writing
  }
  const endpoints = options.localApiToken ? localEndpoints(dataDir,scope) : undefined
  const legacy = endpoints && env.WORKSPACE_AGENT
    ? legacyActions(db,config.workspace_id,config.id,env.WORKSPACE_AGENT as ObjectNamespace,endpoints.actions) : undefined
  const business = endpoints && (options.business || endpoints.observations.size)
    ? businessReader(db,scope,endpoints.observations,options.business,refresh) : undefined
  const queue = options.localApiToken
    ? createChannelQueue(db, intake, scope, log, async () => Boolean((await registry!.get(config.id))?.enabled))
    : null
  const monitors = options.integration
    ? createLocalMonitors(db, scope, options.integration.origin, options.integration.token)
    : undefined
  const workspaceIdentity = options.localFirst && options.localApiToken
    ? createWorkspaceIdentity({ dataDir, workerToken: String(env.WORKER_TOKEN || '') })
    : undefined
  const dashboardAuth = options.localFirst && registry && options.localApiToken
    ? createDashboardAuth({
      localToken: options.localApiToken,
      workspaceId: config.workspace_id,
      cloudWorkspaceId: () => workspaceIdentity?.get() ?? null,
      servicesUrl: options.servicesUrl ?? '',
      log,
    })
    : undefined
  workspaceIdentity?.onWorkspaceChanged(() => dashboardAuth?.clearVerified())
  const dashboard = options.localFirst && registry && options.localApiToken
    ? createDashboardApi({
      db,
      env: bindings,
      workspaceId: config.workspace_id,
      primaryAgentId: config.id,
      cloudWorkspaceId: () => workspaceIdentity?.get() ?? null,
      registry,
      orchestration,
      filesDir: options.filesDir,
      runConcurrency: options.runConcurrency,
      log,
      auth: dashboardAuth!,
    })
    : undefined

  const adapters: Array<{ name: string; start(): void; stop(): void }> = []
  const discordToken = String(env[DISCORD_BOT_TOKEN_ENV] ?? '').trim()
  if (discordToken) {
    const allowedChannelIds = String(env[DISCORD_CHANNEL_IDS_ENV] ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
    adapters.push(createDiscordAdapter({
      token: discordToken,
      ...(allowedChannelIds.length ? { allowedChannelIds } : {}),
      onMessage: (inbound) => intake.handle(inbound),
      log,
    }))
  }

  const mcp = options.mcpToken
    ? createLocalMcp({ db, intake, getConfig: () => currentConfig, token: options.mcpToken, log })
    : undefined
  function queueFor(agent: LocalAgent) {
    let pending = otherQueues.get(agent.id)
    if (!pending) {
      const target = createChannelIntake({
        db, config: agent, env: bindings, log, filesDir: options.filesDir, orchestration,
        resolveAgent: () => registry!.get(agent.id),
      })
      const next = createChannelQueue(db, target, JSON.stringify([agent.workspace_id, agent.id]), log,
        async () => Boolean((await registry!.get(agent.id))?.enabled))
      pending = next.start().then(() => next).catch(error => { otherQueues.delete(agent.id); throw error })
      otherQueues.set(agent.id, pending)
    }
    return pending
  }
  const channelHttp = options.localApiToken && queue ? createChannelHttp(
    db,
    config,
    queue,
    options.localApiToken,
    monitors,
    options.localApprovalToken ?? options.integration?.approvalToken,
    legacy,
    refresh,
    {
      getConfig: () => currentConfig,
      registry, orchestration,
      async selected(id, request) {
        const agent = await registry!.get(id)
        if (!agent) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
        if (request.method === 'POST' && (!agent.enabled || (agent.is_orchestrator && new URL(request.url).pathname.endsWith('/schedules')))) {
          return Response.json({ error: 'UNAVAILABLE' }, { status: 409 })
        }
        return createChannelHttp(db, agent, await queueFor(agent), options.localApiToken!)(request)
      },
      saveConfig: (next) => {
        currentConfig = saveChannelConfig(dataDir, next)
        return currentConfig
      },
      status: () => ({
        mode: options.workspaceMode ? 'workspace' : 'standalone',
        agent_id: currentConfig.id,
        workspace_id: currentConfig.workspace_id,
        integration_enabled: Boolean(options.integration),
        business_enabled: Boolean(options.business),
        approval_enabled: Boolean(options.localApprovalToken ?? options.integration?.approvalToken),
        external_observations: endpoints?.observations.size ?? 0,
        external_actions: endpoints?.actions.size ?? 0,
        files_enabled: Boolean(options.filesDir && currentConfig.files_enabled !== false),
        files_dir: options.filesDir ?? null,
        adapters: adapters.map((adapter) => adapter.name),
      }),
    },
  ) : undefined
  const fetch = mcp || channelHttp
    ? async (request: Request): Promise<Response | undefined> => {
      const path = new URL(request.url).pathname
      if (mcp && (path === '/mcp' || path.startsWith('/mcp/'))) return mcp(request)
      return channelHttp ? channelHttp(request) : undefined
    }
    : undefined
  return {
    ...(fetch ? { fetch } : {}),
    ...(dashboard ? { dashboard } : {}),
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    adapters: adapters.map((adapter) => adapter.name),
    async start() {
      await orchestration?.start()
      for (const agent of await registry?.list() ?? []) {
        if (agent.id !== config.id) await queueFor(agent)
      }
      await queue?.start()
      await dashboard?.start()
      await monitors?.start()
      await business?.start()
      for (const adapter of adapters) adapter.start()
    },
    async stop() {
      for (const adapter of adapters) adapter.stop()
      await Promise.all([orchestration?.stop(), ...Array.from(otherQueues.values(), async q => (await q).stop()), queue?.stop(), dashboard?.stop(), monitors?.stop(),business?.stop()])
    },
  }
}
