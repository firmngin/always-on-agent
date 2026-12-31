/**
 * pi-core turn engine.
 *
 * executeTurnPi() turns one claimed run into a turn result
 * (agentId, claim, events -> final content + whether MAX_STEPS ended it),
 * running pi's agent loop
 * (runAgentLoop from @earendil-works/pi-agent-core) with:
 *   - context   : the task prompt (with the skills index appended) in front of
 *                 the claim history (user/assistant turns) + the user message as
 *                 the new prompt
 *   - tools     : MCP tools mapped to pi AgentTool[] + the permanent runtime tools
 *                 (data_reader, decision_assistant, monitoring, follow-ups) + the
 *                 load_skill builtin
 *   - model     : a pi Model built from the claim (id/provider/protocol)
 *   - StreamFn  : the template adapter in ./stream-fn.ts (BYOK provider key)
 *   - toolExecution: "parallel" — independent calls of one step overlap up to
 *                 `TOOL_CONCURRENCY` (`runtime/tool-scope.ts`); a tool that says
 *                 `executionMode: "sequential"` (the write tools) runs its batch
 *                 one at a time
 *   - transformContext: `boundTranscriptMessages` (`runtime/context-budget.ts`),
 *                 applied right before every provider request
 *   - steering/follow-up: both drain the Durable Object's steer inbox, honouring
 *                 `STEERING_MODE` / `FOLLOWUP_MODE` (`one-at-a-time` | `all`)
 *   - max steps enforced through finishTurn { action: "end" } after
 *     MAX_STEPS assistant turns
 *
 * Event contract (contracts/runtime-contract.json v2):
 *   one loop step         -> 'step.start' JSON {step, max_steps} | 'step.end'
 *                            JSON {step, tool_calls}
 *   assistant text delta  -> 'delta'        (raw text chunk, batched flush)
 *   reasoning             -> 'thinking.start' | 'thinking.delta' (raw chunk) |
 *                            'thinking.stop' JSON {duration_ms, content}
 *   tool call             -> 'tool.call'    JSON {id, name, arguments, step}
 *   arguments as written  -> 'tool.call.delta' JSON {id, name, arguments_delta}
 *   running tool activity -> 'tool.progress' JSON {id, name, text}
 *   tool result           -> 'tool.result'  JSON {id, name, summary|error, duration_ms}
 *                            in completion order (the model still reads them in
 *                            the order it asked — AGENTS invariant 6)
 *   one model answer      -> 'usage'        JSON {prompt_tokens, completion_tokens, duration_ms}
 *   aborts/model errors   -> thrown so runTurn emits 'error' + finishRun failed
 * Final content: the last assistant turn's text when it made no tool calls,
 * otherwise ''.
 *
 * Two seams the durable half of a turn hangs on:
 *   - `getSteeringMessages` / `getFollowUpMessages` drain the Durable Object's
 *     steer inbox, so an input the owner sent mid-turn is in front of the model at
 *     the next boundary, oldest first. pi polls steering before the first request
 *     and after every turn, and follow-up once the turn would otherwise stop, which
 *     is what delivers a steer accepted while the last answer was being written.
 *   - every parent tool is wrapped once, at dispatch, so its intent is journaled
 *     before the effect and an effect whose outcome was never recorded is refused
 *     instead of repeated. The sub-agent's tools are wrapped by the same dispatch,
 *     so a nested call is fenced by this run too, not only the spawn that made it.
 */

import {
  runAgentLoop,
  runAgentLoopContinue,
  type AgentEventSink,
  type AgentLoopConfig,
  type AgentTool,
  type AgentToolResult,
} from '@earendil-works/pi-agent-core'
import {
  contentText,
  type Api,
  type AssistantMessage,
  type JsonObject,
  type Message,
  type Model,
  type SystemMessage,
  type ToolResultMessage,
  type UserMessage,
} from '@earendil-works/pi-ai'
import type { Claim, EventFlushResult, EventFlushTier, McpClient } from '../index'
import { FINAL_ANSWER_INSTRUCTION, INTERACTIVE_LANE, MAX_CONSECUTIVE_TOOL_ERRORS, normalizeLane, shouldConnectMcp, type TurnOutput } from '../runtime/turn'
import {
  isSubrequestBudgetSpent,
  SUBREQUEST_BUDGET_ERROR_CODE,
  SUBREQUEST_BUDGET_SPENT_TEXT,
  type SubrequestBudget,
} from '../runtime/subrequest-budget'
import { ApiError, createStreamFn, type ModelConnection, type ModelProtocol, type ModelStepReplay } from './stream-fn'
import { boundTranscriptMessages } from '../runtime/context-budget'
import { createToolProgress } from '../runtime/tool-progress'
import { composeSystemPrompt } from './prompt'
import { mapMcpTools, summarize } from './tools'
import { createDelegateTask, DELEGATE_TASK, delegationInstructions } from './delegate-task'
import { createSetExpressionTool } from './expression'
import { createManageBots, MANAGE_BOTS_TOOLS, type BotTurnState } from './manage-bots'
import { withAnalysisSkills } from './analysis-skills'
import { parseSkills, renderSkillsIndex, withSkillUnlocks } from './skills'
import { createSpawnSubagentTool, createSubagentRunner } from './subagent'
import { SUMMARY_BLOCK_HEADER } from '../runtime/compaction'
import { agentToolText, canonicalToolName, createAgentRuntimeTools, FINISH_WITHOUT_REPORT_TEXT, FINISH_WITHOUT_REPORT_TOOL, FOLLOWUP_TOOL, MONITOR_TOOL, publicToolName, publicToolText, sameStepUnlockText, SEQUENTIAL_TOOLS, SKILL_UNLOCKS, splitTurnTools, turnWritesAllowed, unresolvedToolText, type RuntimeToolRequest } from './agent-tools'
import { createImageGenerationTool } from './image-tool'
import { providerIsOpenRouter, resolveImageModel } from './image-generation'
import { createWebTools } from './web-tools'
import { codemodeTools, createCodemodeTool, type CodemodeHost } from './codemode'
import type { MessageImage } from '../runtime/attachments'
import type { AgentChatStore } from '../runtime/recall'
import { EXPORT_SAMPLES_TOOL, type DatasetSource } from '../runtime/datasets'
import type { PythonSource } from '../runtime/python'
import { ATTACHMENT_TOOL_NAMES, type AttachmentScope } from '../runtime/attachment-tools'
import { ToolEvidenceLedger } from '../runtime/tool-evidence'
import { journalToolCall, type ToolJournal } from '../runtime/tool-journal'
import { closeSteering, drainSteering, queueMode, type TurnDurability } from '../runtime/turn-durability'
import { cacheableModelMessage } from '../runtime/model-cache'
import { createToolScope, resolveToolConcurrency, type ToolScope } from '../runtime/tool-scope'
import { logDebug } from '../runtime/log'
import type { RunTrace } from '../runtime/tracing'
import {
  approvalCheckpointId,
  approvalEventContent,
  MAX_APPROVAL_ARGS_BYTES,
  type ApprovalCheckpoint,
} from '../runtime/approval'

// Reasoning text is forwarded for the dashboard timeline, but it never earns a
// bigger event payload than this.
export const THINKING_TEXT_LIMIT = 8000

/** Stands where the reply to an unanswered message would have been. Sent to the model only, never stored. */
export const UNANSWERED_TURN_TEXT = '[No reply was sent: this turn ended before it finished. The message above is closed. Act on it only if the owner asks again.]'

/**
 * Internal tools with one destructive action: deleting a standing monitoring task
 * or follow-up plan asks the owner first, like a destructive MCP tool. Every other
 * action (list/get/runs/create/update/pause/resume) stays ungated.
 */
