/**
 * Firmngin data-agent runtime for Cloudflare Workers.
 *
 * The Worker is owned and deployed by the Firmngin user (BYOK): ONE deployment
 * executes EVERY worker-mode agent of the workspace. The backend pushes one
 * signed POST /v1/wake per queued turn; the Worker claims it, runs it against
 * any OpenAI-compatible model endpoint with the user's own provider key,
 * streams tool calls and deltas back to Firmngin, and reports the final result.
 * There is no cron trigger and no inbox polling: nothing here runs unsolicited.
 *
 * Turn engine: the default engine runs pi's agent core from the pinned
 * official packages (`@earendil-works/pi-agent-core` / `pi-ai` / `pi-schema`
 * 1.5.2, MIT): runAgentLoop with tool calling, MCP tools mapped to pi
 * AgentTool[], and skills (progressive disclosure via a load_skill tool). The
 * Adapter layer lives in src/pi/.
 * Set AGENT_ENGINE="builtin" to fall back to the previous hand-rolled loop
 * (kept intact below as executeTurnBuiltin). Both engines parse the same claim
 * skills, render the same skills index and offer the same `load_skill`, because a
 * skill is also the switch for a paid tool (see SKILL_UNLOCKS in src/pi/agent-tools.ts).
 *
 * Capacity is per execution lane: the backend assigns interactive vs background
 * from the run source, and each lane has its own pool, so a background analysis
 * never holds a chat slot.
 * The per-isolate overlap guard is best-effort; backend CAS claims remain the
 * authority against duplicate execution across isolates.
 *
 * Subrequests are budgeted per invocation (src/runtime/subrequest-budget.ts):
 * each `/v1/wake` request and each `POST /v1/schedules` push creates its own
 * budget for its own lifetime, so overlapping invocations on one isolate never
 * share, reset or poison a counter. Inside one invocation UI event batches and retries are
 * coalesced and cut first, essential work (claims, model steps, MCP, polls)
 * keeps a headroom, and every claimed run reserves its own terminal report
 * BEFORE the claim, so one long streamed answer — or three concurrent ones —
 * can no longer outspend the report that ends a run. The budget assumes the
 * Workers Free floor (50) unless SUBREQUEST_BUDGET raises it.
 *
 * Firmngin never sees the model provider key and never executes the agent.
 * Agents are created in the Firmngin dashboard — the Worker picks them up
 * automatically; nothing here is per-agent and no redeploy is needed.
 *
 * Durable Objects (plan v1.2 §2.1, §6.1, §9.3): one named SQLite object per
 * agent (`w:{workspace_id}:a:{agent_id}`, see src/durable/agent.ts) owns that
 * agent's recurring schedules through the Cloudflare Agents Lifecycle +
 * Scheduler. The object only turns a fired schedule into an idempotent enqueue
 * call to Firmngin; chat streaming and model inference stay here on the Worker.
 * The scheduler is always the Durable Object: the cron hour-bucket fallback is
 * gone, so one logical task never has two schedulers. The backend pushes a
 * changed schedule set to `POST /v1/schedules`, and the Worker syncs exactly the
 * agents that signed push names.
 *
 * Deploy: the Firmngin dashboard "Deploy to Cloudflare" button (this repo), or
 * `npx wrangler deploy` after filling in wrangler.toml and the two secrets:
 *   WORKER_TOKEN   - the workspace Worker token (fng_aow_...)
 *   PROVIDER_MODEL_API_KEY - the model provider key (never sent to Firmngin)
 *
 * Steering (v2.7.0): `POST /v1/steer` is the backend's stateless relay of a
 * message the owner sends while a turn is running. Nothing about it is stored
 * on the Firmngin side, so the agent's Durable Object holds the only ordered
 * copy (src/runtime/steer-inbox.ts) and the turn drains it at a model boundary —
 * only for the run that accepted it. The same object keeps the run journal
 * (src/runtime/tool-journal.ts) that makes a re-dispatched wake resume work
 * instead of re-spending it, and refuses effects whose intent it could not
 * record. Contract and risks: docs/steer-and-durability.md.
 * The backend -> Worker signing key (wake and schedule push) needs no separate
 * secret: unless a legacy WAKE_SECRET is set explicitly, it is derived from
 * WORKER_TOKEN with a domain-separated HMAC-SHA-256 (src/runtime/wake-auth.ts).
 * Realtime wake is opted into with the plain WORKER_BASE_URL var.
 *
 * URL_BACKEND is a plain var holding the production API base URL. A development
 * deployment overrides it at runtime through ENVIRONMENT="development" plus
 * URL_BACKEND_DEV, so no private tunnel URL is ever committed to this repo.
 */

import {
  ApiError,
  deployedProvider,
  modelConnection,
  type ModelConnection,
  callModel,
  resolveModelApiKey,
  sseDataLines,
  type ChatMessage,
  type ModelTurnResult,
  type Role,
} from './pi/stream-fn'
import { handleChatStorage } from './runtime/chat-storage'
import { landingHTML } from './landing'
import { composeSystemPrompt } from './pi/prompt'
import { createLoadSkillTool, parseSkills, renderSkillsIndex } from './pi/skills'
import { safeJson, summarize, type McpTool } from './pi/tools'
import { agentToolText, canonicalToolName, CLAIRIC_TOOL, createAgentRuntimeTools, FOLLOWUP_TOOL, isSequentialTool, JEV_TOOL, mcpToolErrorText, MONITOR_TOOL, notOfferedText, publicToolName, publicToolText, RECALL_TOOL, RESUME_TOOL, sameStepUnlockText, SKILL_UNLOCKS, splitTurnTools, toModelTools, withoutInternalNames, type ToolResponse } from './pi/agent-tools'
import { executeTurnPi, THINKING_TEXT_LIMIT, type PiEngineDeps } from './pi/engine'
import { isPlaceholderToken, resolveBackendUrl, trimSlash, DEFAULT_BACKEND_URL } from './runtime/endpoints'
import { logRuntimeTrace, runtimeTrace, traceRegistration, type RuntimeTrace } from './runtime/diagnostics'
import { configureLogLevel, logDebug, logThrottled, logWarn } from './runtime/log'
import { compactionConfig, prepareTurnHistory } from './runtime/compaction'
import { boundProviderMessages } from './runtime/context-budget'
import { normalizeLane } from './runtime/turn'
import { ToolEvidenceLedger } from './runtime/tool-evidence'
import type { AgentChatStore } from './runtime/recall'
import {
  classifyRunReport,
  FINAL_ANSWER_INSTRUCTION,
  isCancelAcknowledgement,
  MAX_CONSECUTIVE_TOOL_ERRORS,
  RunCancelledByUserError,
  shouldCompleteWake,
  shouldConnectMcp,
  shouldFlushFirstDelta,
  BACKGROUND_LANE,
  INTERACTIVE_LANE,
  type RunReportOutcome,
  type TerminalRunReport,
  type TurnOutput,
} from './runtime/turn'
import { toTerminalReport, type PendingRunReport } from './runtime/pending-report'
import { parseSteerRequest, STEER_BODY_LIMIT_BYTES, steerAccepted, steerRefused } from './runtime/steer'
import type { SteerAcceptResult } from './runtime/steer-inbox'
import { ToolJournal, journalToolCall, type EffectClass, type JournalSink } from './runtime/tool-journal'
import { createToolScope, resolveToolConcurrency } from './runtime/tool-scope'
import { closeSteering, drainSteering, queueMode, type SteeringChannel, type TurnDurability } from './runtime/turn-durability'
import { createToolProgress } from './runtime/tool-progress'
import { deriveWakeSigningKey, isUuid, verifyWakeSignature, WakeAuthError, type WakeAuthBinding } from './runtime/wake-auth'
import { classifyRuntimeRoute, resolveWakeCallbackUrl, type ResolvedWakeCallback } from './runtime/wake-route'
import { readBoundedRequestBody, RequestBodyTooLargeError } from './runtime/bounded-body'
import {
  createSubrequestBudget,
  fetchWithBudget,
  isSubrequestBudgetSpent,
  isSubrequestLimitError,
  shouldFlushEventBatch,
  subrequestBudgetCutShortMessage,
  SubrequestBudgetExhaustedError,
  SUBREQUEST_BUDGET_ERROR_CODE,
  SUBREQUEST_BUDGET_SPENT_TEXT,
  REPORT_ATTEMPTS_PER_RUN,
  type RunTerminalReservation,
  type SubrequestBudget,
  type SubrequestCharge,
  type SubrequestTier,
} from './runtime/subrequest-budget'
import { scheduleSyncOwnsAgent } from './runtime/schedule-ownership'
import { cleanConversationTitle, shouldNameConversation, TITLE_INSTRUCTION, titleInput } from './runtime/title'
import { durableObjectName, type DesiredSchedule, type WorkspaceAgent as WorkspaceAgentType } from './durable/agent'

// Durable Object class: one named SQLite object per agent (plan v1.2 §2.1).
export { WorkspaceAgent } from './durable/agent'
export { shouldConnectMcp, shouldFlushFirstDelta, turnBatchCapacity, planLaneBatches, normalizeLane } from './runtime/turn'
export { shouldNameConversation, cleanConversationTitle } from './runtime/title'

export interface Env {
  CHAT_DB?: D1Database
  CHAT_FILES?: R2Bucket
  URL_BACKEND: string
  /** "development" | "production". Unset means production. */
  ENVIRONMENT?: string
  /** Dev-only backend override. Ignored unless ENVIRONMENT is development. */
  URL_BACKEND_DEV?: string
  WORKER_TOKEN: string
  /** Preferred provider key name. A deploy writes a placeholder until the user pastes a key. */
  PROVIDER_MODEL_API_KEY?: string
  /** Legacy provider key name, still read so older deployments keep working. */
  MODEL_API_KEY?: string
  /**
   * Legacy override: an explicitly configured backend -> Worker HMAC key.
   * Existing deployments keep using it; when unset the runtime derives one
   * from WORKER_TOKEN instead.
   */
  WAKE_SECRET?: string
  /** Preferred: this Worker's public HTTPS origin, e.g. https://worker.example.com. */
  WORKER_BASE_URL?: string
  /** Legacy: the full public HTTPS route ending in /v1/wake. */
  WAKE_CALLBACK_URL?: string
  /**
   * Set by the self-hosted runner when the process dials the backend instead of
   * being called by it (`agent-selfhost/src/connector.ts`). No public URL exists
   * in that mode, so this flag is what makes the wake gate configured; a
   * Cloudflare deployment never sets it.
   */
  WAKE_OUTBOUND?: string
  MODEL_PROVIDER?: string
  MODEL_BASE_URL?: string
  /** Output cap for providers that require it (Anthropic Messages). */
  MODEL_MAX_TOKENS?: string
  MAX_STEPS?: string
  /** Turns that may stream at once in the chat lane (default 2, clamped 1..16). */
  MAX_INTERACTIVE_TURNS?: string
  /** Turns that may stream at once in the background lane (default 2, clamped 1..16). */
  MAX_BACKGROUND_TURNS?: string
  /**
   * Turn engine: "pi" (default) runs the pinned pi agent core; "builtin"
   * runs the previous hand-rolled loop. Any other value falls back to "pi".
   */
  AGENT_ENGINE?: string
  /** Tool calls of one step that may run at once (`runtime/tool-scope.ts`). */
  TOOL_CONCURRENCY?: string
  /**
   * "one-at-a-time" (default) | "all": how many queued steers one model boundary
   * delivers. `one-at-a-time` hands over the oldest and leaves the rest in the
   * Durable Object's inbox for the following boundaries (pi's own `steeringMode`).
   */
  STEERING_MODE?: string
  /**
   * "one-at-a-time" (default) | "all": the same choice for the drain that runs
   * once the turn would otherwise stop (pi's `followUpMode`).
   */
  FOLLOWUP_MODE?: string
  /** Named SQLite Durable Object per agent (`WorkspaceAgent`). */
  WORKSPACE_AGENT?: DurableObjectNamespace<WorkspaceAgentType>
  /**
   * Subrequests per invocation this deployment may raise. Mirrors the account's
   * `[limits] subrequests` (50 on Workers Free, 10,000 on Paid). Unset means the
   * Free-plan floor, so the runtime never assumes a paid plan.
   */
  SUBREQUEST_BUDGET?: string
  /**
   * Auto-compaction of a long chat thread: "off" disables it, anything else (or
   * unset) keeps it on. The summary is stored in CHAT_DB, so an unbound database
   * leaves it inert instead of failing a turn.
   */
  AUTO_COMPACT?: string
  /** Estimated context tokens above which older turns are summarized (default 12000). */
  COMPACT_THRESHOLD_TOKENS?: string
  /** Estimated tokens of the newest turns kept verbatim (default 3000). */
  COMPACT_RESERVE_TOKENS?: string
  /**
   * Chat turns a claim carries (the backend's `dataAgentHistoryWindow`, default
   * 20). A window this full is summarized even when it is small, so short turns
   * never slide out of context uncovered.
   */
  COMPACT_WINDOW_TURNS?: string
  /** Tokens one provider request may carry, mid-run tool output included (default 24000). */
  CONTEXT_MAX_TOKENS?: string
  /** debug | info (default) | warn | error | off. Debug carries per-run diagnostics and successful heartbeat chatter. */
  LOG_LEVEL?: string
}

// Exported for the outbound connector, which reports it when it dials the
// backend: the socket's `hello` is the same pairing payload the HTTP handshake
// sends, so both transports must name the same runtime.
export const WORKER_VERSION = 'firmngin-data-agent-worker/2.7.0'

