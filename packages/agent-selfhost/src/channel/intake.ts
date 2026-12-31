/**
 * The adapter-agnostic channel intake seam.
 *
 * Every chat-app adapter (Discord first, later Slack/Telegram/WhatsApp) hands
 * one inbound message to `ChannelIntake.handle`. The intake owns the whole
 * generic policy: trim, dedupe by message id, per-channel serialization, local
 * history, the turn itself (via `runChannelTurn`) and local persistence. A
 * message is never answered twice, two messages of one channel never interleave
 * their history, and a failed turn answers a short human sentence instead of
 * throwing.
 */

import type * as WorkerEntry from '../../../worker-cf/src/index.ts'
import type { ChannelTurnAgentConfig } from '../../../worker-cf/src/index.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import type { ChannelAgentConfig } from './config.ts'
import { createLocalFileTools } from './files-tools.ts'
import { applyFindings } from './dashboard-store.ts'
import { parseFindings, REPORT_FINDINGS_TOOL, type ReportFindings } from '../../../worker-cf/src/pi/findings.ts'
import {
  appendMessage,
  ensureChannelSchema,
  loadHistory,
  markSeen,
  resolveConversation,
  type ChannelMessageScope,
} from './store.ts'

export interface ChannelInbound {
  app: string
  channelId: string
  messageId: string
  imported?: boolean
  userId?: string
  userName?: string
  text: string
}

export interface ChannelIntakeResult {
  status: 'answered' | 'skipped' | 'duplicate' | 'failed'
  text: string
}

export interface ChannelIntake {
  handle(inbound: ChannelInbound, signal?: AbortSignal): Promise<ChannelIntakeResult>
}

export type ChannelTurnEnv = Parameters<typeof WorkerEntry.runChannelTurn>[1]

export interface ChannelIntakeOptions {
  db: D1DatabaseLike
  env: ChannelTurnEnv
  config: ChannelAgentConfig
  resolveAgent?: () => Promise<import('./registry.ts').LocalAgent | null>
  orchestration?: import('./orchestration.ts').LocalOrchestration
  getConfig?: () => ChannelAgentConfig
  /** Optional directory enabling sandboxed `list_files`, `read_file`, and `write_file`. */
  filesDir?: string
  log?: (line: string) => void
}

/**
 * The Worker entrypoint is imported lazily: `main.ts` registers its extensionless
 * `.ts` resolve hook in its own body, after static imports have already linked.
 * A static import of worker-cf from this module would run before that hook.
 */
let workerModule: Promise<typeof WorkerEntry> | null = null
function loadRunChannelTurn(): Promise<typeof WorkerEntry.runChannelTurn> {
  if (!workerModule) workerModule = import('../../../worker-cf/src/index.ts')
  return workerModule.then((module) => module.runChannelTurn)
}

/** Short human-facing fallbacks: never empty, never a stack trace. */
const FAILED_REPLY_TEXT = 'Sorry, I could not answer that just now. Please try again.'
const EMPTY_REPLY_TEXT = 'Sorry, I could not produce a reply just now. Please try again.'

export function turnConfigFor(config: ChannelAgentConfig): ChannelTurnAgentConfig {
  return {
    agentId: config.id,
    workspaceId: config.workspace_id,
    name: config.name,
    model: config.model,
    provider: config.provider,
    taskPrompt: config.task_prompt,
    platformPrompt: config.platform_prompt,
    timezone: config.timezone,
    skills: config.skills,
    webToolsEnabled: config.web_tools_enabled,
    ...(config.code_mode_enabled ? { codeModeEnabled: true } : {}),
    ...(config.mcp_enabled ? { mcpEnabled: true } : {}),
    maxSteps: config.max_steps,
  }
}

async function applyRunFindings(
  db: D1DatabaseLike,
  config: ChannelAgentConfig,
  conversationId: string,
  runId: string,
  calls: Map<string, { args: unknown, errored: boolean }>,
  order: string[],
): Promise<void> {
  let report: ReportFindings | null = null
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const call = calls.get(order[i])
    if (!call || call.errored) continue
    try {
      report = parseFindings(call.args)
      break
    } catch {
      // An invalid call is not a report.
    }
  }
  if (!report) return
  try {
    await applyFindings(db, {
      workspaceId: config.workspace_id, agentId: config.id, conversationId, runId,
      report, at: new Date().toISOString(),
    })
  } catch {
    // A store failure must not fail the turn.
  }
}