const INTERNAL_DESTRUCTIVE_ACTIONS: Readonly<Record<string, string>> = {
  [MONITOR_TOOL]: 'delete',
  [FOLLOWUP_TOOL]: 'delete',
}

/**
 * The event sink the turn engine writes to. `EventStream` is the Worker's own
 * implementation (batched, budgeted POSTs to the backend); a direct channel turn
 * uses an in-memory sink with the same contract, so the engine never cares where
 * the events go.
 */
export interface TurnEventSink {
  /** The seq the next pushed event will carry. */
  readonly nextSeq: number
  pushAndFlush(type: string, content?: string, signal?: AbortSignal, tier?: EventFlushTier): Promise<{ seq: number, delivered: boolean, accepted: number | null }>
  pushDelta(content: string, signal?: AbortSignal): Promise<void>
  pushThinkingDelta(content: string, signal?: AbortSignal): Promise<void>
  pushToolCallDelta(content: string, signal?: AbortSignal): Promise<void>
  flush(tier?: EventFlushTier, signal?: AbortSignal): Promise<EventFlushResult>
}

/** Whether one call needs the owner's approval: an MCP destructive tool or an internal destructive action. */
function approvalRequired(name: string, args: unknown, mcpDestructiveNames: ReadonlySet<string>): boolean {
  if (mcpDestructiveNames.has(name)) return true
  const destructiveAction = INTERNAL_DESTRUCTIVE_ACTIONS[name]
  if (!destructiveAction || !isRecord(args) || typeof args.action !== 'string') return false
  return args.action.trim().toLowerCase() === destructiveAction
}

export interface PiEngineDeps {
  connection: ModelConnection
  /** The template's MCP token exchange + client connect (src/index.ts). One client per run. */
  connectMcp(agentId: string, signal?: AbortSignal): Promise<McpClient | null>
  /** One authenticated runtime tool request for this run (src/index.ts): the paid tools. */
  requestTool: RuntimeToolRequest
  /** MAX_STEPS, resolved by the caller from the deployment's MAX_STEPS. */
  maxSteps: number
  /** The invocation's subrequest budget: every provider request is charged to it. */
  budget: SubrequestBudget
  /** `TOOL_CONCURRENCY`: tool calls this turn may run at once. Defaults to 4. */
  toolConcurrency?: number
  /** `STEERING_MODE`: how many queued steers one boundary delivers. */
  steeringMode?: string
  /** `FOLLOWUP_MODE`: how many queued inputs the drain before the run stops delivers. */
  followUpMode?: string
  /** This workspace's own chat storage, so `recall_thread` needs no runtime call. */
  chat?: AgentChatStore
  /**
   * The turn's durable half: the steer inbox this turn drains and the run journal
   * its tool calls are fenced by. Absent means the engine was called outside the
   * Worker's turn (a test, or a caller with no object): the journal is then `null`,
   * and since nothing here could classify a call, every tool fails closed — the one
   * direction that cannot spend the owner's credit twice. The Worker itself always
   * passes one, and a deployment with no object passes a journal that refuses writes
   * and lets reads through instead.
   */
  durability?: TurnDurability | null
  /**
   * The approved checkpoint a re-dispatched wake resumes: run this call with the
   * arguments the owner decided on, then continue the loop from its result.
   */
  approvalResume?: ApprovalCheckpoint | null
  /** Images attached to the owner's message, sent to the model as image blocks. */
  messageImages?: MessageImage[]
  /** Saves one tool-produced image for the owner and returns its chat-storage file id. */
  deliverImage?: (image: MessageImage) => Promise<{ file_id: string } | null>
  /** `IMAGE_MODEL` override for generate_image; absent picks a provider default. */
  imageModel?: string
  /** The claim's explicit local bot-management grant (the claim carries no field for it). */
  manageBots?: boolean
  /** Live list of delegatable bots, so a bot created in this turn is delegatable in it. */
  liveSpecialists?: () => Promise<NonNullable<Claim['specialists']>>
  /**
   * A direct channel turn (a local chat app, no Firmngin runtime): only local
   * tools are created and offered, never one that talks to the backend or MCP.
   */
  localOnly?: boolean
  /**
   * Extra host-supplied parent-only tools (for example self-hosted sandboxed
   * local file tools). Still fenced by the run journal.
   */
  extraTools?: AgentTool[]
  /** True when host-supplied local file tools are active for this turn. */
  localFiles?: boolean
  /**
   * The host's dataset tools for this turn's workspace. Absent (no disk to load
   * onto) means they are not offered; neither are they without a workspace MCP
   * server that can export readings.
   */
  datasets?: (source: Pick<DatasetSource, 'agentId' | 'fetchChunk'>) => AgentTool[]
  /**
   * The host's `run_python` tool for this turn's agent. Absent (no Pyodide
   * assets on this host) or on a manager turn means it is not offered.
   */
  python?: (source: Pick<PythonSource, 'agentId'> & { attachmentScope?: AttachmentScope }) => AgentTool[]
  /**
   * The attachment scope this turn may read (names, sizes, bytes) — shared with
   * `run_python` so a script can read the same attachments read_attachment can.
   */
  attachmentScope?: AttachmentScope
  /**
   * Builds the attachment tools for this conversation when it has uploaded
   * attachments. Absent means none are offered, and the prompt omits the section.
   */
  attachmentTools?: () => Promise<AgentTool[]>
  /**
   * The Code Mode sandbox for this turn (self-host supplies the QuickJS host).
   * Absent means `codemode` is not offered at all — never a fallback to eval.
   */
  codemode?: CodemodeHost | null
  /**
   * Optional run trace (src/runtime/tracing.ts): one `chat` span per model call
   * and one `execute_tool` span per tool call, under the turn's root span.
   */
  trace?: RunTrace | null
}