// Firmngin enforces a per-run deadline of ~5 minutes; finish reporting before
// it so the run's terminal state always comes from the Worker itself.
const TURN_TIMEOUT_MS = 4 * 60_000
// Bounds cost when turns overlap on one isolate; the BE CAS claim still
// prevents double execution, this only caps spend.
//
// Capacity is per lane, not per isolate. The backend assigns the lane from the
// run source (interactive chat vs scheduled/manual/analysis), so a background
// analysis can never occupy a chat slot. Before lanes, one streaming analysis
// left a single slot for every chat turn on the isolate.
const MAX_CONCURRENT_TURNS = 2
// Background work gets two slots: a delegated turn used to wait behind whatever
// cron/analysis run was already in flight.
const MAX_BACKGROUND_TURNS = 2
// Turns that may run at the same time in one invocation; they share its
// subrequest budget, so each one's best-effort share is derived from this and
// every claimed run reserves its own terminal headroom before the claim.
const TURN_SLOTS = MAX_CONCURRENT_TURNS + MAX_BACKGROUND_TURNS
// Buffered events are bounded: past this, the oldest deltas are dropped so a
// long answer cannot grow the isolate's memory while events are deferred.
const EVENT_PENDING_LIMIT = 256

// Per-invocation configuration captured from the env binding; module-scope so
// every helper reads it without threading the env object through each call.
let apiUrl = ''
let warnedDefaultBackend = false
let workerToken = ''
let maxStepsEnv = ''
// Capacity knobs. Heavy deployments raise these together with SUBREQUEST_BUDGET;
// the defaults keep a Free-plan deployment inside its limits.
let maxInteractiveTurnsEnv = ''
let maxBackgroundTurnsEnv = ''
// TOOL_CONCURRENCY: how many of one step's independent tool calls may overlap.
let toolConcurrencyEnv = ''
// STEERING_MODE / FOLLOWUP_MODE: how many queued inputs one drain delivers.
let steeringModeEnv = ''
let followUpModeEnv = ''
// "pi" (default) | "builtin": which turn engine runs claimed turns.
let agentEngine: 'pi' | 'builtin' = 'pi'
// The current invocation's env binding: the Durable Object namespace is only
// reachable through it, so it is captured by applyEnv().
let runtimeEnv: Env | null = null

// Overlap guards shared by every invocation on this isolate: the lane counters
// hold turns in flight for the spend cap.
const activeTurnsByLane: Record<string, number> = {
  [INTERACTIVE_LANE]: 0,
  [BACKGROUND_LANE]: 0,
}

/** Parses a positive integer env value, clamped to a sane range. */
function intEnv(raw: string, fallback: number, min: number, max: number): number {
  const parsed = Math.floor(Number(String(raw || '').trim()))
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(max, Math.max(min, parsed))
}

/** Lane capacity: chat keeps its own pool, background work gets a smaller one. */
function laneTurnCap(lane?: string | null): number {
  return normalizeLane(lane) === BACKGROUND_LANE
    ? intEnv(maxBackgroundTurnsEnv, MAX_BACKGROUND_TURNS, 1, 16)
    : intEnv(maxInteractiveTurnsEnv, MAX_CONCURRENT_TURNS, 1, 16)
}

function tryReserveTurn(lane?: string | null): boolean {
  const key = normalizeLane(lane)
  const active = activeTurnsByLane[key] || 0
  if (active >= laneTurnCap(key)) return false
  activeTurnsByLane[key] = active + 1
  return true
}

function releaseTurn(lane?: string | null): void {
  const key = normalizeLane(lane)
  activeTurnsByLane[key] = Math.max(0, (activeTurnsByLane[key] || 0) - 1)
}

interface WakePayload {
  event_id: string
  deployment_id: string
  workspace_id: string
  agent_id: string
  run_id: string
  message_id: number
  /** Backend-assigned execution lane (interactive|background). */
  lane?: string
}

export interface Claim {
  message: { id: number, content: string, created_at?: string }
  run_id: string
  conversation_id: string
  /**
   * The backend's newest turns, oldest first. `id` is the row's own
   * `agent_messages.id`: compaction anchors its summary on it, because two turns
   * can read the same and still be different messages.
   */
  history: Array<{ role: string, content: string, id?: number | string }>
  /** Backend-assigned execution lane. The slot was reserved for this lane. */
  lane?: string
  // Snapshot accepted with the run; the Worker must not read the mutable
  // agent config for these values. platform_prompt is the platform-level
  // system prompt (capabilities, tool policy) owned by Firmngin; the owner's
  // task_prompt is assembled below it.
  task_prompt: string
  platform_prompt?: string
  /** The owner's name for this agent, so it knows who it is. */
  agent_name?: string
  /**
   * The owner's IANA timezone (their profile, from the backend). Absent, empty or
   * unusable means UTC — and the prompt says so, rather than letting the model
   * assume the runtime's zone is the owner's.
   */
  timezone?: string
  model: string
  // Pinned deployments require a matching provider. Only legacy deployments
  // read the endpoint and protocol from the claim.
  provider?: string
  model_base_url?: string
  // "openai" | "anthropic": which wire format to speak for this agent.
  model_protocol?: string
  config_revision: number
  mcp_enabled?: boolean
  // Optional pi-style skills (agentskills.io pattern): a skills index is added
  // to the system prompt and a builtin load_skill tool serves the full content
  // on demand. Absent (older backends) -> the feature is inert.
  skills?: Array<{ name?: string, description?: string, content?: string, markdown?: string }>
}

function runtimeUrl(path: string): string {
  return `${trimSlash(apiUrl)}/api/v1/agent-runtime/worker${path}`
}