export function createChannelIntake(options: ChannelIntakeOptions): ChannelIntake {
  const { db, env, log } = options
  const readConfig = options.getConfig ?? (() => options.config)
  // One promise chain per `${app}:${channelId}`: concurrent messages of one
  // channel run one after the other, so a turn's history is what the previous
  // turn stored. Different channels still run concurrently.
  const chains = new Map<string, Promise<void>>()
  let schemaReady: Promise<void> | null = null

  const ensureSchemaOnce = (): Promise<void> => {
    if (!schemaReady) {
      schemaReady = ensureChannelSchema(db).catch((error) => {
        schemaReady = null
        throw error
      })
    }
    return schemaReady
  }

  const serialize = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const previous = chains.get(key) ?? Promise.resolve()
    const started = previous.then(run)
    const tail = started.then(() => {}, () => {})
    chains.set(key, tail)
    void tail.then(() => {
      if (chains.get(key) === tail) chains.delete(key)
    })
    return started
  }

  const runTurn = async (inbound: ChannelInbound, text: string, signal?: AbortSignal): Promise<ChannelIntakeResult> => {
    const started = Date.now()
    const runId = crypto.randomUUID()
    const agent = await options.resolveAgent?.()
    if (options.resolveAgent && !agent?.enabled) return { status: 'failed', text: FAILED_REPLY_TEXT }
    const config = agent ?? readConfig()
    let conversationId = ''
    try {
      conversationId = await resolveConversation(db, {
        app: inbound.app,
        channelId: inbound.channelId,
        agentId: config.id,
        workspaceId: config.workspace_id,
      })
      const scope: ChannelMessageScope = {
        workspaceId: config.workspace_id,
        agentId: config.id,
        conversationId,
      }
      const history = await loadHistory(db, { ...scope, limit: config.history_limit })
      // Durable before the model call: a failed turn still keeps what the owner said.
      if (inbound.imported) {
        const last = history.at(-1)
        if (last?.role !== 'user' || last.content.trim() !== text.trim()) throw new Error('Imported message is no longer at the thread head')
        history.pop()
      } else await appendMessage(db, scope, { role: 'user', content: text, run_id: runId })

      const runChannelTurn = await loadRunChannelTurn()
      const manager = agent?.is_orchestrator && options.orchestration
        ? await options.orchestration.manager(runId, inbound.channelId) : undefined
      const useLocalFiles = Boolean(!manager && options.filesDir && config.files_enabled !== false)
      const calls = new Map<string, { args: unknown, errored: boolean }>()
      const order: string[] = []
      const result = await runChannelTurn({
        conversationId,
        runId,
        message: { content: text },
        history: inbound.app === 'local-schedule' ? [] : history,
        scheduled: inbound.app === 'local-schedule',
        manager,
        config: manager ? { ...turnConfigFor(config), platformPrompt: options.orchestration!.policy } : turnConfigFor(config),
        ...(useLocalFiles ? { extraTools: createLocalFileTools(options.filesDir!), localFiles: true } : {}),
      }, env, (event) => {
        if (event.type !== 'tool.call' && event.type !== 'tool.result') return
        try {
          const payload = JSON.parse(event.content || '{}') as Record<string, unknown>
          const id = String(payload.id ?? '')
          if (!id) return
          if (event.type === 'tool.call') {
            if (payload.name !== REPORT_FINDINGS_TOOL) return
            calls.set(id, { args: payload.arguments, errored: false })
            order.push(id)
          } else if (calls.has(id) && payload.error) {
            calls.get(id)!.errored = true
          }
        } catch {
          // A malformed event never breaks the turn.
        }
      }, signal)
      if (result.status === 'succeeded') await applyRunFindings(db, config, conversationId, runId, calls, order)

      let status: ChannelIntakeResult['status']
      let reply = ''
      if (result.status === 'succeeded' && result.content.trim()) {
        await appendMessage(db, scope, { role: 'assistant', content: result.content, run_id: runId })
        status = 'answered'
        reply = result.content
      } else if (result.status === 'succeeded') {
        status = 'failed'
        reply = EMPTY_REPLY_TEXT
      } else {
        status = 'failed'
        reply = FAILED_REPLY_TEXT
      }
      log?.(JSON.stringify({
        event: 'channel.turn',
        app: inbound.app,
        conversation_id: conversationId,
        run_id: runId,
        status,
        duration_ms: Date.now() - started,
      }))
      return { status, text: reply }
    } catch {
      log?.(JSON.stringify({
        event: 'channel.turn',
        app: inbound.app,
        conversation_id: conversationId,
        run_id: runId,
        status: 'failed',
        duration_ms: Date.now() - started,
      }))
      return { status: 'failed', text: FAILED_REPLY_TEXT }
    }
  }

  return {
    async handle(inbound: ChannelInbound, signal?: AbortSignal): Promise<ChannelIntakeResult> {
      try {
        const text = String(inbound?.text ?? '').trim()
        if (!text) return { status: 'skipped', text: '' }
        await ensureSchemaOnce()
        // Dedupe before any model work: a repeated delivery answers nothing new.
        if (!(await markSeen(db, inbound.app, inbound.messageId))) {
          return { status: 'duplicate', text: '' }
        }
        return await serialize(`${inbound.app}:${inbound.channelId}`, () => runTurn(inbound, text, signal))
      } catch {
        return { status: 'failed', text: FAILED_REPLY_TEXT }
      }
    },
  }
}