export async function executeTurnPi(agentId: string, claim: Claim, events: TurnEventSink, deps: PiEngineDeps, signal?: AbortSignal): Promise<TurnOutput> {
  const modelId = claim.model
  if (!modelId) throw new ApiError(0, 'Agent config has no model', 'CONFIG_INVALID')
  const { protocol } = deps.connection
  // OpenRouter's web server tools: only when the provider really is OpenRouter
  // (and not speaking the Anthropic wire), and only when the owner's switch is on.
  const openRouter = providerIsOpenRouter(claim.provider, deps.connection.baseUrl) && protocol !== 'anthropic'
  const manager = claim.orchestrator === true
  const specialist = claim.orchestrated === true
  if (manager && specialist) throw new ApiError(0, 'Conflicting orchestration roles', 'CONFIG_INVALID')
  const webTools = manager ? 'delegated' : openRouter ? (claim.web_tools_enabled === true ? 'enabled' : 'off') : 'unsupported'
  const mcpStartedAt = Date.now()
  const mcpEnabled = !manager && shouldConnectMcp(claim)
  const mcp = mcpEnabled ? await deps.connectMcp(agentId, signal) : null
  logDebug({
    event: 'run.stage',
    run_id: claim.run_id,
    stage: 'mcp_preflight',
    duration_ms: Date.now() - mcpStartedAt,
    enabled: mcpEnabled,
  })

  const skills = withAnalysisSkills(parseSkills(manager ? undefined : claim.skills), mcp?.tools ?? [])
  const skillsIndex = renderSkillsIndex(skills)
  // Two-level system prompt: platform capabilities first, then the owner's
  // instruction last (recency + ownership). Without platform_prompt (older
  // backends) the assembly is unchanged: task_prompt + skills index.
  // Composed after the tool list so the Code Mode guidance appears only when
  // this turn really offers `codemode`.
  let systemPrompt = ''
  // Permanent runtime tools are part of the turn whether or not MCP is
  // connected; `splitTurnTools` decides what is offered now. Management tools stay
  // parent-only (the sub-agent sees the parent's base tools but not `spawn_subagent`,
  // one level deep, and not the tools that mutate a standing task). The two paid
  // tools are neither: they are *locked*, created with this run's request seam and
  // offered only once the skill the backend sent is loaded. The claim's lane decides
  // whether this turn may change a monitoring or follow-up task. The data tools
  // (monitors, follow-ups) execute over this run's own MCP
  // client, whose token carries the run binding, so the backend validates the
  // operation instead of the Worker proxying it.
  // One evidence ledger per turn: every MCP result lands in it as it is returned,
  // and the monitoring tool checks an observation against it, so a value the model
  // reasoned to cannot be stored as one a tool measured.
  const evidence = new ToolEvidenceLedger()
  // A scheduled occurrence (cron, or "run now" on a schedule) is the one kind of
  // turn that may finish with no chat report. The backend accepts a silent
  // report for exactly those run sources, so the tool is offered on the same two
  // values and nowhere else: an older backend sends no run_source and the tool is
  // simply not offered.
  const scheduledRun = claim.run_source === 'cloudflare_cron' || claim.run_source === 'manual'
  const manageBots = manager && (deps.manageBots === true || claim.manage_bots === true)
    && turnWritesAllowed(claim.lane) && !scheduledRun
  const botState: BotTurnState = { delegated: false }
  // A backend turn has no live bot directory: a create/update/delete in this turn
  // syncs a turn-local copy so the new bot is delegatable in the same turn.
  const turnDirectory = manageBots && deps.manageBots !== true && !deps.liveSpecialists
    ? [...(claim.specialists ?? [])]
    : null
  const runtimeTools = manager
    ? [
        createDelegateTask(agentId, claim, deps.requestTool, {
          ...(deps.liveSpecialists ? { specialists: deps.liveSpecialists } : turnDirectory ? { specialists: async () => turnDirectory } : {}),
          state: botState,
        }),
        ...(manageBots ? createManageBots(agentId, claim, deps.requestTool, botState, {
          localConsole: deps.manageBots === true,
          ...(turnDirectory ? { directory: turnDirectory } : {}),
        }) : []),
        createSetExpressionTool(),
      ]
    : createAgentRuntimeTools({ agentId, runId: claim.run_id, request: deps.requestTool, mcp, signal, lane: claim.lane, evidence, chat: deps.chat, scheduledRun, localOnly: deps.localOnly })
  // MCP switched off for the turn: the two data tools would only answer that they
  // need an MCP connection, so hide them. A failed connection (mcpEnabled true,
  // mcp null) keeps them so the model reads the explicit error. Host extraTools
  // are appended below and never filtered.
  const internalTools = !manager && !mcpEnabled
    ? runtimeTools.filter((tool) => tool.name !== MONITOR_TOOL && tool.name !== FOLLOWUP_TOOL)
    : runtimeTools
  // Text-to-image rides the same BYOK provider; Anthropic Messages has no image
  // model, so the tool is simply not offered there.
  if (!manager && protocol !== 'anthropic') {
    internalTools.push(createImageGenerationTool({
      connection: deps.connection,
      provider: claim.provider,
      baseUrl: deps.connection.baseUrl,
      model: resolveImageModel(deps.imageModel, claim.provider, deps.connection.baseUrl),
      budget: deps.budget,
      signal,
    }))
  }
  // Web tools are parent-only, like generate_image: internal tools never reach a
  // sub-agent. Off or unsupported, they are not offered at all.
  if (webTools === 'enabled') {
    internalTools.push(...createWebTools({
      connection: deps.connection,
      provider: claim.provider,
      baseUrl: deps.connection.baseUrl,
      model: claim.model,
      budget: deps.budget,
      signal,
    }))
  }
  if (!manager && deps.extraTools?.length) {
    internalTools.push(...deps.extraTools)
  }
  const datasetTools = !manager && mcp && deps.datasets && mcp.tools.some((tool) => tool.name === EXPORT_SAMPLES_TOOL)
    ? deps.datasets({ agentId, fetchChunk: (query) => mcp.call(EXPORT_SAMPLES_TOOL, { query }) })
    : []
  internalTools.push(...datasetTools)
  // Python runs on the host's own disk, so it does not need MCP, only the
  // assets: still parent-only and never on a manager turn.
  const pythonTools = !manager && deps.python
    ? deps.python({ agentId, ...(deps.attachmentScope ? { attachmentScope: deps.attachmentScope } : {}) })
    : []
  internalTools.push(...pythonTools)
  // Read-only tools over this conversation's attachments, offered only when it has
  // any and never on a manager turn; sub-agents may use them too.
  const attachmentTools = !manager && deps.attachmentTools ? await deps.attachmentTools() : []
  internalTools.push(...attachmentTools)
  // The export is the loader's read: one chunk is far past what a model may be shown.
  const workspaceTools = mcp ? mapMcpTools(mcp, evidence).filter((tool) => tool.name !== EXPORT_SAMPLES_TOOL) : []
  const turnTools = splitTurnTools(specialist
    ? workspaceTools.filter(tool => !['run_agent', 'delegate_to_always_on_agent', 'control_always_on_delegation'].includes(tool.name))
    : workspaceTools, internalTools)
  for (const tool of attachmentTools) {
    if (ATTACHMENT_TOOL_NAMES.includes(tool.name)) turnTools.delegable.push(tool)
  }
  // A destructive call asks the owner before its effect: an MCP tool the server
  // marks destructive, or an internal monitoring/follow-up delete. Annotations
  // are untrusted hints, believed only in the safe direction (more approval,
  // never less fencing); the lane decides whether this turn may ask at all,
  // because a scheduled or background run has no owner waiting on it.
  const approvalRequiredNames = new Set(
    (mcp?.tools || [])
      .filter((tool) => tool.annotations?.destructiveHint === true)
      .map((tool) => canonicalToolName(tool.name)),
  )
  // The Code Mode section is written only when the tool really will be created:
  // a scriptable tool must survive the approval gate.
  if (specialist && deps.localOnly) approvalRequiredNames.add('write_file')
  const scriptableTools = !manager && deps.codemode ? codemodeTools(turnTools.parent, new Set(approvalRequiredNames)) : []
  systemPrompt = composeSystemPrompt({
    agentName: claim.agent_name,
    platformText: manager ? delegationInstructions(claim, !deps.localOnly && deps.localFiles, manageBots) : claim.platform_prompt,
    specialist,
    skillsIndex,
    taskText: claim.task_prompt,
    // The owner's clock, so "today" and "09:00" mean their day and their hour.
    timeZone: claim.timezone,
    webTools,
    ...(!manager && deps.localFiles ? { localFiles: true } : {}),
    ...(datasetTools.length ? { datasets: true } : {}),
    ...(pythonTools.length ? { python: true } : {}),
    ...(attachmentTools.length ? { attachments: true } : {}),
    ...(scriptableTools.length ? { codeMode: true } : {}),
    ...(!manager && !mcpEnabled ? { workspaceToolsOff: true } : {}),
  })
  // The turn's durable half. `steering` is the owner's mid-turn message (drained
  // at each boundary below), `journal` fences every tool effect so a re-dispatched
  // wake of this run resumes work instead of re-spending it.
  const steering = deps.durability?.steering ?? null
  const journal = deps.durability?.journal ?? null
  const approvalParkable = (normalizeLane(claim.lane) === INTERACTIVE_LANE || specialist) && !scheduledRun
  const approvalParked: { current: ApprovalCheckpoint | null } = { current: null }
  const approvalGate = (tool: AgentTool): AgentTool => {
    const name = canonicalToolName(tool.name)
    if (!approvalRequiredNames.has(name) && !INTERNAL_DESTRUCTIVE_ACTIONS[name]) return tool
    return {
      ...tool,
      async execute(toolCallId, params, signal, onUpdate) {
        // An internal tool asks only for its destructive action; every other action
        // runs through the normal journaled dispatch unchanged.
        if (!approvalRequired(name, params, approvalRequiredNames)) {
          return await tool.execute(toolCallId, params, signal, onUpdate)
        }
        if (approvalParked.current) {
          return approvalRefused('This turn is already waiting for the owner\'s approval for another action, so this one did not run.')
        }
        const channel = deps.durability?.approval
        if (!approvalParkable || !channel) {
          return approvalRefused('This action needs the owner\'s approval, which this run cannot request. It did not run.')
        }
        const checkpointId = await approvalCheckpointId(name, params)
        if (!checkpointId) {
          return approvalRefused('These arguments cannot be identified for an owner approval request, so this action did not run.')
        }
        const argsBytes = new TextEncoder().encode(JSON.stringify(params ?? {})).length
        if (argsBytes > MAX_APPROVAL_ARGS_BYTES) {
          return approvalRefused('These arguments are too large to ask the owner about, so this action did not run.')
        }
        // The checkpoint is written before the event leaves, with the seq the
        // event will carry: a crash after either write still finds the same
        // checkpoint on the next wake and can resume or re-ask idempotently.
        const seq = events.nextSeq
        try {
          await channel.park({ checkpoint_id: checkpointId, tool: name, call_name: tool.name, args: params, call_id: toolCallId, seq })
        } catch {
          return approvalRefused('The owner approval request could not be recorded, so this action did not run.')
        }
        let sent: { seq: number, delivered: boolean, accepted: number | null }
        try {
          sent = await events.pushAndFlush(
            'approval.requested',
            approvalEventContent({ checkpoint_id: checkpointId, tool: name, args: params }),
            signal,
            'essential',
          )
        } catch (error) {
          await channel.clear().catch(() => {})
          throw error
        }
        if (!sent.delivered || sent.seq !== seq) {
          await channel.clear().catch(() => {})
          return approvalRefused('The owner approval request could not be sent, so this action did not run.')
        }
        if (sent.accepted === 0) {
          await channel.clear().catch(() => {})
          return approvalRefused('The owner approval for this action is not confirmed, so it did not run.')
        }
        approvalParked.current = {
          checkpoint_id: checkpointId, tool: name, call_name: tool.name, args: params,
          call_id: toolCallId, seq, created_at: Date.now(),
        }
        return {
          content: [{ type: 'text', text: 'The owner must approve this action. The turn stops here and continues after their decision.' }],
          details: { approval: checkpointId },
          isError: true,
        }
      },
    }
  }
  const model = buildPiModel(claim, protocol, deps.connection.baseUrl)
  // One wrapper at the dispatch point, applied to every tool this turn can call:
  // the fence lives in one place instead of in each tool, and so does the budget
  // refusal. `agentToolText` is the text the model reads, so a replayed call
  // answers with what it answered before.
  //
  // The scope is this turn's, and this turn's only: when the model asks for two
  // independent things in one response they overlap up to `TOOL_CONCURRENCY`
  // calls, instead of one after the other. A sub-agent re-wraps its own tools
  // around a scope of its own (see createSubagentRunner): a spawn holds a slot of
  // this scope for its whole lifetime, so a child reading from it would wait for
  // the spawn that is waiting for the child.
  const configuredConcurrency = resolveToolConcurrency(deps.toolConcurrency)
  const toolConcurrency = manager ? Math.min(4, configuredConcurrency) : configuredConcurrency
  const toolScope = createToolScope(toolConcurrency)
  const dispatched = (tool: AgentTool): AgentTool =>
    approvalGate(journaledAgentTool(tool, journal, deps.durability, deps.budget, toolScope, deps.deliverImage))
  // The tools this turn may call, and the paid ones it may not: `load_skill` pushes
  // an unlocked tool into this array, and pi compares `context.tools` against the
  // transcript before every request, so the tool is offered from the next step and
  // never at step 0. One array per turn, one per spawn (see createSubagentRunner).
  const locks = new Map(turnTools.locked.map((tool): [string, AgentTool] => [tool.name, dispatched(tool)]))
  // The child wraps its own locks around its own journal entry point and scope: a
  // tool already wrapped for the parent would claim the same journal key twice and
  // take a slot of the parent's scope for its whole life.
  const lockedForSpawn = new Map(turnTools.locked.map((tool): [string, AgentTool] => [tool.name, tool]))
  // One array, and the one `load_skill` grows: a spread here would hand the loop a
  // copy and every unlock would land in a list nobody reads.
  const tools: AgentTool[] = turnTools.parent.map(dispatched)
  // Bot management writes never overlap another call in the batch, the same rule
  // the runtime's own write tools follow.
  for (const tool of tools) {
    if (MANAGE_BOTS_TOOLS.includes(tool.name)) tool.executionMode = 'sequential' as const
  }
  // The names the model was offered for the request in flight. It is taken at the
  // same boundary the loop reads `tools` at, which is what makes "from the next step"
  // a fact: pi resolves a call against the live array, so a tool pushed by
  // `load_skill` during the batch would otherwise resolve in the same response.
  const offered = { names: new Set<string>() }
  withSkillUnlocks(tools, { skills, unlocks: SKILL_UNLOCKS, locked: locks })
  // The sub-agent is one journaled effect too: its inner loop is not journaled
  // call by call, so its result is what makes a replay unnecessary.
  if (!manager && !specialist) tools.push(...createSpawnSubagentTool({
    runTask: createSubagentRunner({
      systemPrompt,
      // The child's calls are the parent's calls: the same journal, the same run
      // namespace, the same fence. A re-dispatched spawn whose task text changed
      // publishes a new effect key for the spawn itself, so without this a nested
      // write the earlier attempt may already have made would run a second time.
      // Internal tools stay out — `splitTurnTools` never delegates them — and the
      // paid ones are delegated per spawn, by the skill the child loads itself.
      tools: turnTools.delegable.filter((tool) => !approvalRequiredNames.has(canonicalToolName(tool.name))),
      wrapTool: (tool) => journaledAgentTool(tool, journal, deps.durability, deps.budget, createToolScope(toolConcurrency)),
      skills,
      unlocks: SKILL_UNLOCKS,
      locks: lockedForSpawn,
      model,
      connection: deps.connection,
      budget: deps.budget,
      runId: claim.run_id,
      signal,
    }),
  }).map(dispatched))

  // Code Mode: one journaled effect whose script calls the turn's own tools. The
  // scriptable tools are the parent's, minus the ones that need the owner's
  // approval, the paid ones and the control tools (see `codemodeTools`). Each
  // inner call is wrapped the way a sub-agent wraps its own tools: the same
  // journal, and scopes of the script's own — this outer call holds a slot of
  // the turn's scope until the script finishes, so inner calls cannot take one.
  // Sequential tools share one slot across the script; reads keep their overlap.
  if (scriptableTools.length) {
    // Writes inside a script share one sequential slot across the whole script —
    // not one scope per wrapped tool, or two `write_file` calls under `Promise.all`
    // would overlap and lose each other's data. Reads keep their own overlap.
    const sequentialScope = createToolScope(1)
    const concurrentScope = createToolScope(toolConcurrency)
    tools.push(dispatched(createCodemodeTool({
      host: deps.codemode!,
      tools: scriptableTools,
      wrapTool: (tool) => journaledAgentTool(
        tool, journal, deps.durability, deps.budget,
        isSequentialTool(tool) ? sequentialScope : concurrentScope,
      ),
    })))
  }

  // pi messages carry timestamps; history roles filter to user/assistant turns
  // only. Assistant turns are
  // reconstructed as full AssistantMessage records (pi's Message union has no
  // bare {role, content} assistant shape); zeroed usage + stopReason 'stop'
  // keep them valid while the provider adapters only serialize their text.
  const now = Date.now()
  const assistantRow = (text: string): Message => ({
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: protocol === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
    provider: String(claim.provider || '') || 'custom',
    model: claim.model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: now,
  })
  const history: Message[] = (claim.history || [])
    .filter((item) => item.role === 'user' || item.role === 'assistant')
    .map((item): Message =>
      item.role === 'user'
        ? { role: 'user', content: item.content || '', timestamp: now }
        : assistantRow(item.content || ''),
    )
  // The newest stored row is a message nobody answered: that turn failed or was
  // stopped. Bare, it reads as part of this request, and a model acts on it when
  // the owner only said "hi". The gap is stated where the reply would have been.
  const lastRow = claim.history?.at(-1)
  if (
    normalizeLane(claim.lane) === INTERACTIVE_LANE && !scheduledRun && !specialist
    && claim.run_source !== 'continuation'
    && lastRow?.role === 'user' && !String(lastRow.content || '').startsWith(SUMMARY_BLOCK_HEADER)
  ) history.push(assistantRow(UNANSWERED_TURN_TEXT))
  const promptMessage: SystemMessage = { role: 'system', content: systemPrompt, timestamp: Date.now() }
  const messageImages = deps.messageImages ?? []
  const userText = claim.message?.content || ''
  const userMessage: UserMessage = {
    role: 'user',
    content: messageImages.length
      ? [
          { type: 'text' as const, text: userText },
          ...messageImages.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.media_type })),
        ]
      : userText,
    timestamp: Date.now(),
  }

  // The loop has no turn-limit option; MAX_STEPS is enforced via finishTurn.
  // Non-finite/invalid values fail closed to a single bounded turn instead of
  // an unbounded loop.
  const maxSteps = Number.isFinite(deps.maxSteps) && deps.maxSteps >= 1 ? Math.floor(deps.maxSteps) : 1
  let assistantTurns = 0
  let toolLoopHit = false
  let finalContent = ''
  // The most recent assistant text, whatever ended the turn: a step that runs out
  // of subrequests still has something to show the owner.
  let lastAssistantText = ''
  let finalAssistant: AssistantMessage | undefined
  // One tool-less closing answer after the step budget or repeated failures, and
  // consecutive failures per model-facing tool name.
  let finalAnswerRequested = false
  let finalAnswerServed = false
  let finishWithoutReport = false
  const consecutiveToolErrors = new Map<string, number>()

  const steeringMode = queueMode(deps.steeringMode)
  const followUpMode = queueMode(deps.followUpMode)

  const config: AgentLoopConfig = {
    model,
    // Transcript messages are already LLM-compatible pi Messages; pass the
    // standard roles through unchanged.
    convertToLlm: (messages) =>
      messages.filter(
        (message) =>
          message.role === 'system' || message.role === 'user' || message.role === 'assistant' || message.role === 'toolResult',
      ),
    toolExecution: 'parallel',
    // The request is bounded here, at pi's own per-request hook, with the same
    // bounding function and context budget every step uses.
    // `transformContext` sees the AgentMessage transcript; the bounding works on the
    // rows it describes, and the loop's own transcript stays untouched.
    transformContext: (messages) => Promise.resolve(
      boundTranscriptMessages(messages as Message[], { maxTokens: deps.connection.contextMaxTokens }) as typeof messages,
    ),
    // The offered set is taken at the last boundary before the request, so it is
    // exactly what the model could see at this step.
    prepareRequest: ({ context }) => {
      offered.names = new Set((context.tools ?? []).map((tool) => tool.name))
    },
    // The one request after the tool loop ends (step budget or repeated failures)
    // carries no tools and the closing instruction, so the model answers instead
    // of ending the turn with another tool call and no text. Dropping the
    // executable tools also makes the loop declare the removal in the transcript,
    // so the provider sees no tools on that request.
    prepareNextTurn: (turn) => {
      if (!finalAnswerRequested || finalAnswerServed) return undefined
      return {
        context: { ...turn.context, tools: [] },
        messages: [{ role: 'user', content: FINAL_ANSWER_INSTRUCTION, timestamp: Date.now() }],
      }
    },
    // ... and a call outside that set never runs. A tool the model unlocked in this
    // same response is offered from the next step; nothing ran, so repeating it at
    // the next boundary costs nothing.
    beforeToolCall: async ({ toolCall }) =>
      offered.names.has(toolCall.name) ? undefined : { block: true, reason: sameStepUnlockText(publicToolName(toolCall.name)) },
    // The steer inbox, drained at the loop's own boundary: before the first
    // request, and after each turn's tool calls. Oldest first, so the owner's
    // corrections arrive in the order they were sent, and never twice — an item
    // leaves the object when it is drained here.
    getSteeringMessages: async () => {
      const accepted = await drainSteering(steering, claim.run_id, steeringMode)
      return accepted.map((item): UserMessage => ({ role: 'user', content: item.content, timestamp: Date.now() }))
    },
    // The last chance before the run stops: a steer accepted while the final answer
    // was streaming is answered in this same run instead of being dropped at
    // intake close and re-queued by the backend as a turn of its own. In
    // `one-at-a-time` mode the inbox hands over the oldest item and keeps the rest
    // for the boundary this one opens.
    getFollowUpMessages: async () => {
      if (assistantTurns >= maxSteps) return []
      const accepted = await drainSteering(steering, claim.run_id, followUpMode)
      return accepted.map((item): UserMessage => ({ role: 'user', content: item.content, timestamp: Date.now() }))
    },
    finishTurn: async (turn) => {
      // A call that asked for owner approval ends the loop here: the checkpoint
      // and the event are already durable, and no further model step belongs to
      // an effect nobody has approved yet.
      if (approvalParked.current) {
        await journal?.recordProgress(assistantTurns)
        await closeSteering(steering, claim.run_id)
        return { action: 'end' }
      }
      assistantTurns++
      const message = turn.message as AssistantMessage
      finalAssistant = message
      const usedTools = message.content.some((block) => block.type === 'toolCall')
      const text = contentText(message.content)
      if (text) lastAssistantText = text
      // Final-content rule: a turn that made tool calls resets the final output
      // to ''; a tool-less turn's text becomes it.
      if (usedTools) {
        finalContent = ''
      } else if (text) {
        finalContent = text
      }
      // The model declared the scheduled check has nothing to report: end the
      // loop here instead of asking it for a closing text, and report the run
      // silent so no chat message is stored. Only a result the tool actually
      // produced counts: a refused or unpayable call answers something else,
      // and a check that could not run is not an all-clear.
      const silentFinished = scheduledRun && (turn.toolResults || []).some((result) =>
        String(result.toolName || '') === FINISH_WITHOUT_REPORT_TOOL &&
        result.isError !== true &&
        (result.content || []).some((block) => block.type === 'text' && block.text === FINISH_WITHOUT_REPORT_TEXT))
      if (silentFinished) {
        finishWithoutReport = true
        await journal?.recordProgress(assistantTurns)
        await closeSteering(steering, claim.run_id)
        return { action: 'end' }
      }
      if (finalAnswerRequested) {
        // The one tool-less closing answer has been written.
        finalAnswerServed = true
        await journal?.recordProgress(assistantTurns)
        await closeSteering(steering, claim.run_id)
        return { action: 'end' }
      }
      for (const result of turn.toolResults || []) {
        const name = String(result.toolName || '')
        if (!name) continue
        if (result.isError) {
          consecutiveToolErrors.set(name, (consecutiveToolErrors.get(name) || 0) + 1)
        } else {
          consecutiveToolErrors.delete(name)
        }
      }
      const repeatedFailure = [...consecutiveToolErrors.values()].some((count) => count >= MAX_CONSECUTIVE_TOOL_ERRORS)
      // Durable progress: a wake re-dispatched after a crash can say how far this
      // run actually got, instead of guessing from an empty transcript.
      await journal?.recordProgress(assistantTurns)
      const stepsSpent = assistantTurns >= maxSteps
      const pollingSpent = manager && !deps.budget.allows('bestEffort')
      if (usedTools && (stepsSpent || repeatedFailure || pollingSpent)) {
        // The step budget is used up, or one tool kept failing: one last answer
        // without tools is still owed (prepareNextTurn strips them), instead of
        // ending the turn with a tool call and no reply text.
        toolLoopHit = stepsSpent
        finalAnswerRequested = true
        return { action: 'continue' }
      }
      if (stepsSpent) {
        // The guard only ended this turn when the loop still wanted another
        // one (a tool call); a tool-less final turn ends it either way.
        toolLoopHit = usedTools
        // The last safe boundary: no further request will be made for this run,
        // so intake closes with this decision instead of accepting an input no
        // boundary can read. An item accepted but never drained stays in the
        // object for the thread's next turn.
        await closeSteering(steering, claim.run_id)
        return { action: 'end' }
      }
    },
  }

  const eventSink = mapAgentEvents(events, maxSteps, tools, signal, () => approvalParked.current?.call_id ?? undefined, deps.trace ?? null, modelId)
  // Per-step model memoisation: the run's cached replies load once at turn start
  // and every live reply joins the same in-memory map, so a re-dispatch replays
  // the steps its earlier attempt completed instead of paying for them again.
  // A cache that cannot be loaded is simply off — it must never fail a turn.
  const modelCacheChannel = deps.durability?.modelCache ?? null
  const cachedSteps = new Map<string, AssistantMessage>()
  let modelCache: ModelStepReplay | null = null
  if (modelCacheChannel) {
    try {
      const stored = await modelCacheChannel.load()
      for (const step of Array.isArray(stored) ? stored : []) {
        if (step && typeof step.digest === 'string' && step.digest && step.message) cachedSteps.set(step.digest, step.message)
      }
      modelCache = {
        lookup: (digest: string) => cachedSteps.get(digest),
        record: async (digest: string, message: AssistantMessage) => {
          if (!cacheableModelMessage(message)) return
          cachedSteps.set(digest, message)
          try {
            await modelCacheChannel.record(digest, message)
          } catch {
            // Best effort: the step happened; a memo write failure is a cache
            // miss on the next attempt, never a failed turn.
          }
        },
      }
    } catch {
      modelCache = null
      cachedSteps.clear()
    }
  }
  const streamFn = createStreamFn({
    budget: deps.budget,
    connection: deps.connection,
    signal,
    runId: claim.run_id,
    modelCache,
  })
  const resume = deps.approvalResume ?? null
  // The prompt belongs at the FRONT of the transcript, not after the history: the
  // request is bounded on leading system rows (runtime/context-budget), so a prompt
  // behind an older turn is one a long thread can drop. Order: [system, ...history, user].
  if (resume) {
    // An approved re-dispatch continues the parked turn: the approved call runs
    // with the exact arguments the owner decided on (journaled like any other
    // effect), its result joins the transcript as that same call, and the loop
    // continues from it instead of asking the model to choose again.
    const baseTool = [...turnTools.parent, ...turnTools.locked].find(
      (tool) => tool.name === resume.call_name || canonicalToolName(tool.name) === resume.tool,
    )
    if (!baseTool) throw new Error(`The approved tool ${resume.call_name} is not available in this turn`)
    const callStarted = Date.now()
    const result = await runTool(baseTool, journal, deps.durability, {
      toolCallId: resume.call_id, params: resume.args, signal, onUpdate: undefined,
    }, deps.deliverImage)
    deps.trace?.recordToolCall({
      name: publicToolName(canonicalToolName(baseTool.name)),
      callId: resume.call_id,
      startedAt: callStarted,
      durationMs: Date.now() - callStarted,
      isError: result.isError === true,
    })
    const resultText = agentToolText(result)
    await events.pushAndFlush('tool.result', JSON.stringify({
      id: resume.call_id,
      name: publicToolName(canonicalToolName(baseTool.name)),
      duration_ms: Date.now() - callStarted,
      ...(result.isError ? { error: resultText } : { summary: summarize(resultText) }),
    }), signal)
    const assistantToolCall: AssistantMessage = {
      role: 'assistant',
      content: [{
        type: 'toolCall',
        id: resume.call_id,
        name: resume.call_name,
        arguments: (resume.args && typeof resume.args === 'object' ? resume.args : {}) as JsonObject,
      }],
      api: protocol === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
      provider: String(claim.provider || '') || 'custom',
      model: claim.model,
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: now,
    }
    const toolResultMessage: ToolResultMessage = {
      role: 'toolResult',
      toolCallId: resume.call_id,
      toolName: resume.call_name,
      content: result.content,
      details: result.details,
      isError: result.isError === true,
      timestamp: Date.now(),
    }
    await runAgentLoopContinue(
      { messages: [promptMessage, ...history, userMessage, assistantToolCall, toolResultMessage], tools },
      config,
      eventSink,
      signal,
      streamFn,
    )
  } else {
    await runAgentLoop(
      [userMessage],
      { messages: [promptMessage, ...history], tools },
      config,
      eventSink,
      signal,
      streamFn,
    )
  }

  if (approvalParked.current) {
    return { content: '', toolLoopHit: false, approvalParked: true }
  }

  if (finishWithoutReport) {
    await events.flush('bestEffort', signal)
    return { content: '', toolLoopHit, silent: true }
  }

  if (finalAssistant && (finalAssistant.stopReason === 'error' || finalAssistant.stopReason === 'aborted')) {
    // The next step could not be paid for: end the turn with the text it already
    // produced, so the run reports a cut-short answer instead of dying with none.
    if (isBudgetStop(finalAssistant)) {
      return { content: finalContent || lastAssistantText, toolLoopHit: false, budgetExhausted: true }
    }
    throw turnFailure(finalAssistant)
  }
  await events.flush('bestEffort', signal)
  // If the closing answer came back empty, the earlier text is still better
  // than no reply at all.
  return { content: finalAnswerRequested ? (finalContent || lastAssistantText) : finalContent, toolLoopHit }
}