async function agentFetch(
  path: string,
  init: RequestInit,
  budget: SubrequestBudget,
  charge: SubrequestCharge = 'essential',
): Promise<Response> {
  const response = await fetchWithBudget(budget, runtimeUrl(path), {
    ...init,
    headers: {
      Authorization: `Bearer ${workerToken}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  }, charge)
  if (response.status === 401 || response.status === 403) {
    const body: any = await response.json().catch(() => ({}))
    const data = body?.data || body || {}
    throw new ApiError(
      response.status,
      data.message || data.error || `Agent runtime rejected the request (${response.status})`,
      data.error || data.error_code || '',
    )
  }
  return response
}

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error('Request aborted')
}

/** Event flushes: shared best-effort/essential batches, or the run's own terminal batch. */
export type EventFlushTier = SubrequestTier | 'terminal'

/** Buffers run events and posts them in bounded, budget-aware batches with strictly growing seq. */
export class EventStream {
  private seq = 0
  private pending: Record<string, unknown>[] = []
  private pendingBytes = 0
  private firstDeltaFlushed = false
  private lastFlushAt = Date.now()
  // Best-effort subrequests this turn may spend. Essential work comes from the
  // invocation budget, terminal work from this run's own reservation.
  private readonly bestEffortAllowance: number
  private bestEffortSpent = 0
  private bufferNoted = false
  // Set once the backend answers a flush with the owner's stop: from then on the
  // turn may not push or send anything for a run that can never accept it.
  private cancelled = false

  constructor(
    private readonly budget: SubrequestBudget,
    private readonly reservation: RunTerminalReservation,
    private readonly agentId: string,
    private readonly runId: string,
    private readonly conversationId: string,
    /** Called once when a flush learns the owner cancelled the run. */
    private readonly onCancel?: () => void,
  ) {
    this.bestEffortAllowance = budget.bestEffortAllowance(TURN_SLOTS)
  }

  get isCancelled(): boolean {
    return this.cancelled
  }

  push(type: string, content = '') {
    if (this.cancelled) return
    this.pending.push({
      run_id: this.runId,
      conversation_id: this.conversationId,
      seq: ++this.seq,
      type,
      content,
      created_at: new Date().toISOString(),
    })
    this.pendingBytes += content.length + 128
    if (this.pending.length > EVENT_PENDING_LIMIT) this.dropOldestDelta()
  }

  /** Keeps the buffer bounded: the oldest delta (UI text only) goes first. */
  private dropOldestDelta() {
    const index = this.pending.findIndex((event) => event.type === 'delta')
    const [dropped] = this.pending.splice(index === -1 ? 0 : index, 1)
    if (typeof dropped?.content === 'string') this.pendingBytes -= dropped.content.length + 128
  }

  /**
   * One POST per flush, retried once while the tier still has headroom. A failed
   * batch is re-queued instead of dropped: seq stays monotonic and the next
   * flush (or the terminal message.final/error batch) still delivers it. The
   * terminal batch spends this run's own reserved slot, never another run's.
   */
  async flush(tier: EventFlushTier = 'bestEffort', signal?: AbortSignal): Promise<void> {
    if (this.cancelled || !this.pending.length) return
    if (!this.canFlush(tier)) {
      if (!this.bufferNoted) {
        this.bufferNoted = true
        console.log({
          event: 'run.stage', run_id: this.runId, stage: 'event_budget_exhausted',
          pending: this.pending.length, reason: tier,
        })
      }
      return
    }
    const events = this.pending
    const bytes = this.pendingBytes
    this.pending = []
    this.pendingBytes = 0
    let delivered = false
    let deferred = false
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0 && !this.canFlush(tier)) break
      if (tier === 'bestEffort') this.bestEffortSpent++
      try {
        const response = await agentFetch(
          `/agents/${this.agentId}/runs/${this.runId}/events`,
          { method: 'POST', body: JSON.stringify({ events }), signal },
          this.budget,
          tier === 'terminal' ? () => this.reservation.takeTerminalEvents() : tier,
        )
        if (response.ok) {
          // The acknowledgement also carries the owner's stop. Reading it here is
          // what turns a cancel into an abort: without it the turn kept spending
          // model and tool work on a run that answers every batch with cancel.
          const body = await response.json().catch(() => null)
          if (isCancelAcknowledgement(body)) {
            this.stop()
            return
          }
          delivered = true
          break
        }
      } catch (error) {
        if (signal?.aborted) {
          this.pending = events.concat(this.pending)
          this.pendingBytes += bytes
          throw abortError(signal)
        }
        if (error instanceof SubrequestBudgetExhaustedError || isSubrequestLimitError(error)) {
          deferred = true
          break
        }
        // transient: retried below while the tier still has headroom
      }
    }
    if (delivered) {
      this.lastFlushAt = Date.now()
      return
    }
    this.pending = events.concat(this.pending)
    this.pendingBytes += bytes
    this.trimPending()
    this.lastFlushAt = Date.now()
    console.log({
      event: 'run.stage', run_id: this.runId, stage: 'event_batch_deferred',
      events: events.length, budget_exhausted: deferred || this.budget.exhausted,
    })
  }

  /**
   * The owner cancelled the run: drop the buffer, refuse further events and let
   * the turn abort its model/tool work. Called once per run.
   */
  private stop() {
    if (this.cancelled) return
    this.cancelled = true
    this.pending = []
    this.pendingBytes = 0
    this.onCancel?.()
  }

  /** Re-queued batches can pass the push-time cap, so the buffer is re-trimmed. */
  private trimPending() {
    while (this.pending.length > EVENT_PENDING_LIMIT) this.dropOldestDelta()
  }

  private canFlush(tier: EventFlushTier): boolean {
    if (tier === 'terminal') return this.reservation.terminalEventsLeft > 0
    if (tier !== 'bestEffort') return this.budget.allows(tier)
    return this.bestEffortSpent < this.bestEffortAllowance && this.budget.allows('bestEffort')
  }

  async pushAndFlush(type: string, content = '', signal?: AbortSignal, tier: EventFlushTier = 'bestEffort') {
    this.push(type, content)
    await this.flush(tier, signal)
  }

  async flushIfLarge(signal?: AbortSignal): Promise<void> {
    if (!this.pending.length) return
    if (shouldFlushEventBatch({
      events: this.pending.length,
      bytes: this.pendingBytes,
      sinceFlushMs: Date.now() - this.lastFlushAt,
      spent: this.bestEffortSpent,
      allowance: this.bestEffortAllowance,
      firstFlushed: this.firstDeltaFlushed,
    })) await this.flush('bestEffort', signal)
  }

  async pushDelta(content: string, signal?: AbortSignal): Promise<void> {
    await this.pushStreamed('delta', content, signal)
  }

  /**
   * Reasoning streams like the answer does, under its own type: the thinking
   * block fills in while the model reasons instead of arriving whole when it
   * stops. `thinking.stop` still carries the full text, so a relay that missed
   * deltas renders the block correctly.
   */
  async pushThinkingDelta(content: string, signal?: AbortSignal): Promise<void> {
    await this.pushStreamed('thinking.delta', content, signal)
  }

  /**
   * Raw JSON-argument text of a tool call while the model is still writing it.
   * Batched and flushed like `delta`: the caller hands over chunks, never bytes.
   */
  async pushToolCallDelta(content: string, signal?: AbortSignal): Promise<void> {
    await this.pushStreamed('tool.call.delta', content, signal)
  }

  private async pushStreamed(type: string, content: string, signal?: AbortSignal): Promise<void> {
    this.push(type, content)
    if (shouldFlushFirstDelta(this.firstDeltaFlushed)) {
      this.firstDeltaFlushed = true
      const startedAt = Date.now()
      await this.flush('bestEffort', signal)
      logDebug({ event: 'run.stage', run_id: this.runId, stage: 'first_delta_backend_flush', duration_ms: Date.now() - startedAt })
      return
    }
    await this.flushIfLarge(signal)
  }
}

// ---------------------------------------------------------------------------
// MCP tools (Streamable HTTP)
// ---------------------------------------------------------------------------

export class McpClient {
  private nextId = 1
  private sessionId = ''
  private availableTools: McpTool[] = []

  private constructor(
    private readonly budget: SubrequestBudget,
    private readonly url: string,
    private readonly token: string,
    private readonly signal?: AbortSignal,
  ) {}

  static async connect(budget: SubrequestBudget, url: string, token: string, signal?: AbortSignal): Promise<McpClient | null> {
    const client = new McpClient(budget, url, token, signal)
    try {
      const initialized = await client.rpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'firmngin-data-agent-worker', version: WORKER_VERSION },
      }, signal)
      if (!initialized) return null
      await client.notify('notifications/initialized', signal)
      const listed: any = await client.rpc('tools/list', {}, signal)
      client.availableTools = Array.isArray(listed?.tools) ? listed.tools : []
      return client.availableTools.length ? client : null
    } catch (error) {
      if (signal?.aborted) throw abortError(signal)
      console.error('MCP connect failed:', error instanceof Error ? error.message : error)
      return null
    }
  }

  get tools(): McpTool[] {
    return this.availableTools
  }

  /**
   * One `tools/call`. `onProgress` receives whatever the server reports while the
   * call is still running (`notifications/progress` on the answer's own SSE
   * stream), so a long tool has something to say before it answers.
   */
  async call(name: string, args: Record<string, unknown>, onProgress?: (text: string) => void): Promise<string> {
    const result: any = await this.rpc('tools/call', { name, arguments: args }, undefined, onProgress)
    if (result?.isError) {
      const text = Array.isArray(result?.content)
        ? result.content.map((item: any) => item?.text || '').join('\n')
        : ''
      // The proxy carries a backend refusal as its JSON error body; both engines
      // and the dashboard row read the human message, not the blob.
      throw new Error(mcpToolErrorText(text || `Tool ${name} failed`))
    }
    return Array.isArray(result?.content)
      ? result.content.map((item: any) => (item?.type === 'text' ? item.text : JSON.stringify(item))).join('\n')
      : JSON.stringify(result ?? {})
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined = this.signal,
    onProgress?: (text: string) => void,
  ): Promise<any> {
    const id = this.nextId++
    const payload = { jsonrpc: '2.0', id, method, params }
    const response = await fetchWithBudget(this.budget, this.url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(payload),
      signal,
    }, 'essential')
    if (!response.ok) {
      throw new Error(`MCP ${method} failed (${response.status})`)
    }
    this.sessionId = response.headers.get('mcp-session-id') || this.sessionId
    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('text/event-stream')) {
      let latest: any = null
      for await (const data of sseDataLines(response, signal)) {
        if (!data) continue
        try {
          const parsed = JSON.parse(data)
          if (parsed?.id === id) return parsed.result ?? parsed
          // A progress notification is not the answer: it is forwarded to the
          // running call and the stream keeps being read.
          if (parsed?.method === 'notifications/progress') onProgress?.(progressText(parsed.params))
          latest = parsed
        } catch {
          // keep reading the stream
        }
      }
      return latest?.result ?? null
    }
    const parsed: any = await response.json().catch(() => null)
    if (parsed?.error) throw new Error(parsed.error?.message || `MCP ${method} error`)
    return parsed?.result ?? null
  }

  private async notify(method: string, signal: AbortSignal | undefined = this.signal): Promise<void> {
    await fetchWithBudget(this.budget, this.url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: '2.0', method }),
      signal,
    }, 'essential')
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId
    return headers
  }
}

/**
 * One MCP `notifications/progress` → the line a reader sees. The server's own
 * message wins; a bare counter is rendered as `progress/total`.
 */
function progressText(params: any): string {
  const message = typeof params?.message === 'string' ? params.message.trim() : ''
  if (message) return message
  const progress = params?.progress
  if (progress === undefined || progress === null) return ''
  const total = params?.total
  return total === undefined || total === null ? String(progress) : `${progress}/${total}`
}

/** The text of a tool's own progress result, as `onUpdate` reports it. */
function partialResultText(partial: { content?: Array<{ type?: string, text?: string }> } | undefined): string {
  if (!partial || !Array.isArray(partial.content)) return ''
  return partial.content
    .map((item) => (item?.type === 'text' ? item.text || '' : ''))
    .join(' ')
    .trim()
}

async function connectMcp(agentId: string, runId: string, budget: SubrequestBudget, signal?: AbortSignal): Promise<McpClient | null> {
  try {
    // The token is minted for this run, so a monitor or follow-up write is one the
    // backend can accept: an unbound token would be refused. The client is never
    // cached across runs — a run-bound token must not act in another run.
    const response = await agentFetch(`/agents/${agentId}/mcp-token`, { method: 'POST', body: JSON.stringify({ run_id: runId }), signal }, budget)
    if (!response.ok) return null
    const payload: any = await response.json()
    const token = payload?.data || payload
    if (!token?.access_token || !token?.mcp_url) return null
    return await McpClient.connect(budget, token.mcp_url, token.access_token, signal)
  } catch (error) {
    if (signal?.aborted) throw abortError(signal)
    console.error('MCP token exchange failed:', error instanceof Error ? error.message : error)
    return null
  }
}

// ---------------------------------------------------------------------------
// Turn execution
// ---------------------------------------------------------------------------

async function claimTurn(
  budget: SubrequestBudget,
  agentId: string,
  messageId: number,
  claimToken: string,
  expectedRunId: string,
  signal?: AbortSignal,
): Promise<Claim | null> {
  const response = await agentFetch(`/agents/${agentId}/inbox/${messageId}/claim`, {
    method: 'POST',
    headers: { 'X-Claim-Token': claimToken },
    body: '{}',
    signal,
  }, budget)
  if (response.status === 404) return null
  if (response.status === 409) throw new ClaimInProgressError()
  if (!response.ok) throw new Error(`claim returned ${response.status}`)
  const payload: any = await response.json()
  const claim = payload?.data as Claim | undefined
  if (!claim?.run_id || claim.run_id !== expectedRunId) {
    throw new Error('claim run binding mismatch')
  }
  return claim
}

class ClaimInProgressError extends Error {
  constructor() {
    super('run is already claimed')
  }
}

/**
 * A finished turn: the terminal payload it reported and whether the backend
 * acknowledged it. Re-running the turn to resend an unacknowledged report would
 * duplicate paid model/tool work, so the outcome is returned instead of thrown.
 */
interface TurnResult {
  outcome: RunReportOutcome
  report: TerminalRunReport
}

/**
 * Constrains the naming call so a slow provider cannot hold the invocation
 * open after the run has already reported.
 */
const TITLE_TIMEOUT_MS = 15_000

/**
 * Names a new chat thread with the agent's own model and reports it to Firmngin.
 * Best effort: naming never fails a run, never touches the reply, and never
 * spends a run's terminal report headroom.
 */
async function nameConversation(
  budget: SubrequestBudget,
  agentId: string,
  claim: Claim,
  connection: ModelConnection,
  signal: AbortSignal | undefined,
): Promise<void> {
  const content = titleInput(claim.message?.content || '')
  if (!content || !claim.model) return
  const controller = new AbortController()
  const abortFromParent = () => controller.abort(signal?.reason || new Error('Turn finished'))
  if (signal?.aborted) abortFromParent()
  else signal?.addEventListener('abort', abortFromParent, { once: true })
  const timeout = setTimeout(() => controller.abort(new Error('Naming the thread timed out')), TITLE_TIMEOUT_MS)
  try {
    const result = await callModel(
      budget,
      claim.model,
      [{ role: 'user', content: `${TITLE_INSTRUCTION}\n\n${content}` }],
      [],
      async () => {},
      connection,
      controller.signal,
      claim.run_id,
    )
    const title = cleanConversationTitle(result.content || '')
    if (!title) return
    // Best-effort charge: the title is a label, never worth a report slot.
    //
    // Naming is a data write, so it prefers the agent's own MCP connection — the same
    // seam the monitoring tools use, and the reason the tool exists as
    // `set_conversation_title`. A deployment that runs without MCP keeps the runtime
    // endpoint, because a thread with no name is worse than a second transport.
    const mcp = shouldConnectMcp(claim) ? await connectMcp(agentId, claim.run_id, budget, controller.signal) : null
    if (mcp) {
      await mcp.call('set_conversation_title', { title })
      return
    }
    // Essential, not best effort: the label is a data write that finishes the
    // turn's work, and best effort is the tier a busy invocation drops first —
    // which is how a thread kept its placeholder name while its answer landed.
    // The runs' report reservations still bound this tier, so naming can never
    // starve a report.
    const response = await agentFetch(`/agents/${agentId}/runs/${claim.run_id}/title`, {
      method: 'POST',
      body: JSON.stringify({ title }),
      signal: controller.signal,
    }, budget, 'essential')
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`Thread title endpoint returned HTTP ${response.status}`)
    }
  } catch (error) {
    console.warn({
      event: 'run.stage', run_id: claim.run_id, stage: 'title_unavailable',
      reason: error instanceof Error ? error.message : String(error),
    })
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abortFromParent)
  }
}

/**
 * Tools whose effect is settled by an idempotency key the tool sends itself, so
 * an intent whose outcome was never recorded may be sent again instead of being
 * refused. The paid tools mint a `request_id` and the backend reserves the credit
 * for it once; a monitor write carries no such key (`agent-tools.ts`), which is
 * why an ambiguous one fails closed instead of being repeated.
 */
const REPLAY_SAFE_TOOLS: ReadonlySet<string> = new Set([CLAIRIC_TOOL, JEV_TOOL, RESUME_TOOL])

/**
 * Tools that only read. A journal that cannot be read must not break them: there
 * is no effect to fence, so refusing them would lose the answer for a bookkeeping
 * failure. Everything not named here fails closed when the fence is unavailable.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['list_devices', 'load_skill', RECALL_TOOL])

/**
 * Read-only *actions* of the tools that read and write through one name. Anything
 * else (create, update, pause, resume, delete, observe, strategy_activate) is an
 * effect and fails closed with the rest.
 */
const READ_ONLY_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  [MONITOR_TOOL]: new Set(['list', 'get', 'events', 'strategy']),
  // `runs` reads a plan's recorded runs: FOLLOWUP_READ_ACTIONS offers it on every
  // lane, so the fence has to agree that it has no effect to guard.
  [FOLLOWUP_TOOL]: new Set(['list', 'get', 'runs']),
}

/**
 * What one call may do to the world. This is the classification the journal's
 * failure policy is built on, so it is decided here, once, for both engines — and on
 * the internal id, because a name the model reads is not a contract: the paid tools
 * are offered as `data_reader` / `decision_assistant` and must still classify as paid.
 */
function effectClassFor(tool: string, args: unknown): EffectClass {
  const name = canonicalToolName(tool)
  if (REPLAY_SAFE_TOOLS.has(name)) return 'paid'
  if (READ_ONLY_TOOLS.has(name)) return 'read'
  const readActions = READ_ONLY_ACTIONS[name]
  if (!readActions || typeof args !== 'object' || args === null) return 'write'
  const action = String((args as Record<string, unknown>).action || '').trim().toLowerCase()
  return readActions.has(action) ? 'read' : 'write'
}

type WorkspaceAgentStub = DurableObjectStub<WorkspaceAgentType>

/** One turn's durable half, opened before any paid work and closed exactly once. */
interface TurnDurabilityHandle extends TurnDurability {
  /** The owner already stopped this run: it must not reach the model at all. */
  readonly cancelled: boolean
  /** Closes intake; on a stop, the thread's undelivered steers go with it. */
  finish(input: { cancelled: boolean }): Promise<void>
}

/**
 * Opens the durable half of a turn: registers this turn as its thread's steer
 * target (interactive lane only) and loads whatever an earlier attempt of the
 * same run left behind.
 *
 * Registration happens here — after the claim, before the first model request —
 * because that is the whole admission rule: a steer is accepted only for a turn
 * that is already running and still has a boundary at which it can read it.
 *
 * The handle is always returned. A Durable Object that cannot be reached (no
 * binding, no ids) yields a journal with no sink, which refuses every write and
 * paid call and lets reads through: losing the fence must never become executing
 * an effect nobody recorded, and it must not lose the answer either.
 */
async function openTurnDurability(input: {
  budget: SubrequestBudget
  workspaceId: string
  agentId: string
  claim: Claim
}): Promise<TurnDurabilityHandle> {
  const namespace = runtimeEnv?.WORKSPACE_AGENT
  const workspaceId = String(input.workspaceId || '').trim()
  const agentId = String(input.agentId || '').trim()
  const object = namespace && workspaceId && agentId
    ? namespace.getByName(durableObjectName(workspaceId, agentId)) as WorkspaceAgentStub
    : null
  const ids = { conversation_id: input.claim.conversation_id, run_id: input.claim.run_id }
  const interactive = normalizeLane(input.claim.lane) === INTERACTIVE_LANE

  let opened = false
  if (object && interactive && input.budget.take('essential')) {
    try {
      const registration = await object.openSteerTurn({
        workspace_id: workspaceId,
        agent_id: agentId,
        ...ids,
        lane: INTERACTIVE_LANE,
      })
      opened = registration?.opened === true
    } catch (error) {
      console.warn({
        event: 'run.stage', run_id: ids.run_id, stage: 'steer_intake_unavailable',
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 120),
      })
    }
  }

  const journal = await ToolJournal.open(ids.run_id, object ? journalSinkFor(object, input.claim, input.budget) : null)
  let intakeClosed = false
  const steering: SteeringChannel | null = object && opened ? {
    async drain(limit?: number) {
      if (!input.budget.take('essential')) return []
      // Whatever this boundary did not take stays in the object: `limit` is the
      // queue mode, and an item left behind is an item the next boundary delivers.
      const result = await object.drainSteers(limit ? { ...ids, limit } : ids)
      return (result?.items || []).map((item) => ({ id: item.id, content: item.content }))
    },
    async close() {
      if (intakeClosed) return
      intakeClosed = true
      if (!input.budget.take('essential')) return
      await object.closeSteerTurn(ids)
    },
  } : null

  return {
    steering,
    journal,
    replaySafe: (tool: string) => REPLAY_SAFE_TOOLS.has(canonicalToolName(tool)),
    effect: effectClassFor,
    cancelled: journal.cancelled,
    async finish({ cancelled }: { cancelled: boolean }) {
      if (cancelled) {
        // The stop is durable before anything else: a wake re-dispatched for this
        // run must report the cancel instead of running the model again.
        await journal.markCancelled()
        if (!object || !steering) return
        try {
          await object.cancelSteerTurn(ids)
        } catch (error) {
          console.warn({
            event: 'run.stage', run_id: ids.run_id, stage: 'steer_cancel_unavailable',
            reason: (error instanceof Error ? error.message : String(error)).slice(0, 120),
          })
        }
        return
      }
      await closeSteering(steering, ids.run_id)
    },
  }
}

/**
 * The journal's transport to the object. Every call is one RPC charged to the
 * invocation's budget, and a refused charge **throws**: the journal reads that as
 * "the fence could not be read", which refuses writes and paid calls instead of
 * letting them run unrecorded. Reporting an outcome is the exception the journal
 * tolerates — the intent stays, so a later attempt sees exactly that ambiguity.
 */
function journalSinkFor(object: WorkspaceAgentStub, claim: Claim, budget: SubrequestBudget): JournalSink {
  const runId = claim.run_id
  const conversationId = claim.conversation_id
  const charge = (): void => {
    if (!budget.take('essential')) throw new SubrequestBudgetExhaustedError('run journal')
  }
  return {
    async read() {
      charge()
      return await object.readRunJournal({ run_id: runId })
    },
    async claim(call) {
      charge()
      return await object.claimToolEffect({ run_id: runId, conversation_id: conversationId, ...call })
    },
    async pinRequestId(call) {
      charge()
      return await object.pinToolRequestId({ run_id: runId, conversation_id: conversationId, ...call })
    },
    async outcome(call) {
      charge()
      await object.recordToolOutcome({ run_id: runId, conversation_id: conversationId, ...call })
    },
    async progress(turns) {
      charge()
      await object.recordRunProgress({ run_id: runId, conversation_id: conversationId, turns })
    },
    async cancel() {
      charge()
      await object.markRunCancelled({ run_id: runId, conversation_id: conversationId })
    },
  }
}

async function runTurn(
  budget: SubrequestBudget,
  reservation: RunTerminalReservation,
  agentId: string,
  workspaceId: string,
  claim: Claim,
  env: Env,
  parentSignal?: AbortSignal,
): Promise<TurnResult> {
  const controller = new AbortController()
  // Recall reads this workspace's own D1, so it is built once per turn and handed
  // to both engines; an unbound database leaves the tool unoffered.
  const chat = chatStoreFor(env, workspaceId, agentId, claim)
  // The owner's stop arrives on the next event flush, so it aborts the same
  // controller a timeout or a disconnected wake uses: model and tool work stop
  // where they are instead of running to completion for a cancelled row.
  const events = new EventStream(budget, reservation, agentId, claim.run_id, claim.conversation_id, () => {
    if (!controller.signal.aborted) controller.abort(new RunCancelledByUserError())
  })
  const started = Date.now()
  const abortFromParent = () => controller.abort(parentSignal?.reason || new Error('Wake request disconnected'))
  if (parentSignal?.aborted) abortFromParent()
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true })
  const timeout = setTimeout(() => controller.abort(new Error('Turn exceeded the time budget')), TURN_TIMEOUT_MS)
  // Whether the owner stopped this run: the durable handle needs it to drop the
  // thread's undelivered steers instead of handing them to a later turn.
  let stopped = false
  let durability: TurnDurabilityHandle | null = null
  try {
    // Durability first, before any paid work: from here on an accepted steer has
    // a turn that can still read it, and a run the owner already stopped never
    // reaches the model (a re-dispatched wake would otherwise re-spend it).
    durability = await openTurnDurability({ budget, workspaceId, agentId, claim })
    if (durability?.cancelled) {
      stopped = true
      return cancelledTurn(claim.run_id, started)
    }
    await events.pushAndFlush('message.start', '', controller.signal)
    const connection = modelConnection(env, claim)
    // A brand-new chat thread is also named by the agent's own model. Started
    // beside the answer so the title is ready long before the turn ends, and
    // awaited only after the report so naming can never delay a reply.
    // `shouldNameConversation` reads the claim's own history, before compaction
    // can insert the summary row.
    const naming = shouldNameConversation(claim)
      ? nameConversation(budget, agentId, claim, connection, controller.signal)
      : null
    // A thread that outgrows the backend's history window travels as a summary
    // the Worker keeps in this workspace's D1. The claim object is never mutated:
    // both engines (and the builtin rollback path) run on the same prepared
    // history, so a summary can never reach only one of them.
    const prepared = await prepareTurnHistory({
      claim,
      store: chat,
      budget,
      connection,
      config: compactionConfig(env),
    }, controller.signal)
    const turnClaim: Claim = prepared.history === claim.history ? claim : { ...claim, history: prepared.history }
    const turn = agentEngine === 'builtin'
      ? await executeTurnBuiltin(budget, agentId, turnClaim, events, connection, controller.signal, chat, durability)
      : await executeTurnPi(agentId, turnClaim, events, piEngineDeps(budget, claim.run_id, connection, chat, durability), controller.signal)
    // Intake closes the moment the loop can make no further request. Everything
    // below is tail work (the final delta batch, the terminal report, a thread
    // title) and can take seconds; leaving intake open through it accepts steers
    // that no boundary is left to drain, and the close at the end of the turn then
    // drops them — reported to the backend as delivered. A steer this late is
    // refused instead, so the backend queues it as the next turn.
    await closeSteering(durability?.steering, claim.run_id)
    // The abort lands between two flushes, so a provider that had already
    // delivered its stream still returns a turn: the cancel flag is checked here
    // too, or a stopped turn would go on to report success.
    if (events.isCancelled) {
      stopped = true
      return cancelledTurn(claim.run_id, started)
    }
    // The final batch spends this run's optional terminal slot, the report its
    // reserved PATCH slot: a completed answer lands even when streaming ran out.
    await events.pushAndFlush('message.final', turn.content, controller.signal, 'terminal')
    // A turn the invocation's subrequest limit cut short is reported as failed, so
    // the dashboard says so, with the answer the model did produce: the report is
    // never lost to the limit, and a cut turn never reads as a clean success.
    if (turn.budgetExhausted) {
      const message = `${subrequestBudgetCutShortMessage(budget.limit)}\n${budget.describe()}`
      const report: TerminalRunReport = {
        status: 'failed',
        content: turn.content,
        output: turn.content,
        error_code: SUBREQUEST_BUDGET_ERROR_CODE,
        error_message: message,
        tool_loop_hit: false,
      }
      const outcome = await finishRun(budget, reservation, agentId, claim.run_id, report, controller.signal)
      console.warn({
        event: 'run.stage', run_id: claim.run_id, stage: 'subrequest_budget_cut_short',
        content_chars: turn.content.length, subrequests_spent: budget.spent, outcome,
      })
      if (naming) await naming
      return { outcome, report }
    }
    const report: TerminalRunReport = {
      status: 'succeeded',
      content: turn.content,
      output: turn.content,
      tool_loop_hit: turn.toolLoopHit,
    }
    const outcome = await finishRun(budget, reservation, agentId, claim.run_id, report, controller.signal)
    if (naming) await naming
    if (outcome === 'delivered') {
      console.log(`run ${claim.run_id} succeeded in ${Date.now() - started}ms`)
    } else {
      // The paid work is done. The caller keeps the report durably and the next
      // wake replays it, so a retry never re-enters the model turn.
      console.warn({
        event: 'run.stage', run_id: claim.run_id, stage: 'terminal_report_unconfirmed',
        outcome, subrequests_remaining: budget.remaining(),
      })
    }
    return { outcome, report }
  } catch (error) {
    // A client disconnect/cancel is a transport failure, not a terminal agent
    // outcome. Leave the backend run claim intact and let the durable dispatch
    // retry the same idempotent event instead of recording a false failure.
    if (parentSignal?.aborted) throw error
    // The owner stopped the run: the backend already stored the terminal row, so
    // there is nothing to report and no error event worth streaming.
    if (controller.signal.reason instanceof RunCancelledByUserError || error instanceof RunCancelledByUserError) {
      stopped = true
      return cancelledTurn(claim.run_id, started)
    }
    const message = error instanceof Error ? error.message : 'Unexpected worker failure'
    console.error(`run ${claim.run_id} failed:`, message)
    // A failure this invocation's own subrequest budget caused is the limit it is,
    // not an unknown worker fault: say so, and do not echo the internal wording.
    const budgetSpent = isSubrequestBudgetSpent(error)
    const fallbackCode = budgetSpent ? SUBREQUEST_BUDGET_ERROR_CODE : 'WORKER_ERROR'
    const code = error instanceof ApiError && error.errorCode ? error.errorCode : fallbackCode
    // The sentence explains it, the second line says where the allowance went.
    // Replacing the raw reason would make the report readable and unactionable.
    const publicMessage = budgetSpent
      ? `${subrequestBudgetCutShortMessage(budget.limit)}\n${message}`
      : message
    await events.pushAndFlush('error', publicMessage, undefined, 'terminal').catch((flushError) => {
      // The report below carries the same failure to the backend, so the owner
      // still learns what happened; but a reader on the stream saw a turn that
      // never closed, so the reason belongs in the log rather than nowhere.
      console.warn({
        event: 'run.stage', run_id: claim.run_id, stage: 'terminal_error_event_undelivered',
        reason: (flushError instanceof Error ? flushError.message : String(flushError)).slice(0, 120),
      })
    })
    const report: TerminalRunReport = { status: 'failed', error_code: code, error_message: publicMessage, tool_loop_hit: false }
    const outcome = await finishRun(budget, reservation, agentId, claim.run_id, report)
    if (outcome !== 'delivered') {
      console.warn({
        event: 'run.stage', run_id: claim.run_id, stage: 'terminal_report_unconfirmed',
        outcome, status: 'failed', subrequests_remaining: budget.remaining(),
      })
    }
    return { outcome, report }
  } finally {
    clearTimeout(timeout)
    parentSignal?.removeEventListener('abort', abortFromParent)
    // The durable half ends with the turn, whatever ended it: intake closes, and
    // a stop takes the thread's undelivered steers with it.
    if (durability) {
      await durability.finish({ cancelled: stopped }).catch((error) => {
        // It decides whether the next run resumes this one, so a failed finish is
        // never silent.
        console.warn({
          event: 'run.stage', run_id: claim.run_id, stage: 'durability_finish_failed',
          reason: (error instanceof Error ? error.message : String(error)).slice(0, 120),
        })
      })
    }
  }
}

/**
 * A turn the owner stopped: the backend already stored the terminal row, so the
 * turn reports nothing and the wake event may close.
 */
function cancelledTurn(runId: string, started: number): TurnResult {
  console.log({
    event: 'run.stage', run_id: runId, stage: 'run_cancelled_by_user',
    duration_ms: Date.now() - started,
  })
  return { outcome: 'cancelled', report: { status: 'failed', error_code: 'CANCELLED_BY_USER', tool_loop_hit: false } }
}

// Engine wiring: MAX_STEPS is resolved here with the same expression the
// builtin engine uses, so both engines honor the env var identically.
function piEngineDeps(
  budget: SubrequestBudget,
  runId: string,
  connection: ModelConnection,
  chat?: AgentChatStore,
  durability?: TurnDurability | null,
): PiEngineDeps {
  return {
    connection,
    connectMcp: (agentId, signal) => connectMcp(agentId, runId, budget, signal),
    requestTool: (path, body, signal, callId) => postRuntimeTool(budget, path, body, signal, durability?.journal ?? null, callId),
    maxSteps: Math.max(1, Number(maxStepsEnv || 8)),
    toolConcurrency: resolveToolConcurrency(toolConcurrencyEnv),
    steeringMode: steeringModeEnv,
    followUpMode: followUpModeEnv,
    budget,
    chat,
    durability,
  }
}

/**
 * This workspace's chat storage, as the recall tool needs it. Unbound D1 (an old
 * deployment) simply means the tool is not offered: recall never falls back to a
 * runtime request.
 */
function chatStoreFor(env: Env, workspaceId: string, agentId: string, claim: Claim): AgentChatStore | undefined {
  if (!env.CHAT_DB || !workspaceId || !agentId || !claim.conversation_id) return undefined
  return { db: env.CHAT_DB, workspaceId, agentId, conversationId: claim.conversation_id }
}

/**
 * One authenticated runtime tool request for a run (Clairic, Jev, deferred steps).
 * The tool module hands over a path relative to the worker runtime surface, so
 * the base URL, the workspace token and the subrequest charge stay here. The call
 * is in-flight work for a claimed run, so it is charged as essential.
 */
async function postRuntimeTool(
  budget: SubrequestBudget,
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  journal?: ToolJournal | null,
  callId?: string,
): Promise<ToolResponse> {
  // A credit-spending tool mints its own request id, so this is where a replay is
  // made idempotent: the journal pins the id for **this call** before the request
  // leaves, and substitutes the id the backend already settled on a resend. It
  // throws rather than sending an id it could not pin, so a crash cannot turn one
  // credit spend into two.
  const payload = journal ? await journal.preparePaidBody(body, callId) : body
  const response = await agentFetch(path, { method: 'POST', body: JSON.stringify(payload), signal }, budget, 'bestEffort')
  return { status: response.status, body: await response.text() }
}

async function executeTurnBuiltin(
  budget: SubrequestBudget,
  agentId: string,
  claim: Claim,
  events: EventStream,
  connection: ModelConnection,
  signal?: AbortSignal,
  chat?: AgentChatStore,
  durability?: TurnDurability | null,
): Promise<TurnOutput> {
  const model = claim.model
  if (!model) throw new ApiError(0, 'Agent config has no model', 'CONFIG_INVALID')
  const journal = durability?.journal ?? null
  const mcpStartedAt = Date.now()
  const mcpEnabled = shouldConnectMcp(claim)
  const mcp = mcpEnabled ? await connectMcp(agentId, claim.run_id, budget, signal) : null
  logDebug({
    event: 'run.stage',
    run_id: claim.run_id,
    stage: 'mcp_preflight',
    duration_ms: Date.now() - mcpStartedAt,
    enabled: mcpEnabled,
  })
  // Permanent runtime tools (the two paid calls, monitoring and follow-up tasks,
  // deferred steps, thread naming) are part of the turn whether or not MCP is
  // connected, and an internal name wins a collision with an MCP tool of the same
  // name: a workspace server can neither duplicate nor replace them. The two paid
  // tools are the exception to "offered": they wait for the skill the backend sent
  // with the owner's switch. The claim's lane decides whether this turn may change a
  // standing task, exactly as the pi engine decides it. The monitoring and follow-up
  // tools execute over MCP, so a run with no MCP connection answers them with a clear
  // tool error instead.
  // One evidence ledger per turn, shared by the tool loop below and the monitoring
  // tool: an external_tool observation is accepted only when its value is quoted
  // from a result this turn received, and a reported gap needs a real attempt.
  const evidence = new ToolEvidenceLedger()
  const internalTools = createAgentRuntimeTools({
    agentId,
    runId: claim.run_id,
    request: (path, body, toolSignal, callId) => postRuntimeTool(budget, path, body, toolSignal, journal, callId),
    // The run's own client: the data tools (monitors, follow-ups) execute over MCP
    // with the token that carries this run's binding, so the backend validates the
    // operation instead of the Worker proxying it.
    mcp,
    signal,
    lane: claim.lane,
    evidence,
    chat,
  })
  // The two paid tools are created with this run's request seam but are not offered:
  // the backend puts the owner's switch on the claim as a skill, and only loading
  // that skill registers the tool (`SKILL_UNLOCKS`). `locks` holds them; `internals`
  // holds what dispatch may resolve right now.
  const { parent: offeredInternals, locked: lockedTools } = splitTurnTools([], internalTools)
  const internals = new Map(offeredInternals.map((entry) => [entry.name, entry]))
  const locks = new Map(lockedTools.map((entry) => [entry.name, entry]))
  const tools: McpTool[] = [
    // A workspace MCP tool cannot take an internal name, locked or not: the paid
    // tools keep their name reserved while they wait for their skill.
    ...withoutInternalNames(mcp?.tools || []),
    ...toModelTools(offeredInternals),
  ]

  const skills = parseSkills(claim.skills)
  // `tools` is re-sent at every step and `internals` is what dispatch resolves, so a
  // push from `load_skill` makes the tool callable at the next step and never before.
  const loadSkill = createLoadSkillTool(skills, {
    unlocks: SKILL_UNLOCKS,
    unlock: (names) => {
      for (const name of names) {
        const locked = locks.get(name)
        if (!locked || internals.has(name)) continue
        internals.set(name, locked)
        tools.push(...toModelTools([locked]))
      }
    },
  })
  for (const entry of loadSkill) internals.set(entry.name, entry)
  tools.push(...toModelTools(loadSkill))

  // Identity + platform capabilities first, skills index third, owner instruction last.
  const systemContent = composeSystemPrompt({
    agentName: claim.agent_name,
    platformText: claim.platform_prompt,
    skillsIndex: renderSkillsIndex(skills),
    taskText: claim.task_prompt,
    // The owner's clock, so "today" and "09:00" mean their day and their hour.
    timeZone: claim.timezone,
  })

  const messages: ChatMessage[] = [
    { role: 'system', content: systemContent },
    ...(claim.history || [])
      .filter((item) => item.role === 'user' || item.role === 'assistant')
      .map((item) => ({ role: item.role as Role, content: item.content || '' })),
    { role: 'user', content: claim.message?.content || '' },
  ]

  const maxSteps = Math.max(1, Number(maxStepsEnv || 8))
  // One scope for this turn: one step's independent calls overlap up to
  // TOOL_CONCURRENCY, and a step's answers still arrive in the order it asked.
  const toolScope = createToolScope(resolveToolConcurrency(toolConcurrencyEnv))
  // How many queued inputs one boundary delivers, read the same way the pi engine
  // reads it (`STEERING_MODE` / `FOLLOWUP_MODE`), so both engines drain alike.
  const steeringMode = queueMode(steeringModeEnv)
  const followUpMode = queueMode(followUpModeEnv)
  // What a running tool is doing right now, throttled and shared with pi.
  const progress = createToolProgress(async (id, name, text) => {
    await events.pushAndFlush('tool.progress', JSON.stringify({ id, name, text }), signal)
  })
  let finalContent = ''
  // The most recent text the model produced, whatever ends the turn: a step that
  // runs out of subrequests still leaves the owner something to read.
  let lastText = ''
  let toolLoopHit = false
  // Consecutive failures per model-facing tool name, and whether the tool loop
  // ended with one last tool-less answer still owed to the owner.
  const consecutiveToolErrors = new Map<string, number>()
  let finalAnswerNeeded = false
  let stepsTaken = 0
  for (let step = 0; step < maxSteps; step++) {
    stepsTaken = step + 1
    // One model request opened: the same boundary pi announces from `turn_start`.
    await events.pushAndFlush('step.start', JSON.stringify({ step: step + 1, max_steps: maxSteps }), signal)
    // Accepted steers join the turn here — the last point before the next thing
    // that happens is this model request — oldest first, so the owner's correction
    // is in front of the model instead of behind a whole tool loop. `one-at-a-time`
    // hands over the oldest and leaves the rest in the object for the boundaries
    // this one opens.
    for (const steer of await drainSteering(durability?.steering, claim.run_id, steeringMode)) {
      messages.push({ role: 'user', content: steer.content })
    }
    // The claim history was bounded before the turn started, but a tool result
    // arrives mid-run: every request is bounded here too, so one oversized MCP
    // answer can never push the context past the model window.
    const bounded = boundProviderMessages(messages, { maxTokens: connection.contextMaxTokens })
    // What this request offers, and the only set a call may resolve against.
    // `load_skill` can grow `tools` during the batch below: that registration is for
    // the next request, so the snapshot is what makes "next step" a fact.
    const offeredNames = new Set(tools.map((entry) => entry.name))
    // Text this step already streamed: if the request cannot be paid for mid-answer,
    // that text is the answer the run reports.
    let streamed = ''
    // Reasoning travels the same way the pi engine sends it: one block per model
    // call, opened on the first reasoning delta and closed with its duration.
    let thinkingStartedAt = 0
    let thinkingText = ''
    let result: ModelTurnResult
    try {
      result = await callModel(budget, model, bounded, tools, async (text) => {
        streamed += text
        await events.pushDelta(text, signal)
      }, connection, signal, claim.run_id, async (text) => {
        if (!thinkingStartedAt) {
          thinkingStartedAt = Date.now()
          await events.pushAndFlush('thinking.start', '', signal)
        }
        if (thinkingText.length < THINKING_TEXT_LIMIT) thinkingText += text
        // The block fills in while the model reasons (batched with the answer's
        // own flush); `thinking.stop` below still carries the whole text.
        await events.pushThinkingDelta(text, signal)
      }, async ({ id, name, argumentsDelta }) => {
        // The arguments while the model is still writing them, batched by the
        // adapter both engines share.
        await events.pushToolCallDelta(
          JSON.stringify({ id: id || `call_${step}_${name}`, name: publicToolName(name), arguments_delta: argumentsDelta }),
          signal,
        )
      })
      if (thinkingStartedAt) {
        await events.pushAndFlush('thinking.stop', JSON.stringify({
          duration_ms: Date.now() - thinkingStartedAt,
          content: thinkingText.slice(0, THINKING_TEXT_LIMIT),
        }), signal)
        thinkingStartedAt = 0
        thinkingText = ''
      }
      // Token counts for the answer the owner just watched: the dashboard divides
      // completion tokens by the generation window reported here.
      if (result.usage.input || result.usage.output) {
        await events.pushAndFlush('usage', JSON.stringify({
          prompt_tokens: result.usage.input,
          completion_tokens: result.usage.output,
          duration_ms: result.generationMs,
        }), signal)
      }
    } catch (error) {
      if (signal?.aborted) throw abortError(signal)
      if (!isSubrequestBudgetSpent(error)) throw error
      // The next step cannot be paid for: end the turn with what it already has
      // instead of losing the whole run to the limit. The step still closes, which
      // is what pi's own `turn_end` reports for a request that ended in an error.
      await events.pushAndFlush('step.end', JSON.stringify({ step: step + 1, tool_calls: 0 }), signal)
      await closeSteering(durability?.steering, claim.run_id)
      return { content: finalContent || streamed || lastText, toolLoopHit: false, budgetExhausted: true }
    }
    if (result.content) finalContent = lastText = result.content
    await journal?.recordProgress(step + 1)

    if (!result.toolCalls.length) {
      await events.pushAndFlush('step.end', JSON.stringify({ step: step + 1, tool_calls: 0 }), signal)
      // An answer with no tool calls is the run's last one only if nothing arrived
      // while it was being written. pi polls its steering inbox after every completed
      // turn, and its follow-up inbox once the turn would otherwise stop, so this
      // loop asks the same two questions in the same order: the first drain answers
      // what the owner sent, the second is the last chance before intake closes.
      const later = step + 1 < maxSteps
        ? await drainSteering(durability?.steering, claim.run_id, steeringMode)
        : []
      const followUp = !later.length && step + 1 < maxSteps
        ? await drainSteering(durability?.steering, claim.run_id, followUpMode)
        : []
      const accepted = [...later, ...followUp]
      if (accepted.length) {
        // The answer so far is part of the transcript: the owner's correction
        // refers to it, so the model must read it rather than a gap.
        if (result.content) messages.push({ role: 'assistant', content: result.content })
        for (const steer of accepted) messages.push({ role: 'user', content: steer.content })
        continue
      }
      // No tool call and no further input: intake closes with that decision, so
      // nothing more is accepted for a run that has no boundary left.
      await closeSteering(durability?.steering, claim.run_id)
      break
    }

    messages.push({
      role: 'assistant',
      content: result.content,
      tool_calls: result.toolCalls.map((call) => ({
        id: call.id || `call_${step}_${call.name}`,
        type: 'function' as const,
        function: { name: publicToolName(call.name), arguments: call.arguments || '{}' },
      })),
    })

    // One outcome per call, decided in phase 1 (may this run?), produced in phase 2
    // (overlapping, up to TOOL_CONCURRENCY) and published in phase 3 in the order
    // the model asked. A call's answer never depends on another's speed, and the
    // events keep the order a reader expects.
    interface CallOutcome { kind: 'ok' | 'error' | 'budget', text: string }
    const batch = result.toolCalls.map((call) => {
      const callId = call.id || `call_${step}_${call.name}`
      // One parse per call: the replay key, the effect class and the tool all read
      // the same arguments.
      const args = safeJson(call.arguments)
      const refused = (): { kind: 'not_offered' } => ({ kind: 'not_offered' })
      // No subrequest left for this call: no tool runs, the model reads the limit
      // and answers with what it already has. Nothing is recorded as evidence,
      // because nothing was attempted.
      if (!budget.allows('essential')) {
        return { callId, name: call.name, args, plan: { kind: 'budget' as const }, run: null }
      }
      const internalTool = internals.get(call.name)
      // Only a name this request offered may run. That covers all three ways a call
      // arrives without a tool behind it: a locked tool whose skill is not loaded, a
      // tool a load_skill registered in this same response (offered from the next
      // step), and a name the model invented. The last one is why membership is
      // checked against the offered list and not only against `locks`: falling
      // through to the MCP connection would let a workspace server answer a call the
      // turn never granted.
      //
      // The refusal itself is worded in phase 3, after the batch has run: whether
      // the name became available is only known once `load_skill` has answered, and
      // "load it first" is a useless sentence for a call that was never offered.
      if (!offeredNames.has(call.name)) {
        return { callId, name: call.name, args, plan: refused(), run: null }
      }
      if (!internalTool && !mcp) {
        return { callId, name: call.name, args, plan: { kind: 'unavailable' as const }, run: null }
      }
      return {
        callId,
        name: call.name,
        args,
        plan: { kind: 'run' as const },
        // `onUpdate` is the same callback pi hands a tool's `execute`: the MCP
        // server's progress notification (or an internal tool's own report) while
        // the call is still running.
        run: async (onUpdate?: (text: string) => void): Promise<CallOutcome> => {
          // Every effect is dispatched through the run's journal: the object decides
          // whether this call may run, a result this run already completed answers
          // instead of executing again, and an effect whose intent could not be
          // recorded is refused rather than repeated. Same fence as the pi engine's
          // tool wrapper, so a deployment on either engine behaves the same. The alias
          // the model called is not the record's identity: the journal keeps the
          // internal id, so the replay key a run wrote before the alias existed still
          // addresses the same call.
          const journalTool = canonicalToolName(call.name)
          const dispatched = await journalToolCall(journal, {
            call_id: callId,
            tool: journalTool,
            // The sentence a refusal carries names the call the way the model called
            // it; `journalTool` is the identity the replay key is built on.
            public_tool: call.name,
            args,
            replay_safe: REPLAY_SAFE_TOOLS.has(journalTool),
            // A journal that cannot be read must not refuse a query: it has no
            // effect to fence. Everything that writes or spends fails closed.
            effect: effectClassFor(journalTool, args),
            signal,
          }, async () => ({
            text: internalTool
              ? agentToolText(await internalTool.execute(
                  callId,
                  args,
                  signal,
                  onUpdate ? (partial) => onUpdate(partialResultText(partial)) : undefined,
                ))
              : await mcp!.call(call.name, args, onUpdate),
          }))
          const text = publicToolText(dispatched.text)
          const failed = dispatched.kind === 'blocked' ? true : dispatched.is_error === true
          return { kind: failed ? 'error' : 'ok', text }
        },
      }
    })

    // Phase 1: the calls that may run are announced in the order they were asked,
    // with the id the provider gave the call and the step it belongs to — the same
    // two fields pi reports from `tool_execution_start`.
    for (const entry of batch) {
      if (entry.plan.kind !== 'run') continue
      await events.pushAndFlush(
        'tool.call',
        JSON.stringify({ id: entry.callId, name: publicToolName(entry.name), arguments: entry.args, step: step + 1 }),
        signal,
      )
    }

    // Phase 2: they run together, up to the turn's cap. A journal fence is per call,
    // so two calls overlapping is two fenced calls, not one unfenced pair. A batch
    // that calls a tool whose effect must not overlap another one (a standing-task
    // write) runs its calls one at a time instead — the same rule pi applies from
    // `executionMode: "sequential"`.
    const sequential = batch.some((entry) => isSequentialTool(entry.name))
    const outcomes: CallOutcome[] = batch.map(() => ({ kind: 'error', text: 'Tool failed' }))
    // A call's own tool.result is published the moment it finishes, so the wire
    // reports completion order — pi does the same from `tool_execution_end`. What
    // the MODEL reads is pushed in source order in phase 3 (AGENTS invariant 6).
    const runOne = async (entry: (typeof batch)[number], index: number): Promise<void> => {
      const startedAt = Date.now()
      if (!entry.run) {
        if (entry.plan.kind === 'budget') {
          outcomes[index] = { kind: 'budget', text: SUBREQUEST_BUDGET_SPENT_TEXT }
          return
        }
        // A refusal is worded now, not at plan time: `load_skill` may just have
        // registered the tool the model called beside it, and that is the whole
        // difference between the two sentences. It is published in phase 3 for the
        // same reason.
        let text = 'Tool execution is unavailable'
        if (entry.plan.kind === 'not_offered') {
          const refusal = internals.has(entry.name) ? sameStepUnlockText : notOfferedText
          text = refusal(publicToolName(entry.name))
        }
        outcomes[index] = { kind: 'error', text }
        return
      }
      try {
        outcomes[index] = await toolScope.run(() => entry.run!((text) => {
          // Progress is fire-and-forget: a report about a running call must never
          // hold the call itself, and a failed flush already has its own path.
          void progress.update(entry.callId, publicToolName(entry.name), text).catch(() => {})
        }))
      } catch (error) {
        // A call that ran out of subrequests never completed. It reads as the
        // limit, not as a tool failure the model could retry, and it is not
        // evidence that the read was attempted.
        const budgetSpent = isSubrequestBudgetSpent(error)
        // Every sentence here is text the model reads, and the journal names a call by
        // its identity (the internal wire id): it leaves as the name the model calls.
        const reason = error instanceof Error ? error.message : 'Tool failed'
        const text = budgetSpent ? SUBREQUEST_BUDGET_SPENT_TEXT : reason
        outcomes[index] = { kind: budgetSpent ? 'budget' : 'error', text: publicToolText(text) }
      }
      await progress.finish(entry.callId, publicToolName(entry.name))
      const outcome = outcomes[index]
      const durationMs = Math.max(0, Date.now() - startedAt)
      await events.pushAndFlush(
        'tool.result',
        JSON.stringify({
          id: entry.callId,
          name: publicToolName(entry.name),
          duration_ms: durationMs,
          ...(outcome.kind === 'ok' ? { summary: summarize(outcome.text) } : { error: outcome.text }),
        }),
        signal,
      )
    }
    if (sequential) {
      for (const [index, entry] of batch.entries()) await runOne(entry, index)
    } else {
      await Promise.all(batch.map((entry, index) => runOne(entry, index)))
    }

    // Phase 3: what the MODEL reads lands in the order it asked, whichever call
    // finished first; the wire already reported each result as it completed.
    let repeatedFailure = false
    for (const [index, entry] of batch.entries()) {
      if (signal?.aborted) throw abortError(signal)
      // A call of this batch that was never offered — or a budget refusal — never
      // ran, so its tool.result was not published in phase 2; it is published here,
      // where `load_skill`'s answer is already known.
      const outcome = entry.run || entry.plan.kind === 'budget'
        ? outcomes[index]
        : {
            kind: 'error' as const,
            text: entry.plan.kind === 'not_offered'
              ? (internals.has(entry.name) ? sameStepUnlockText : notOfferedText)(publicToolName(entry.name))
              : 'Tool execution is unavailable',
          }
      if (!entry.run) {
        await events.pushAndFlush(
          'tool.result',
          JSON.stringify({ id: entry.callId, name: publicToolName(entry.name), duration_ms: 0, error: outcome.text }),
          signal,
        )
      }
      if (outcome.kind === 'budget') {
        messages.push({ role: 'tool', tool_call_id: entry.callId, content: outcome.text })
        continue
      }
      if (outcome.kind === 'ok') {
        consecutiveToolErrors.delete(entry.name)
        evidence.record(entry.name, 'success', outcome.text)
        messages.push({ role: 'tool', tool_call_id: entry.callId, content: outcome.text })
        continue
      }
      const failures = (consecutiveToolErrors.get(entry.name) || 0) + 1
      consecutiveToolErrors.set(entry.name, failures)
      if (failures >= MAX_CONSECUTIVE_TOOL_ERRORS) repeatedFailure = true
      evidence.record(entry.name, 'failure', outcome.text)
      messages.push({ role: 'tool', tool_call_id: entry.callId, content: `Tool error: ${outcome.text}` })
    }

    await events.pushAndFlush('step.end', JSON.stringify({ step: step + 1, tool_calls: batch.length }), signal)
    finalContent = ''
    // Only a tool-calling last allowed step means the guard ended the loop.
    toolLoopHit = step + 1 >= maxSteps
    if (toolLoopHit || repeatedFailure) {
      // The step budget is used up, or one tool kept failing: one tool-less answer
      // is still owed, or the turn would end with no reply at all.
      finalAnswerNeeded = true
      break
    }
  }
  if (finalAnswerNeeded && !signal?.aborted) {
    const stepNumber = stepsTaken + 1
    await events.pushAndFlush('step.start', JSON.stringify({ step: stepNumber, max_steps: maxSteps }), signal)
    messages.push({ role: 'user', content: FINAL_ANSWER_INSTRUCTION })
    // The final request is still a loop boundary: a steer that arrived while the
    // last tools ran belongs in the answer instead of waiting for the next turn.
    for (const steer of await drainSteering(durability?.steering, claim.run_id, steeringMode)) {
      messages.push({ role: 'user', content: steer.content })
    }
    const bounded = boundProviderMessages(messages, { maxTokens: connection.contextMaxTokens })
    let streamed = ''
    let thinkingStartedAt = 0
    let thinkingText = ''
    try {
      // No tools offered: with an empty tool list the provider cannot answer with
      // another call, so the model has to write the summary the owner reads.
      const result = await callModel(budget, model, bounded, [], async (text) => {
        streamed += text
        await events.pushDelta(text, signal)
      }, connection, signal, claim.run_id, async (text) => {
        if (!thinkingStartedAt) {
          thinkingStartedAt = Date.now()
          await events.pushAndFlush('thinking.start', '', signal)
        }
        if (thinkingText.length < THINKING_TEXT_LIMIT) thinkingText += text
        await events.pushThinkingDelta(text, signal)
      })
      if (thinkingStartedAt) {
        await events.pushAndFlush('thinking.stop', JSON.stringify({
          duration_ms: Date.now() - thinkingStartedAt,
          content: thinkingText.slice(0, THINKING_TEXT_LIMIT),
        }), signal)
      }
      if (result.usage.input || result.usage.output) {
        await events.pushAndFlush('usage', JSON.stringify({
          prompt_tokens: result.usage.input,
          completion_tokens: result.usage.output,
          duration_ms: result.generationMs,
        }), signal)
      }
      finalContent = result.content || streamed || lastText
      await journal?.recordProgress(stepNumber)
      await events.pushAndFlush('step.end', JSON.stringify({ step: stepNumber, tool_calls: 0 }), signal)
    } catch (error) {
      if (signal?.aborted) throw abortError(signal)
      if (!isSubrequestBudgetSpent(error)) throw error
      await events.pushAndFlush('step.end', JSON.stringify({ step: stepNumber, tool_calls: 0 }), signal)
      await closeSteering(durability?.steering, claim.run_id)
      return { content: finalContent || streamed || lastText, toolLoopHit: false, budgetExhausted: true }
    }
  }
  // The loop is done making requests either way; closing twice is harmless and
  // leaving it open past this point would accept steers no boundary can read.
  await closeSteering(durability?.steering, claim.run_id)

  await events.flush('bestEffort', signal)
  return { content: finalContent, toolLoopHit }
}

/**
 * Sends the terminal run report from the run's own reserved PATCH slots. An
 * ambiguous result (no response, 408, 429, 5xx) is retried once — the PATCH is
 * idempotent and carries the answer, so resending it never re-runs the model or
 * tool work. `rejected` (409 nonterminal conflict, 404, 400) is returned as-is
 * instead of throwing: it is not an acknowledgement, but turning it into a
 * generic error made the caller retry it as ambiguous. Only an acknowledged
 * report may close the run's wake event.
 */
async function finishRun(
  budget: SubrequestBudget,
  reservation: RunTerminalReservation,
  agentId: string,
  runId: string,
  report: TerminalRunReport,
  signal?: AbortSignal,
): Promise<RunReportOutcome> {
  for (let attempt = 0; attempt < REPORT_ATTEMPTS_PER_RUN; attempt++) {
    try {
      const response = await agentFetch(`/agents/${agentId}/runs/${runId}`, {
        method: 'PATCH',
        body: JSON.stringify(report),
        signal,
      }, budget, () => reservation.takeReport())
      const outcome = classifyRunReport(response.status)
      if (outcome === 'delivered') return 'delivered'
      if (outcome === 'rejected') return 'rejected'
      // Ambiguous: retry the idempotent report with this run's remaining slot.
    } catch (error) {
      if (error instanceof SubrequestBudgetExhaustedError || isSubrequestLimitError(error)) return 'unsent'
      if (error instanceof ApiError) throw error
      if (signal?.aborted) throw abortError(signal)
      // No response at all: the report may or may not have landed. Retrying the
      // idempotent PATCH (never the turn) is safe.
    }
  }
  return 'ambiguous'
}

/**
 * Resends a finished turn's unacknowledged terminal report and reports whether
 * the backend acknowledged it. The paid model/tool work is never re-run: only
 * the idempotent PATCH is retried.
 */
async function replayPendingReport(
  budget: SubrequestBudget,
  reservation: RunTerminalReservation,
  wake: WakePayload,
  pending: PendingRunReport,
  signal?: AbortSignal,
): Promise<RunReportOutcome> {
  try {
    return await finishRun(budget, reservation, wake.agent_id, wake.run_id, toTerminalReport(pending), signal)
  } catch (error) {
    console.error('pending report replay failed:', error instanceof Error ? error.message : error)
    return 'unsent'
  }
}

async function handleWake(request: Request, budget: SubrequestBudget, env: Env): Promise<Response> {
  const secret = await wakeSigningKey()
  const namespace = runtimeEnv?.WORKSPACE_AGENT
  if (!secret || !namespace) {
    return Response.json({ ok: false, error: 'WAKE_NOT_CONFIGURED' }, { status: 503 })
  }
  const contentLength = Number(request.headers.get('content-length') || 0)
  if (contentLength > 8192) return Response.json({ ok: false, error: 'BODY_TOO_LARGE' }, { status: 413 })
  let raw: Uint8Array
  try {
    raw = await readBoundedRequestBody(request, 8192)
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json({ ok: false, error: 'BODY_TOO_LARGE' }, { status: 413 })
    }
    return Response.json({ ok: false, error: 'INVALID_WAKE_BODY' }, { status: 400 })
  }

  let binding: WakeAuthBinding
  try {
    binding = await verifyWakeSignature(request, raw, secret)
  } catch (error) {
    const status = error instanceof WakeAuthError ? error.status : 401
    return Response.json({ ok: false, error: 'INVALID_WAKE_SIGNATURE' }, { status })
  }

  let wake: WakePayload
  try {
    wake = JSON.parse(new TextDecoder().decode(raw)) as WakePayload
  } catch {
    return Response.json({ ok: false, error: 'INVALID_WAKE_BODY' }, { status: 400 })
  }
  if (
    !wake?.event_id || !wake?.run_id || !wake?.agent_id || !Number.isSafeInteger(wake?.message_id) ||
    wake.deployment_id !== binding.deploymentId || wake.workspace_id !== binding.workspaceId
  ) {
    return Response.json({ ok: false, error: 'WAKE_BINDING_MISMATCH' }, { status: 403 })
  }
  // The lane is signed by the backend with the rest of the wake payload; the
  // Worker never chooses it. It decides which capacity pool this turn uses.
  const wakeLane = normalizeLane(wake.lane)
  if (!tryReserveTurn(wakeLane)) {
    return Response.json({ ok: false, error: 'TURN_CAPACITY_EXHAUSTED' }, { status: 429, headers: { 'Retry-After': '2' } })
  }

  let turnSlotTransferred = false
  let reservation: RunTerminalReservation | null = null
  try {

  // The report is reserved before the wake is authorized or the turn claimed:
  // this invocation either pays for the run's terminal state or claims nothing.
  reservation = budget.reserveRun(wake.run_id)
  if (!reservation) {
    return Response.json({ ok: false, error: 'SUBREQUEST_BUDGET_EXHAUSTED' }, { status: 503, headers: { 'Retry-After': '2' } })
  }
  // The authorization RPC gates the work, so it is charged as essential while
  // the run's terminal slots stay reserved. Completion/release are bookkeeping
  // after the terminal state and are never charged (they must not mask a
  // delivered report).
  if (!budget.take('essential')) {
    return Response.json({ ok: false, error: 'SUBREQUEST_BUDGET_EXHAUSTED' }, { status: 503, headers: { 'Retry-After': '2' } })
  }

  const object = namespace.getByName(durableObjectName(wake.workspace_id, wake.agent_id))
  const authorization = await object.authorizeWake({
    workspace_id: wake.workspace_id,
    agent_id: wake.agent_id,
    event_id: wake.event_id,
    nonce: binding.nonce,
    now: Date.now(),
  })
  if (authorization.rate_limited) {
    return Response.json({ ok: false, error: 'WAKE_RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '60' } })
  }
  if (!authorization.accepted) {
    if (authorization.duplicate_completed) {
      return Response.json({ ok: true, duplicate: true, run_id: wake.run_id })
    }
    if (authorization.duplicate) {
      return Response.json({ ok: false, error: 'WAKE_IN_PROGRESS' }, { status: 409, headers: { 'Retry-After': '2' } })
    }
    return Response.json({ ok: false, error: 'WAKE_WORKSPACE_MISMATCH' }, { status: 403 })
  }

  // A turn that already finished keeps its terminal report in the object when
  // the backend never acknowledged it. Replaying that report is idempotent and
  // never re-runs the paid model/tool work, which a re-claim would: the backend
  // resumes a claim for the same event token.
  const pending = await object.getPendingReport(wake.run_id)
  if (pending) {
    const outcome = await replayPendingReport(budget, reservation, wake, pending, request.signal)
    if (outcome === 'delivered') {
      await object.clearPendingReport(wake.run_id)
      await object.completeWake(wake.event_id)
      // Same acknowledgement shape as a duplicate wake: no turn ran here, and
      // the run row is terminal now.
      return Response.json({ ok: true, duplicate: true, run_id: wake.run_id })
    }
    await object.releaseWake(wake.event_id).catch((releaseError) => {
      // The wake stays open, so the backend delivers it again and an operator
      // needs the ids to tell a redelivery apart from a lost turn.
      console.warn({
        event: 'run.stage', run_id: wake.run_id, event_id: wake.event_id,
        stage: 'wake_release_failed',
        reason: 'pending_report_replay_unconfirmed',
        release_reason: (releaseError instanceof Error ? releaseError.message : String(releaseError)).slice(0, 120),
      })
    })
    return Response.json(
      { ok: false, error: 'WAKE_REPORT_UNCONFIRMED', run_id: wake.run_id },
      { status: 503, headers: { 'Retry-After': '2' } },
    )
  }

  let claim: Claim | null
  try {
    claim = await claimTurn(budget, wake.agent_id, wake.message_id, wake.event_id, wake.run_id, request.signal)
  } catch (error) {
    await object.releaseWake(wake.event_id)
    console.error('wake claim failed:', error instanceof Error ? error.message : error)
    if (error instanceof ClaimInProgressError) {
      return Response.json({ ok: false, error: 'WAKE_IN_PROGRESS', run_id: wake.run_id }, { status: 409, headers: { 'Retry-After': '2' } })
    }
    return Response.json({ ok: false, error: 'WAKE_CLAIM_FAILED' }, { status: 502 })
  }
  if (!claim) {
    await object.releaseWake(wake.event_id)
    return Response.json({ ok: false, error: 'WAKE_CLAIM_NOT_FOUND', run_id: wake.run_id }, { status: 409, headers: { 'Retry-After': '2' } })
  }

  const turnController = new AbortController()
  const abortTurn = () => {
    if (!turnController.signal.aborted) {
      turnController.abort(request.signal.reason || new Error('Wake request disconnected'))
    }
  }
  if (request.signal.aborted) abortTurn()
  else request.signal.addEventListener('abort', abortTurn, { once: true })
  let streamClosed = false
  let heartbeat: ReturnType<typeof setInterval> | undefined
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encode = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value)}\n`)
      const enqueue = (value: unknown): boolean => {
        if (streamClosed) return false
        try {
          controller.enqueue(encode(value))
          return true
        } catch {
          streamClosed = true
          abortTurn()
          return false
        }
      }
      enqueue({ type: 'accepted', event_id: wake.event_id })
      heartbeat = setInterval(() => enqueue({ type: 'heartbeat' }), 15_000)
      void (async () => {
        try {
          const turn = await runTurn(budget, reservation!, wake.agent_id, wake.workspace_id, claim, env, turnController.signal)
          if (shouldCompleteWake(turn.outcome)) {
            await object.completeWake(wake.event_id)
            enqueue({ type: 'complete', run_id: wake.run_id })
            return
          }
          // The paid work is done but its report was not acknowledged. Keep the
          // payload so the retried wake replays it instead of re-running the
          // turn, and leave the event open: it is not committed.
          await object.recordPendingReport(wake.run_id, turn.report)
          await object.releaseWake(wake.event_id)
          enqueue({ type: 'error' })
        } catch (error) {
          await object.releaseWake(wake.event_id).catch((releaseError) => {
            // An unreleased wake is delivered again, so the next operator needs the
            // id and the failure that got here, not just "the turn did not finish".
            console.warn({
              event: 'run.stage', run_id: wake.run_id, event_id: wake.event_id,
              stage: 'wake_release_failed',
              reason: (error instanceof Error ? error.message : String(error)).slice(0, 120),
              release_reason: (releaseError instanceof Error ? releaseError.message : String(releaseError)).slice(0, 120),
            })
          })
          enqueue({ type: 'error' })
        } finally {
          reservation?.release()
          releaseTurn(wakeLane)
          if (heartbeat) clearInterval(heartbeat)
          request.signal.removeEventListener('abort', abortTurn)
          if (!streamClosed) {
            streamClosed = true
            controller.close()
          }
        }
      })()
    },
    cancel(reason) {
      streamClosed = true
      if (heartbeat) clearInterval(heartbeat)
      if (!turnController.signal.aborted) {
        turnController.abort(reason instanceof Error ? reason : new Error('Wake response cancelled'))
      }
    },
  })
  turnSlotTransferred = true
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' },
  })
  } finally {
    if (!turnSlotTransferred) {
      // Setup failed before the stream took ownership of the run's slots.
      reservation?.release()
      releaseTurn(wakeLane)
    }
  }
}

