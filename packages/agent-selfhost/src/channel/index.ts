/**
 * The direct channel runtime: local agent config + local history + adapters.
 *
 * An absent `channel-agents.json` means channels are off (returns null). A file
 * that exists and is invalid throws a BootError naming the file and the field,
 * the same way any other boot misconfiguration fails. With a valid config the
 * runtime creates the intake and one adapter per configured chat app; Discord
 * is the first, enabled by `DISCORD_BOT_TOKEN`.
 */

import { BootError } from '../env.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import { loadChannelConfig, saveChannelConfig, type ChannelAgentConfig } from './config.ts'
import { createDiscordAdapter } from './discord.ts'
import { createChannelIntake, type ChannelTurnEnv } from './intake.ts'
import { createChannelHttp } from './http.ts'
import { createLocalMcp } from './mcp.ts'
import { createChannelQueue } from './queue.ts'
import { createLocalMonitors } from './monitor.ts'
import { businessReader, localEndpoints } from './business.ts'
import { legacyActions } from './legacy.ts'
import { refreshReport } from './convert.ts'
import type { ObjectNamespace } from '../namespace.ts'

export const DISCORD_BOT_TOKEN_ENV = 'DISCORD_BOT_TOKEN'
export const DISCORD_CHANNEL_IDS_ENV = 'DISCORD_CHANNEL_IDS'

export interface ChannelRuntimeOptions {
  dataDir: string
  localApiToken?: string
  localApprovalToken?: string
  /** Enables the local MCP endpoint at POST /mcp (Authorization: Bearer <token>). */
  mcpToken?: string
  business?: { origin: string; token: string }
  integration?: { origin: string; token: string; approvalToken: string }
  filesDir?: string
  env: Record<string, unknown> & { CHAT_DB?: D1DatabaseLike }
  log?: (line: string) => void
}

export interface ChannelRuntime {
  fetch?: (request: Request) => Promise<Response | undefined>
  /** Names of the adapters this runtime starts. */
  adapters: string[]
  start(): Promise<void>
  stop(): Promise<void>
}

export function createChannelRuntime(options: ChannelRuntimeOptions): ChannelRuntime | null {
  const { dataDir, env, log } = options
  const config = loadChannelConfig(dataDir)
  if (!config && (options.localApiToken || options.mcpToken)) throw new BootError('LOCAL_API_TOKEN / MCP_TOKEN requires DATA_DIR/channel-agents.json')
  if (!config) return null
  let currentConfig: ChannelAgentConfig = config

  const db = env.CHAT_DB
  if (!db) throw new BootError('channel runtime requires CHAT_DB (the local SQLite binding)')

  // SAFETY: workerEnv is the assembled Worker binding object; ChannelTurnEnv is
  // the subset of it the intake and runChannelTurn read (CHAT_DB, the model env,
  // SUBREQUEST_BUDGET, WORKSPACE_AGENT), all supplied by main.ts.
  const intake = createChannelIntake({
    db,
    env: env as unknown as ChannelTurnEnv,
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
    ? createChannelQueue(db, intake, scope, log)
    : null
  const monitors = options.integration
    ? createLocalMonitors(db, scope, options.integration.origin, options.integration.token)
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
      saveConfig: (next) => {
        currentConfig = saveChannelConfig(dataDir, next)
        return currentConfig
      },
      status: () => ({
        mode: 'standalone',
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
    adapters: adapters.map((adapter) => adapter.name),
    async start() {
      await queue?.start()
      await monitors?.start()
      await business?.start()
      for (const adapter of adapters) adapter.start()
    },
    async stop() {
      for (const adapter of adapters) adapter.stop()
      await Promise.all([queue?.stop(), monitors?.stop(),business?.stop()])
    },
  }
}