/** True when a tool must not overlap another call: pi's mode or the runtime's write list. */
function isSequentialTool(tool: AgentTool): boolean {
  return tool.executionMode === 'sequential' || SEQUENTIAL_TOOLS.has(canonicalToolName(tool.name))
}

/**
 * The dispatch wrapper: pi calls this instead of the tool itself, so every tool
 * call in this turn is one journaled effect. The object decides what may happen
 * (execute / answer from the journal / resend a settled paid call / refuse), and
 * this wrapper only carries that answer to the model.
 *
 * Both policies are asked per call, so the rule stays one source of truth outside
 * the engine: the paid tools carry an idempotency key while a monitor write does
 * not, and the same monitor tool reads and writes through one name.
 */
function journaledAgentTool(
  tool: AgentTool,
  journal: ToolJournal | null,
  durability: TurnDurability | null | undefined,
  budget: SubrequestBudget,
  scope: ToolScope,
  deliverImage?: (image: MessageImage) => Promise<{ file_id: string } | null>,
): AgentTool {
  return {
    ...tool,
    async execute(toolCallId, params, signal, onUpdate) {
      // A slot instead of the whole batch at once: independent calls still overlap
      // (which is the point), and a burst of ten of them does not become ten
      // simultaneous provider/MCP/paid requests.
      return await scope.run(async () => {
        // No subrequest left means no tool can run. The model is told so and answers
        // with what it already has; nothing is invented and nothing is recorded,
        // because nothing was attempted. Asked inside the slot, so a call that
        // waited while its siblings spent the allowance reads the result instead of
        // starting work nobody can pay for.
        if (!budget.allows(tool.name === DELEGATE_TASK ? 'bestEffort' : 'essential')) return budgetSpentToolResult()
        try {
          return await runTool(tool, journal, durability, { toolCallId, params, signal, onUpdate }, deliverImage)
        } catch (error) {
          // A tool whose own request ran into the limit did not complete either: the
          // model reads the limit, not a tool failure it could retry.
          if (isSubrequestBudgetSpent(error)) return budgetSpentToolResult()
          throw error
        }
      })
    },
  }
}