/**
 * `POST /v1/steer`: the backend's stateless relay of a message the owner sent
 * while a turn was already running.
 *
 * Nothing is kept on the Firmngin side of this path, so the only ordered copy is
 * the agent's Durable Object. That is why the answer is exact: `{accepted:true,
 * id}` for an input the run that claimed it will read (the same id for a retried
 * relay of the same `client_message_id`), or `409` for an input no running turn
 * can honour. A refusal is final for that message: the backend must not turn it
 * into a queued turn on its own, because the owner already moved past the run it
 * was written for.
 */
async function handleSteer(request: Request): Promise<Response> {
  const secret = await wakeSigningKey()
  const namespace = runtimeEnv?.WORKSPACE_AGENT
  if (!secret || !namespace) {
    return Response.json({ accepted: false, error: 'STEER_NOT_CONFIGURED' }, { status: 503 })
  }
  const contentLength = Number(request.headers.get('content-length') || 0)
  if (contentLength > STEER_BODY_LIMIT_BYTES) {
    return Response.json({ accepted: false, error: 'BODY_TOO_LARGE' }, { status: 413 })
  }
  let raw: Uint8Array
  try {
    raw = await readBoundedRequestBody(request, STEER_BODY_LIMIT_BYTES)
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json({ accepted: false, error: 'BODY_TOO_LARGE' }, { status: 413 })
    }
    return Response.json({ accepted: false, error: 'INVALID_STEER_BODY' }, { status: 400 })
  }

  let binding: WakeAuthBinding
  try {
    binding = await verifyWakeSignature(request, raw, secret)
  } catch (error) {
    // The verifier's reason is never echoed. The canonical string binds the path,
    // so a signature made for /v1/wake cannot be spent here.
    const status = error instanceof WakeAuthError ? error.status : 401
    return Response.json({ accepted: false, error: 'INVALID_STEER_SIGNATURE' }, { status })
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw))
  } catch {
    return Response.json({ accepted: false, error: 'INVALID_STEER_BODY' }, { status: 400 })
  }
  // The body is read only after the signature verified, and its workspace must be
  // the one that signature is for.
  const decision = parseSteerRequest(parsed, binding.workspaceId)
  if (!decision.ok) {
    return Response.json({ accepted: false, error: decision.error }, { status: decision.status })
  }

  const steer = decision.steer
  const object = namespace.getByName(durableObjectName(steer.workspace_id, steer.agent_id))
  let result: SteerAcceptResult
  try {
    result = await object.acceptSteer(steer)
  } catch (error) {
    // The object is unreachable, not the message refused: answer so the backend
    // retries the relay instead of queueing a second copy of the same draft.
    console.error('steer accept failed:', error instanceof Error ? error.message : error)
    return Response.json({ accepted: false, error: 'STEER_UNAVAILABLE' }, { status: 503, headers: { 'Retry-After': '2' } })
  }
  if (result.accepted) return Response.json(steerAccepted(result.id))
  return Response.json(steerRefused(result.error), { status: 409 })
}

