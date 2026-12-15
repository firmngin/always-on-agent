/**
 * pi-core turn engine.
 *
 * executeTurnPi() mirrors the builtin executeTurn signature/behavior
 * (agentId, claim, events -> final content + whether MAX_STEPS ended it) but
 * runs pi's agent loop
 * (runAgentLoop from @earendil-works/pi-agent-core) with:
 *   - context   : the task prompt (with the skills index appended) in front of
 *                 the claim history (user/assistant turns) + the user message as
 *                 the new prompt — the same order the builtin engine builds
 *   - tools     : MCP tools mapped to pi AgentTool[] + the permanent runtime tools
 *                 (Clairic, Jev, monitoring) + the load_skill builtin
 *   - model     : a pi Model built from the claim (id/provider/protocol)
 *   - StreamFn  : the template adapter in ./stream-fn.ts (BYOK provider key)
 *   - toolExecution: "sequential" (MCP over HTTP)
 *   - no steering/queue/follow-up hooks (always [])
 *   - max steps enforced through finishTurn { action: "end" } after
 *     MAX_STEPS assistant turns, matching the builtin step loop
 *
 * Event contract (UNCHANGED payload shapes/names):
 *   assistant text delta  -> 'delta'        (raw text chunk, batched flush)
 *   reasoning             -> 'thinking.start' | 'thinking.delta' (raw chunk) |
 *                            'thinking.stop' JSON {duration_ms, content}
 *   tool call             -> 'tool.call'    JSON {name, arguments}
 *   tool result           -> 'tool.result'  JSON {name, summary} | {name, error}
 *   one model answer      -> 'usage'        JSON {prompt_tokens, completion_tokens, duration_ms}
 *   aborts/model errors   -> thrown so runTurn emits 'error' + finishRun failed
 * Final content: the last assistant turn's text when it made no tool calls,
 * otherwise '' — identical to the builtin engine's step loop.
 *
 * Two seams the durable half of a turn hangs on:
 *   - `getSteeringMessages` drains the Durable Object's steer inbox, so an input
 *     the owner sent mid-turn is in front of the model at the next boundary,
 *     oldest first. pi calls this before the first request too, which is what
 *     delivers a steer accepted after a previous attempt of this run ended.
 *   - every parent tool is wrapped once, at dispatch, so its intent is journaled
 *     before the effect and an effect whose outcome was never recorded is refused
 *     instead of repeated. The sub-agent's tools are wrapped by the same dispatch,
 *     so a nested call is fenced by this run too, not only the spawn that made it.
 */

import {
  runAgentLoop,
  type AgentEventSink,
  type AgentLoopConfig,
  type AgentTool,
  type AgentToolResult,
} from '@earendil-works/pi-agent-core'
import {
  contentText,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type SystemMessage,
  type UserMessage,
} from '@earendil-works/pi-ai'
import type { Claim, EventStream, McpClient } from '../index'
import { shouldConnectMcp, type TurnOutput } from '../runtime/turn'
import {
  isSubrequestBudgetSpent,
  SUBREQUEST_BUDGET_ERROR_CODE,
  SUBREQUEST_BUDGET_SPENT_TEXT,
  type SubrequestBudget,
} from '../runtime/subrequest-budget'
import { ApiError, createStreamFn, type ModelConnection, type ModelProtocol } from './stream-fn'
import { composeSystemPrompt } from './prompt'
import { mapMcpTools, summarize } from './tools'
import { parseSkills, renderSkillsIndex, withSkillUnlocks } from './skills'
import { createSpawnSubagentTool, createSubagentRunner } from './subagent'
import { agentToolText, canonicalToolName, createAgentRuntimeTools, publicToolName, publicToolText, sameStepUnlockText, SKILL_UNLOCKS, splitTurnTools, type RuntimeToolRequest } from './agent-tools'
import type { AgentChatStore } from '../runtime/recall'
import { ToolEvidenceLedger } from '../runtime/tool-evidence'
import { journalToolCall, type ToolJournal } from '../runtime/tool-journal'
import { closeSteering, drainSteering, type TurnDurability } from '../runtime/turn-durability'
import { createToolScope, resolveToolConcurrency, type ToolScope } from '../runtime/tool-scope'

// Reasoning text is forwarded for the dashboard timeline, but it never earns a
// bigger event payload than this. Both engines emit the same block shape, so the
// builtin one reads the same limit.
export const THINKING_TEXT_LIMIT = 8000