/** One tool call, fenced by the run journal and answered the way the model reads it. */
async function runTool(
  tool: AgentTool,
  journal: ToolJournal | null,
  durability: TurnDurability | null | undefined,
  call: { toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate: Parameters<AgentTool['execute']>[3] },
  deliverImage?: (image: MessageImage) => Promise<{ file_id: string } | null>,
): Promise<AgentToolResult<any>> {
  // The tool's own result is kept, not just its text: a tool that declares
  // `outputSchema` must keep its `structuredContent`, and a UI that renders
  // `details` must not lose them to the journal.
  const produced: Array<AgentToolResult<any>> = []
  // The name the model called may be an alias of the tool's identity; both
  // engines journal the internal id, so the replay key, the effect class and a
  // run journaled before the alias existed all address the same record.
  const name = canonicalToolName(tool.name)
  const outcome = await journalToolCall(journal, {
    call_id: call.toolCallId,
    tool: name,
    // The journal's own refusals name the call too, and they must name the one the
    // model can call back: `name` is its identity, not its name.
    public_tool: publicToolName(name),
    args: call.params,
    // A tool that declares its own replay policy is believed first: the
    // policy travels with the effect it describes.
    replay_safe: tool.replay === 'safe' || durability?.replaySafe(name) === true,
    effect: durability?.effect(name, call.params) || 'write',
    // A stopped call's outcome is unknown, not failed, so the intent stays.
    signal: call.signal,
  }, async () => {
    const result = await tool.execute(call.toolCallId, call.params, call.signal, call.onUpdate)
    produced.push(result)
    // A tool that produced pictures (generate_image, an MCP snapshot) also
    // delivers them to the owner: each image becomes a chat-storage file and an
    // `image` event, and the model reads one line saying it was attached.
    const notes: string[] = []
    if (result.isError !== true) {
      for (const image of toolImageBlocks(result)) {
        let note = `[image: ${image.mimeType}]`
        if (deliverImage) {
          const saved = await deliverImage({ data: image.data, media_type: image.mimeType }).catch(() => null)
          if (saved?.file_id) note = `[image: ${image.mimeType} attached to the reply]`
        }
        notes.push(note)
      }
    }
    const text = agentToolText(result)
    let finalText = text
    if (notes.length) finalText = text ? `${text}\n${notes.join('\n')}` : notes.join('\n')
    return { text: finalText, is_error: result.isError === true }
  })
  const isError = outcome.kind === 'blocked' ? true : outcome.is_error === true
  const executed = produced[0]
  const journalDetails = outcome.kind === 'cached' && outcome.truncated
    ? { journal: outcome.kind, truncated: true }
    : { journal: outcome.kind }
  return {
    // A refusal and a replay are text the model reads too, and the journal builds
    // them from the call's identity: an internal id leaves here as its alias.
    content: [{ type: 'text', text: publicToolText(outcome.text) }],
    details: executed?.details ?? journalDetails,
    ...(executed?.structuredContent === undefined ? {} : { structuredContent: executed.structuredContent }),
    ...(isError ? { isError: true } : {}),
  }
}