/**
 * Desired schedules for one agent, as owned by the backend (`agent_schedules`).
 * An absent endpoint (older backend) is a no-op, not an error: DO sync turns on
 * as the only scheduler. Any other failure throws, because a schedule set this
 * call could not read is not an empty schedule set: answering the push with
 * `ok: true` left the Durable Object running yesterday's schedules with nothing
 * anywhere saying so.
 */
async function fetchDesiredSchedules(agentId: string, budget: SubrequestBudget): Promise<DesiredSchedule[] | null> {
  const response = await agentFetch(`/agents/${agentId}/schedules`, { method: 'GET' }, budget)
  if (!response.ok) {
    if (response.status === 404) return null
    throw new Error(`schedules endpoint returned HTTP ${response.status}`)
  }
  const payload: any = await response.json()
  return Array.isArray(payload?.data) ? payload.data : []
}

/** One agent to sync: exactly the fields the backend's schedule push carries. */
interface ScheduleSyncAgent {
  id: string
  workspace_id?: string
  config_revision?: number
}

/**
 * Pushes each agent's desired schedules into its named Durable Object
 * (`w:{workspace}:a:{agent}`). The object is created lazily here — never at
 * workspace/agent creation — and the sync is idempotent, so a repeated push
 * changes nothing.
 *
 * Returns the agent ids whose scheduling is now owned by a Durable Object and
 * whether any named agent could not be synced. A successful empty schedule sync
 * is still ownership: it deliberately means "no recurring work" and must never
 * fall through to the legacy hourly run. A failed one is not ownership: the
 * caller has to answer the push as retryable instead of reporting a converged
 * set it never reached.
 */
