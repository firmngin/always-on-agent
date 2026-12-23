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
import { loadChannelConfig } from './config.ts'
import { createDiscordAdapter } from './discord.ts'
import { createChannelIntake, type ChannelTurnEnv } from './intake.ts'

export const DISCORD_BOT_TOKEN_ENV = 'DISCORD_BOT_TOKEN'
export const DISCORD_CHANNEL_IDS_ENV = 'DISCORD_CHANNEL_IDS'

export interface ChannelRuntimeOptions {
  dataDir: string
  env: Record<string, unknown> & { CHAT_DB?: D1DatabaseLike }
  log?: (line: string) => void
}

export interface ChannelRuntime {
  /** Names of the adapters this runtime starts. */
  adapters: string[]
  start(): void
  stop(): void
}

export function createChannelRuntime(options: ChannelRuntimeOptions): ChannelRuntime | null {
  const { dataDir, env, log } = options
  const config = loadChannelConfig(dataDir)
  if (!config) return null

  const db = env.CHAT_DB
  if (!db) throw new BootError('channel runtime requires CHAT_DB (the local SQLite binding)')

  // SAFETY: workerEnv is the assembled Worker binding object; ChannelTurnEnv is
  // the subset of it the intake and runChannelTurn read (CHAT_DB, the model env,
  // SUBREQUEST_BUDGET, WORKSPACE_AGENT), all supplied by main.ts.
  const intake = createChannelIntake({
    db,
    env: env as unknown as ChannelTurnEnv,
    config,
    log,
  })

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

  return {
    adapters: adapters.map((adapter) => adapter.name),
    start() {
      for (const adapter of adapters) adapter.start()
    },
    stop() {
      for (const adapter of adapters) adapter.stop()
    },
  }
}