/** What the model reads instead of a tool result the invocation cannot pay for. */
function budgetSpentToolResult(): AgentToolResult<any> {
  return { content: [{ type: 'text', text: SUBREQUEST_BUDGET_SPENT_TEXT }], details: { budget: 'spent' } }
}

/** The image content blocks of one tool result, in order. */
function toolImageBlocks(result: unknown): Array<{ data: string, mimeType: string }> {
  const content = (result as AgentToolResult<unknown> | undefined)?.content
  if (!Array.isArray(content)) return []
  const images: Array<{ data: string, mimeType: string }> = []
  for (const block of content) {
    const candidate = block as { type?: unknown, data?: unknown, mimeType?: unknown }
    if (candidate?.type === 'image' && typeof candidate.data === 'string' && typeof candidate.mimeType === 'string') {
      images.push({ data: candidate.data, mimeType: candidate.mimeType })
    }
  }
  return images
}

/** What the model reads when an action needs an approval this run cannot request. */
function approvalRefused(text: string): AgentToolResult<any> {
  return { content: [{ type: 'text', text }], details: { approval: 'refused' }, isError: true }
}

/** The next assistant step could not be paid: this invocation is out of subrequests. */
function isBudgetStop(message: AssistantMessage): boolean {
  return message.stopReason === 'error' && (message.diagnostics || []).some((item) =>
    item.type === 'model_request_failed' && isRecord(item.details) && item.details.errorCode === SUBREQUEST_BUDGET_ERROR_CODE)
}