async function syncAgentDurableObjects(agents: ScheduleSyncAgent[], budget: SubrequestBudget): Promise<{ owned: Set<string>, failed: boolean }> {
  const owned = new Set<string>()
  let failed = false
  const namespace = runtimeEnv?.WORKSPACE_AGENT
  if (!namespace) {
    console.error('WORKSPACE_AGENT binding is missing: user schedules cannot run (no fallback scheduler exists)')
    return { owned, failed: true }
  }
  for (const agent of agents) {
    const workspaceId = String(agent.workspace_id || '').trim()
    if (!workspaceId) {
      // Older backends do not return the workspace id; the canonical object
      // name cannot be derived without it, so skip instead of inventing one.
      continue
    }
    try {
      const desired = await fetchDesiredSchedules(agent.id, budget)
      if (!scheduleSyncOwnsAgent(desired)) continue
      const stub = namespace.getByName(durableObjectName(workspaceId, agent.id))
      const result = await stub.syncSchedules(desired!, Number(agent.config_revision || 0))
      owned.add(agent.id)
      // Report provisioning/sync state so the dashboard can show the binding
      // without querying Cloudflare. Best-effort: a failure here never blocks
      // the schedule sync that already succeeded.
      try {
        await agentFetch(`/agents/${agent.id}/runtime-binding`, {
          method: 'POST',
          body: JSON.stringify({
            do_name: durableObjectName(workspaceId, agent.id),
            applied_config_version: result.applied_config_version,
          }),
        }, budget)
      } catch (error) {
        console.error(`runtime binding report failed for agent ${agent.id}:`, error instanceof Error ? error.message : error)
      }
      if (result.created || result.cancelled) {
        console.log(
          `durable object synced: agent=${agent.id} created=${result.created} cancelled=${result.cancelled} applied=${result.applied_version}`,
        )
      }
    } catch (error) {
      // One agent's schedules are not converged. The push names the agents whose
      // set changed, so the caller must learn that this one did not land rather
      // than read a 200 and consider the push delivered.
      failed = true
      console.error(`durable object sync failed for agent ${agent.id}:`, error instanceof Error ? error.message : error)
    }
  }
  return { owned, failed }
}