export interface PiEngineDeps {
  connection: ModelConnection
  /** The template's MCP token exchange + client connect (src/index.ts). One client per run. */
  connectMcp(agentId: string, signal?: AbortSignal): Promise<McpClient | null>
  /** One authenticated runtime tool request for this run (src/index.ts): the paid tools. */
  requestTool: RuntimeToolRequest
  /** MAX_STEPS, resolved by the caller with the same expression the builtin engine uses. */
  maxSteps: number
  /** The invocation's subrequest budget: every provider request is charged to it. */
  budget: SubrequestBudget
  /** `TOOL_CONCURRENCY`: tool calls this turn may run at once. Defaults to 4. */
  toolConcurrency?: number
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
}

export async function executeTurnPi(agentId: string, claim: Claim, events: EventStream, deps: PiEngineDeps, signal?: AbortSignal): Promise<TurnOutput> {
  const modelId = claim.model
  if (!modelId) throw new ApiError(0, 'Agent config has no model', 'CONFIG_INVALID')
  const { protocol } = deps.connection
  const mcpStartedAt = Date.now()
  const mcpEnabled = shouldConnectMcp(claim)
  const mcp = mcpEnabled ? await deps.connectMcp(agentId, signal) : null
  console.log({
    event: 'run.stage',
    run_id: claim.run_id,
    stage: 'mcp_preflight',
    duration_ms: Date.now() - mcpStartedAt,
    enabled: mcpEnabled,
  })

  const skills = parseSkills(claim.skills)
  const skillsIndex = renderSkillsIndex(skills)
  // Two-level system prompt: platform capabilities first, then the owner's
  // instruction last (recency + ownership). Without platform_prompt (older
  // backends) the assembly is unchanged: task_prompt + skills index.
  const systemPrompt = composeSystemPrompt({
    agentName: claim.agent_name,
    platformText: claim.platform_prompt,
    skillsIndex,
    taskText: claim.task_prompt,
    // The owner's clock, so "today" and "09:00" mean their day and their hour.
    timeZone: claim.timezone,
  })
  // Permanent runtime tools are part of the turn whether or not MCP is
  // connected; `splitTurnTools` decides what is offered now. Management tools stay
  // parent-only (the sub-agent sees the parent's base tools but not `spawn_subagent`,
  // one level deep, and not the tools that mutate a standing task). The two paid
  // tools are neither: they are *locked*, created with this run's request seam and
  // offered only once the skill the backend sent is loaded. The claim's lane decides
  // whether this turn may change a monitoring or follow-up task, exactly as the
  // builtin engine decides it, so both engines offer the same actions for the same
  // run. The data tools (monitors, follow-ups) execute over this run's own MCP
  // client, whose token carries the run binding, so the backend validates the
  // operation instead of the Worker proxying it.
  // One evidence ledger per turn: every MCP result lands in it as it is returned,
  // and the monitoring tool checks an observation against it, so a value the model
  // reasoned to cannot be stored as one a tool measured.
  const evidence = new ToolEvidenceLedger()
  const turnTools = splitTurnTools(
    mcp ? mapMcpTools(mcp, evidence) : [],
    createAgentRuntimeTools({ agentId, runId: claim.run_id, request: deps.requestTool, mcp, signal, lane: claim.lane, evidence, chat: deps.chat }),
  )
  // The turn's durable half. `steering` is the owner's mid-turn message (drained
  // at each boundary below), `journal` fences every tool effect so a re-dispatched
  // wake of this run resumes work instead of re-spending it.
  const steering = deps.durability?.steering ?? null
  const journal = deps.durability?.journal ?? null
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
  const toolScope = createToolScope(resolveToolConcurrency(deps.toolConcurrency))
  const toolConcurrency = resolveToolConcurrency(deps.toolConcurrency)
  const dispatched = (tool: AgentTool): AgentTool => journaledAgentTool(tool, journal, deps.durability, deps.budget, toolScope)
  // The tools this turn may call, and the paid ones it may not: `load_skill` pushes
  // an unlocked tool into this array, and pi compares `context.tools` against the
  // transcript before every request, so the tool is offered from the next step and
  // never at step 0. One array per turn, one per spawn (see createSubagentRunner).
  const locks = new Map(turnTools.locked.map((tool): [string, AgentTool] => [tool.name, dispatched(tool)]))
  // One array, and the one `load_skill` grows: a spread here would hand the loop a
  // copy and every unlock would land in a list nobody reads.
  const tools: AgentTool[] = turnTools.parent.map(dispatched)
  // The names the model was offered for the request in flight. It is taken at the
  // same boundary the loop reads `tools` at, which is what makes "from the next step"
  // a fact: pi resolves a call against the live array, so a tool pushed by
  // `load_skill` during the batch would otherwise resolve in the same response.
  const offered = { names: new Set<string>() }
  withSkillUnlocks(tools, { skills, unlocks: SKILL_UNLOCKS, locked: locks })
  // The sub-agent is one journaled effect too: its inner loop is not journaled
  // call by call, so its result is what makes a replay unnecessary.
  tools.push(...createSpawnSubagentTool({
    runTask: createSubagentRunner({
      systemPrompt,
      // The child's calls are the parent's calls: the same journal, the same run
      // namespace, the same fence. A re-dispatched spawn whose task text changed
      // publishes a new effect key for the spawn itself, so without this a nested
      // write the earlier attempt may already have made would run a second time.
      // Internal tools stay out — `splitTurnTools` never delegates them — and the
      // paid ones are delegated per spawn, by the skill the child loads itself.
      tools: turnTools.delegable,
      wrapTool: (tool) => journaledAgentTool(tool, journal, deps.durability, deps.budget, createToolScope(toolConcurrency)),
      skills,
      unlocks: SKILL_UNLOCKS,
      locks,
      model,
      connection: deps.connection,
      budget: deps.budget,
      runId: claim.run_id,
      signal,
    }),
  }).map(dispatched))

  // pi messages carry timestamps; history roles are filtered exactly like the
  // builtin engine's history filter (user/assistant only). Assistant turns are
  // reconstructed as full AssistantMessage records (pi's Message union has no
  // bare {role, content} assistant shape); zeroed usage + stopReason 'stop'
  // keep them valid while the provider adapters only serialize their text.
  const now = Date.now()
  const history: Message[] = (claim.history || [])
    .filter((item) => item.role === 'user' || item.role === 'assistant')
    .map((item): Message =>
      item.role === 'user'
        ? { role: 'user', content: item.content || '', timestamp: now }
        : {
            role: 'assistant',
            content: [{ type: 'text', text: item.content || '' }],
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
          },
    )
  const promptMessage: SystemMessage = { role: 'system', content: systemPrompt, timestamp: Date.now() }
  const userMessage: UserMessage = { role: 'user', content: claim.message?.content || '', timestamp: Date.now() }

  // The loop has no turn-limit option; MAX_STEPS is enforced via finishTurn.
  // Non-finite/invalid values fail closed to a single bounded turn instead of
  // an unbounded loop (the builtin's NaN case runs zero steps).
  const maxSteps = Number.isFinite(deps.maxSteps) && deps.maxSteps >= 1 ? Math.floor(deps.maxSteps) : 1
  let assistantTurns = 0
  let toolLoopHit = false
  let finalContent = ''
  // The most recent assistant text, whatever ended the turn: a step that runs out
  // of subrequests still has something to show the owner.
  let lastAssistantText = ''
  let finalAssistant: AssistantMessage | undefined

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
    // The offered set is taken at the last boundary before the request, so it is
    // exactly what the model could see: the same rule as the builtin engine's
    // per-step snapshot.
    prepareRequest: () => {
      offered.names = new Set(tools.map((tool) => tool.name))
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
      const accepted = await drainSteering(steering, claim.run_id)
      return accepted.map((item): UserMessage => ({ role: 'user', content: item.content, timestamp: Date.now() }))
    },
    getFollowUpMessages: async () => [],
    finishTurn: async (turn) => {
      assistantTurns++
      const message = turn.message as AssistantMessage
      finalAssistant = message
      const usedTools = message.content.some((block) => block.type === 'toolCall')
      const text = contentText(message.content)
      if (text) lastAssistantText = text
      // Same final-content rule as the builtin step loop: a turn that made
      // tool calls resets the final output to ''; a tool-less turn's text
      // becomes it.
      if (usedTools) {
        finalContent = ''
      } else if (text) {
        finalContent = text
      }
      // Durable progress: a wake re-dispatched after a crash can say how far this
      // run actually got, instead of guessing from an empty transcript.
      await journal?.recordProgress(assistantTurns)
      if (assistantTurns >= maxSteps) {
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

  // The prompt belongs at the FRONT of the transcript, not after the history: the
  // request is bounded on leading system rows (runtime/context-budget), so a prompt
  // behind an older turn is one a long thread can drop. Same order as the builtin
  // engine's [system, ...history, user].
  await runAgentLoop(
    [userMessage],
    { messages: [promptMessage, ...history], tools },
    config,
    mapAgentEvents(events, signal),
    signal,
    createStreamFn({
      budget: deps.budget,
      connection: deps.connection,
      signal,
      runId: claim.run_id,
    }),
  )

  if (finalAssistant && (finalAssistant.stopReason === 'error' || finalAssistant.stopReason === 'aborted')) {
    // The next step could not be paid for: end the turn with the text it already
    // produced, so the run reports a cut-short answer instead of dying with none.
    if (isBudgetStop(finalAssistant)) {
      return { content: finalContent || lastAssistantText, toolLoopHit: false, budgetExhausted: true }
    }
    throw turnFailure(finalAssistant)
  }
  await events.flush('bestEffort', signal)
  return { content: finalContent, toolLoopHit }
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
        if (!budget.allows('essential')) return budgetSpentToolResult()
        try {
          return await runTool(tool, journal, durability, { toolCallId, params, signal, onUpdate })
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
    return { text: agentToolText(result), is_error: result.isError === true }
  })
  const isError = outcome.kind === 'blocked' ? true : outcome.is_error === true
  const executed = produced[0]
  return {
    // A refusal and a replay are text the model reads too, and the journal builds
    // them from the call's identity: an internal id leaves here as its alias.
    content: [{ type: 'text', text: publicToolText(outcome.text) }],
    details: executed?.details ?? { journal: outcome.kind },
    ...(executed?.structuredContent === undefined ? {} : { structuredContent: executed.structuredContent }),
    ...(isError ? { isError: true } : {}),
  }
}

/** What the model reads instead of a tool result the invocation cannot pay for. */
function budgetSpentToolResult(): AgentToolResult<any> {
  return { content: [{ type: 'text', text: SUBREQUEST_BUDGET_SPENT_TEXT }], details: { budget: 'spent' } }
}

/** The next assistant step could not be paid: this invocation is out of subrequests. */
function isBudgetStop(message: AssistantMessage): boolean {
  return message.stopReason === 'error' && (message.diagnostics || []).some((item) =>
    item.type === 'model_request_failed' && isRecord(item.details) && item.details.errorCode === SUBREQUEST_BUDGET_ERROR_CODE)
}

/** pi AgentEvent -> runtime EventStream events, with unchanged payload shapes and names. */
function mapAgentEvents(events: EventStream, signal?: AbortSignal): AgentEventSink {
  // One reasoning block per model call: the dashboard places it on the timeline
  // by the offset recorded when it started, so the text travels with the stop.
  let thinkingStartedAt = 0
  let thinkingText = ''
  // Answer window of the current model call, for the usage event's tokens/second.
  let answerStartedAt = 0
  // Tool calls are announced in source order and now RUN concurrently, so their
  // ends arrive in completion order. The model asked in one order and a trace has
  // to be reproducible, so a result is held until every earlier call has ended and
  // is then emitted in the order the assistant message declared.
  const announced: string[] = []
  const ended = new Map<string, { name: string, text: string, isError: boolean }>()
  const flushToolResults = async (): Promise<void> => {
    while (announced.length) {
      const id = announced[0]
      const done = ended.get(id)
      if (!done) return
      announced.shift()
      ended.delete(id)
      await events.pushAndFlush(
        'tool.result',
        done.isError
          ? JSON.stringify({ name: done.name, error: done.text })
          : JSON.stringify({ name: done.name, summary: summarize(done.text) }),
        signal,
      )
    }
  }
  return async (event) => {
    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent
      if (update.type === 'text_delta') {
        if (!answerStartedAt) answerStartedAt = Date.now()
        await events.pushDelta(update.delta, signal)
        return
      }
      if (update.type === 'thinking_start') {
        thinkingStartedAt = Date.now()
        thinkingText = ''
        // Reasoning lands before the answer, so the window opens after it ends.
        answerStartedAt = 0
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
      }
      return
    }
    if (event.type === 'message_end') {
      const message = event.message
      if (message.role !== 'assistant') return
      const usage = message.usage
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
      announced.push(event.toolCallId)
      await events.pushAndFlush('tool.call', JSON.stringify({ name: event.toolName, arguments: event.args }), signal)
      return
    }
    if (event.type === 'tool_execution_end') {
      ended.set(event.toolCallId, { name: event.toolName, text: agentToolText(event.result), isError: event.isError })
      await flushToolResults()
    }
  }
}

/**
 * Rebuild the error the builtin engine would have thrown. The StreamFn cannot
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