/**
 * pi AgentEvent -> runtime EventStream events (contracts/runtime-contract.json v2).
 *
 * Two mapping rules are the whole point of this function:
 *   - a loop step is the library's own turn, so `turn_start` / `turn_end` become
 *     `step.start` / `step.end` with a 1-based counter; and
 *   - `tool_execution_end` already arrives in COMPLETION order, and that order is
 *     what the wire carries. The model still reads the tool results in the order
 *     it asked for them — the loop appends them to the transcript that way
 *     (AGENTS invariant 6).
 */
function mapAgentEvents(
  events: TurnEventSink,
  maxSteps: number,
  tools: readonly AgentTool[],
  signal?: AbortSignal,
  parkedCallId?: () => string | undefined,
  trace: RunTrace | null = null,
  modelId = '',
): AgentEventSink {
  // One reasoning block per model call: the dashboard places it on the timeline
  // by the offset recorded when it started, so the text travels with the stop.
  let thinkingStartedAt = 0
  let thinkingText = ''
  // When the current model request opened (the loop's turn_start), so its span
  // duration is the whole request and not only the streamed answer.
  let turnStartedAt = 0
  // Output window of the current model call, for the usage event's
  // tokens/second. It opens at the model's first output of any kind (reasoning,
  // answer text or tool-call arguments) and closes at message_end, because the
  // provider's completion count covers all three: a window over the answer text
  // alone divides a whole call's tokens by a fraction of its time (a 300 ms
  // window over 342 tokens) and a tool-call-only step has no window at all.
  let answerStartedAt = 0
  const markOutput = () => { if (!answerStartedAt) answerStartedAt = Date.now() }
  // The model request this turn is answering: `turn_start` opens it.
  let step = 0
  let startedAt = new Map<string, number>()
  // Running tools report what they are doing, throttled to a readable event rate.
  const progress = createToolProgress(async (id, name, text) => {
    await events.pushAndFlush('tool.progress', JSON.stringify({ id, name, text }), signal)
  })
  return async (event) => {
    if (event.type === 'turn_start') {
      step += 1
      turnStartedAt = Date.now()
      await events.pushAndFlush('step.start', JSON.stringify({ step, max_steps: maxSteps }), signal)
      return
    }
    if (event.type === 'turn_end') {
      // A parked turn stops on its approval checkpoint: nothing is emitted after
      // approval.requested, so its seq stays the highest the run has used and a
      // resumed invocation continues cleanly above it.
      if (parkedCallId?.()) return
      const message = event.message as AssistantMessage
      const toolCalls = message.role === 'assistant'
        ? message.content.filter((block) => block.type === 'toolCall').length
        : 0
      await events.pushAndFlush('step.end', JSON.stringify({ step, tool_calls: toolCalls }), signal)
      return
    }
    if (event.type === 'agent_start') {
      startedAt = new Map()
      return
    }
    if (event.type === 'agent_end') {
      // The loop's own closing event: one line for the runtime's logs, with what
      // the whole turn cost. The wire contract has no run-summary event (each
      // model answer already sent its own `usage`).
      const usage = totalUsage(event.messages)
      logDebug({
        event: 'run.stage', stage: 'engine_summary', engine: 'pi',
        steps: step, prompt_tokens: usage.input, completion_tokens: usage.output,
      })
      return
    }
    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent
      if (update.type === 'text_delta' || update.type === 'thinking_start'
        || update.type === 'thinking_delta' || update.type === 'toolcall_delta') {
        markOutput()
      }
      if (update.type === 'text_delta') {
        await events.pushDelta(update.delta, signal)
        return
      }
      if (update.type === 'thinking_start') {
        thinkingStartedAt = Date.now()
        thinkingText = ''
        await events.pushAndFlush('thinking.start', '', signal)
        return
      }
      if (update.type === 'thinking_delta') {
        if (thinkingText.length < THINKING_TEXT_LIMIT) thinkingText += update.delta
        await events.pushThinkingDelta(update.delta, signal)
        return
      }
      if (update.type === 'thinking_end') {
        const duration = thinkingStartedAt > 0 ? Date.now() - thinkingStartedAt : 0
        thinkingStartedAt = 0
        await events.pushAndFlush(
          'thinking.stop',
          JSON.stringify({ duration_ms: duration, content: thinkingText.slice(0, THINKING_TEXT_LIMIT) }),
          signal,
        )
        thinkingText = ''
        return
      }
      if (update.type === 'toolcall_delta') {
        // The arguments as the model is still writing them: the block carries the
        // id and name the call will be announced with.
        const block = update.partial.content[update.contentIndex]
        if (!block || block.type !== 'toolCall' || !update.delta) return
        await events.pushToolCallDelta(
          JSON.stringify({ id: block.id, name: publicToolName(block.name), arguments_delta: update.delta }),
          signal,
        )
        return
      }
      return
    }
    if (event.type === 'message_end') {
      const message = event.message
      if (message.role !== 'assistant') return
      const usage = message.usage
      const endedAt = Date.now()
      const spanStart = turnStartedAt || endedAt
      turnStartedAt = endedAt
      trace?.recordModelCall({
        model: modelId,
        startedAt: spanStart,
        durationMs: Math.max(0, endedAt - spanStart),
        inputTokens: usage?.input || 0,
        outputTokens: usage?.output || 0,
        finishReason: message.stopReason,
      })
      // A provider that reports no counts leaves this at zero: better no
      // tokens/second than a made-up one.
      if (!usage || (!usage.input && !usage.output)) return
      const duration = answerStartedAt > 0 ? Date.now() - answerStartedAt : 0
      answerStartedAt = 0
      await events.pushAndFlush('usage', JSON.stringify({
        prompt_tokens: usage.input,
        completion_tokens: usage.output,
        duration_ms: duration,
      }), signal)
      return
    }
    if (event.type === 'tool_execution_start') {
      // args are already parsed argument objects (pi normalizes them).
      startedAt.set(event.toolCallId, Date.now())
      await events.pushAndFlush('tool.call', JSON.stringify({
        id: event.toolCallId,
        name: publicToolName(event.toolName),
        arguments: event.args,
        step,
      }), signal)
      return
    }
    if (event.type === 'tool_execution_update') {
      // `onUpdate` from the tool: the MCP server's own progress notification or
      // the sub-agent's current activity, as the latest text of this call.
      const partial = event.partialResult
      const text = partial && Array.isArray(partial.content)
        ? partial.content.map((item: { type?: string, text?: string }) => item?.type === 'text' ? item.text || '' : '').join(' ').trim()
        : ''
      await progress.update(event.toolCallId, publicToolName(event.toolName), text)
      return
    }
    if (event.type === 'tool_execution_end') {
      const name = publicToolName(event.toolName)
      await progress.finish(event.toolCallId, name)
      const started = startedAt.get(event.toolCallId)
      startedAt.delete(event.toolCallId)
      let duration = 0
      if (typeof event.durationMs === 'number') duration = event.durationMs
      else if (started) duration = Math.max(0, Date.now() - started)
      trace?.recordToolCall({
        name,
        callId: event.toolCallId,
        startedAt: started ?? Date.now() - duration,
        durationMs: duration,
        isError: event.isError === true,
      })
      // The call that parked the turn asked for owner approval: the
      // approval.requested event is its outcome, not a failed tool.result.
      if (parkedCallId?.() === event.toolCallId) return
      let text = agentToolText(event.result)
      // The loop's own "not found" result for a name it could not resolve: the
      // refusal sentence, carried into the transcript the model reads next.
      const refusal = event.isError && !signal?.aborted ? unresolvedToolText(event.toolName, tools) : undefined
      if (refusal !== undefined) {
        event.result.content = [{ type: 'text', text: refusal }]
        text = refusal
      }
      await events.pushAndFlush(
        'tool.result',
        JSON.stringify({
          id: event.toolCallId,
          name,
          duration_ms: duration,
          ...(event.isError ? { error: text } : { summary: summarize(text) }),
        }),
        signal,
      )
    }
  }
}