function applyEnv(env: Env) {
  runtimeEnv = env
  configureLogLevel(env)
  apiUrl = resolveBackendUrl(env)
  // One line per isolate: a region that forgot URL_BACKEND would otherwise keep
  // talking to Indonesia's backend without anyone noticing.
  if (!warnedDefaultBackend && apiUrl === DEFAULT_BACKEND_URL) {
    warnedDefaultBackend = true
    logWarn({
      event: 'runtime.configuration.default_backend',
      message: `URL_BACKEND is still the default ${DEFAULT_BACKEND_URL}; each region must set its own URL_BACKEND`,
    })
  }
  workerToken = env.WORKER_TOKEN || ''
  maxStepsEnv = env.MAX_STEPS || ''
  maxInteractiveTurnsEnv = env.MAX_INTERACTIVE_TURNS || ''
  maxBackgroundTurnsEnv = env.MAX_BACKGROUND_TURNS || ''
  toolConcurrencyEnv = env.TOOL_CONCURRENCY || ''
  steeringModeEnv = env.STEERING_MODE || ''
  followUpModeEnv = env.FOLLOWUP_MODE || ''
  agentEngine = String(env.AGENT_ENGINE || '').trim().toLowerCase() === 'builtin' ? 'builtin' : 'pi'
}

function isBaseConfigured(): boolean {
  return Boolean(workerToken) && Boolean(apiUrl) && !isPlaceholderToken(workerToken) &&
    Boolean(resolveModelApiKey(runtimeEnv || {}))
}

/** Schedules pushed per request: the backend replays the rest in the next push. */
const SCHEDULES_MAX_AGENTS = 20
/** 20 agents of `{id, workspace_id, config_revision}` never approach this. */
const SCHEDULES_BODY_LIMIT_BYTES = 8192

/** One resolver for the config gates and the diagnostic surface. */
function wakeCallback(): ResolvedWakeCallback {
  return resolveWakeCallbackUrl({
    baseUrl: runtimeEnv?.WORKER_BASE_URL,
    callbackUrl: runtimeEnv?.WAKE_CALLBACK_URL,
  })
}

/**
 * The single backend -> Worker signing key, used by the `/v1/wake` verifier and
 * by the `POST /v1/schedules` push. An explicit WAKE_SECRET wins so an existing
 * deployment keeps the key Firmngin already stored; otherwise the key is
 * derived from WORKER_TOKEN (see deriveWakeSigningKey). An explicit secret
 * outside 32-256 bytes is not silently replaced: it stays fail-closed. A
 * wizard placeholder is not a secret, so it falls through to the derived key.
 */
async function wakeSigningKey(): Promise<string> {
  const explicit = String(runtimeEnv?.WAKE_SECRET || '').trim()
  if (explicit && !isPlaceholderToken(explicit)) return explicit
  const token = String(runtimeEnv?.WORKER_TOKEN || '').trim()
  return isPlaceholderToken(token) ? '' : deriveWakeSigningKey(token)
}

async function isWakeConfigured(): Promise<boolean> {
  const wakeSecretBytes = new TextEncoder().encode(await wakeSigningKey()).byteLength
  return wakeSecretBytes >= 32 && wakeSecretBytes <= 256 && Boolean(wakeCallback().url || isOutboundTransport()) &&
    Boolean(runtimeEnv?.WORKSPACE_AGENT)
}

/**
 * The self-hosted runner asks the backend for work over a socket it opened, so
 * there is no callback URL to check — and no URL to get wrong.
 */
function isOutboundTransport(): boolean {
  return String(runtimeEnv?.WAKE_OUTBOUND || '').trim() === '1'
}

/**
 * Steering needs the signing key and the object, not the wake callback: the
 * backend is the caller on this path, so whether *it* can reach the Worker's
 * wake URL was settled when it dispatched the run.
 */
async function isSteerConfigured(): Promise<boolean> {
  const steeringSecretBytes = new TextEncoder().encode(await wakeSigningKey()).byteLength
  return steeringSecretBytes >= 32 && steeringSecretBytes <= 256 && Boolean(runtimeEnv?.WORKSPACE_AGENT)
}

// One registration per isolate per minute is enough for a manually installed
// Worker: a dashboard deploy never needs this call at all.
const HANDSHAKE_MIN_INTERVAL_MS = 60_000
let lastHandshakeAt = 0

/**
 * Outbound pairing for a Worker nobody provisioned for it: promotes the
 * workspace deployment pending→connected, refreshes the Worker credential row,
 * and reports the wake callback + signing key the backend cannot derive itself.
 * Idempotent and replay-safe (a nonce is sent for correlation only).
 */
async function handshake(trace: RuntimeTrace, budget: SubrequestBudget, env: Env): Promise<void> {
  const provider = deployedProvider(env)
  const wake = wakeCallback()
  const wakeConfigured = await isWakeConfigured()
  await traceRegistration(trace, apiUrl, workerToken, 'handshake', {
    runtime_version: WORKER_VERSION, nonce: crypto.randomUUID(),
    ...(provider ? { model_provider: provider } : {}),
    ...(wakeConfigured && wake.url ? { wake_url: wake.url, wake_secret: await wakeSigningKey() } : {}),
  }, budget)
}

/**
 * `POST /v1/schedules`: the backend's signed push naming the agents whose
 * schedule set changed. With no cron trigger this push is the only schedule-sync
 * trigger, so it runs the same per-agent Durable Object path a cron tick used to
 * run (syncAgentDurableObjects) instead of duplicating that logic.
 */
async function handleSchedules(request: Request, budget: SubrequestBudget): Promise<Response> {
  const secret = await wakeSigningKey()
  if (!secret || !runtimeEnv?.WORKSPACE_AGENT) {
    return Response.json({ ok: false, error: 'SCHEDULES_NOT_CONFIGURED' }, { status: 503 })
  }
  const contentLength = Number(request.headers.get('content-length') || 0)
  if (contentLength > SCHEDULES_BODY_LIMIT_BYTES) {
    return Response.json({ ok: false, error: 'BODY_TOO_LARGE' }, { status: 413 })
  }
  let raw: Uint8Array
  try {
    raw = await readBoundedRequestBody(request, SCHEDULES_BODY_LIMIT_BYTES)
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return Response.json({ ok: false, error: 'BODY_TOO_LARGE' }, { status: 413 })
    }
    return Response.json({ ok: false, error: 'INVALID_SCHEDULES_BODY' }, { status: 400 })
  }

  let binding: WakeAuthBinding
  try {
    binding = await verifyWakeSignature(request, raw, secret)
  } catch (error) {
    // The verifier's reason is never echoed: the caller only learns it was refused.
    const status = error instanceof WakeAuthError ? error.status : 401
    return Response.json({ ok: false, error: 'INVALID_WAKE_SIGNATURE' }, { status })
  }

  let parsed: { agents?: unknown }
  try {
    parsed = JSON.parse(new TextDecoder().decode(raw))
  } catch {
    return Response.json({ ok: false, error: 'INVALID_SCHEDULES_BODY' }, { status: 400 })
  }
  const agents = (Array.isArray(parsed?.agents) ? parsed.agents : null) as ScheduleSyncAgent[] | null
  if (!agents || agents.length > SCHEDULES_MAX_AGENTS) {
    return Response.json({ ok: false, error: 'INVALID_SCHEDULES_BODY' }, { status: 400 })
  }
  const signedWorkspace = binding.workspaceId.toLowerCase()
  for (const agent of agents) {
    // The push may only name agents of the workspace it is signed for, and every
    // id becomes part of a Durable Object name, so both must be real uuids.
    if (
      !isUuid(String(agent?.id || '')) || !isUuid(String(agent?.workspace_id || '')) ||
      String(agent.workspace_id).toLowerCase() !== signedWorkspace
    ) {
      return Response.json({ ok: false, error: 'INVALID_SCHEDULES_BODY' }, { status: 400 })
    }
  }

  const { owned, failed } = await syncAgentDurableObjects(agents, budget)
  if (failed) {
    return Response.json(
      { ok: false, error: 'SCHEDULE_SYNC_FAILED', agents: [...owned] },
      { status: 503, headers: { 'Retry-After': '60' } },
    )
  }
  return Response.json({ ok: true, agents: [...owned] })
}

export default {
  // GET / serves the illustration or health JSON. The paid-work ingress is the authenticated
  // POST /v1/wake route; schedule sync arrives as a signed POST /v1/schedules.
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    applyEnv(env)
    const trace = runtimeTrace(env, WORKER_VERSION, 'fetch')
    logRuntimeTrace(trace, 'runtime.invocation.start', { method: request.method }, false, 'debug')
    const requestURL = new URL(request.url)
    const route = classifyRuntimeRoute(request.method, requestURL.pathname, requestURL.search)
    if (route === 'method_not_allowed') {
      return Response.json({ ok: false, error: 'METHOD_NOT_ALLOWED' }, { status: 405, headers: { Allow: 'POST' } })
    }
    if (route === 'not_found') {
      return Response.json({ ok: false, error: 'NOT_FOUND' }, { status: 404 })
    }
    const baseConfigured = isBaseConfigured()
    const wakeConfigured = await isWakeConfigured()
    const wake = wakeCallback()
    // Reading existing conversations must not require a working model key.
    if (route === 'chat_storage') {
      if (!wakeConfigured || !env.CHAT_DB || !env.CHAT_FILES) {
        return Response.json({ ok: false, error: 'CHAT_STORAGE_UNAVAILABLE' }, { status: 503 })
      }
      return handleChatStorage(request, await wakeSigningKey(), env.CHAT_DB, env.CHAT_FILES)
    }
    if (route === 'wake') {
      if (!baseConfigured || !wakeConfigured) {
        logRuntimeTrace(trace, 'runtime.configuration.invalid', {}, true)
        return Response.json({ ok: false, error: 'WAKE_NOT_CONFIGURED' }, { status: 503 })
      }
      // Execution stays attached to the streaming request lifetime. It must
      // never move to waitUntil after an early 202 response. The budget lives
      // exactly as long as this request/stream.
      return await handleWake(request, createSubrequestBudget(env.SUBREQUEST_BUDGET), env)
    }
    if (route === 'schedules') {
      if (!baseConfigured || !wakeConfigured) {
        logRuntimeTrace(trace, 'runtime.configuration.invalid', {}, true)
        return Response.json({ ok: false, error: 'SCHEDULES_NOT_CONFIGURED' }, { status: 503 })
      }
      // Bounded work in the response itself: the backend waits for its answer.
      return await handleSchedules(request, createSubrequestBudget(env.SUBREQUEST_BUDGET))
    }
    if (route === 'steer') {
      // One signature check, one object call, no backend request: the whole path
      // stays inside this invocation and inside the owner's account.
      if (!(await isSteerConfigured())) {
        logRuntimeTrace(trace, 'runtime.configuration.invalid', {}, true)
        return Response.json({ accepted: false, error: 'STEER_NOT_CONFIGURED' }, { status: 503 })
      }
      return await handleSteer(request)
    }
    // Health stays read-only for work: it never claims, syncs, or starts a model
    // turn. It does carry registration for a manually installed Worker (a
    // dashboard deploy derives the same callback on its own), because with no
    // cron this probe is the first thing anyone sends and there is no other
    // trigger. Throttled per isolate and best-effort, so a probe always answers.
    if (baseConfigured && Date.now() - lastHandshakeAt > HANDSHAKE_MIN_INTERVAL_MS) {
      lastHandshakeAt = Date.now()
      ctx.waitUntil(
        handshake(trace, createSubrequestBudget(env.SUBREQUEST_BUDGET), env).catch((error) => {
          logThrottled('error', 'worker_handshake_failed', {
            event: 'runtime.handshake.failed',
            reason: error instanceof Error ? error.message : String(error),
          })
        }),
      )
    }
    const accept = request.headers.get('Accept') ?? ''
    if (accept.split(',').some(type => type.trim().toLowerCase() === 'text/html')) {
      return new Response(landingHTML, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', Vary: 'Accept' },
      })
    }
    return Response.json({
      ok: true,
      version: WORKER_VERSION,
      environment: String(env.ENVIRONMENT || '').toLowerCase() === 'development' ? 'development' : 'production',
      backend: apiUrl,
      token_configured: !isPlaceholderToken(workerToken),
      configured: baseConfigured,
      model_provider: deployedProvider(env) || undefined,
      wake_configured: wakeConfigured,
      chat_storage_ready: Boolean(env.CHAT_DB && env.CHAT_FILES),
      wake_url_source: wake.source,
      // Inbound (a signed URL the backend calls) or outbound (one socket this
      // process opened). The backend's selfhost probe reads the health document
      // and now has an answer for both.
      wake_transport: isOutboundTransport() ? 'outbound' : 'inbound',
    }, { headers: { Vary: 'Accept' } })
  },
}