/** Prompt + completion tokens over every assistant answer of one run. */
function totalUsage(messages: Array<{ role?: string, usage?: { input?: number, output?: number } }>): { input: number, output: number } {
  let input = 0
  let output = 0
  for (const message of messages) {
    if (message?.role !== 'assistant' || !message.usage) continue
    input += Number(message.usage.input || 0) || 0
    output += Number(message.usage.output || 0) || 0
  }
  return { input, output }
}

/**
 * Rebuild the error behind the stashed diagnostic. The StreamFn cannot
 * throw (pi contract), so it stashes ApiError status + code on the assistant
 * message as a diagnostic; plain failures (e.g. network errors) come back as
 * generic Errors -> runTurn reports WORKER_ERROR, same as today.
 */
function turnFailure(message: AssistantMessage): Error {
  const text = message.errorMessage || 'Model provider request failed'
  const diagnostic = message.diagnostics?.find((item) => item.type === 'model_request_failed')
  const rawDetails = diagnostic?.details
  const details = isRecord(rawDetails) ? rawDetails : undefined
  const status = typeof details?.status === 'number' ? details.status : undefined
  const errorCode = typeof details?.errorCode === 'string' ? details.errorCode : undefined
  if (status !== undefined) {
    return new ApiError(status, text, errorCode || 'MODEL_REQUEST_FAILED')
  }
  return new Error(text)
}

/** A pi Model built from the claim; cost/context fields are unknown to the Worker, so they are zeroed. */
function buildPiModel(claim: Claim, protocol: ModelProtocol, baseUrl: string): Model<Api> {
  return {
    id: claim.model,
    name: claim.model,
    api: protocol === 'anthropic' ? 'anthropic-messages' : 'openai-completions',
    provider: String(claim.provider || '') || 'custom',
    baseUrl,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 0,
    maxTokens: 0,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
