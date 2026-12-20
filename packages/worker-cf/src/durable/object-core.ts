/**
 * The agent object's decisions, platform-neutral — the whole body of what used
 * to be `durable/agent.ts`, so the Cloudflare Durable Object (`agent.ts`) and
 * the self-hosted Node object (`packages/agent-selfhost/src/object.ts`) run the
 * SAME code instead of two implementations that drift.
 *
 * One object per `(workspace_id, agent_id)`, addressed by
 * `w:{workspace_id}:a:{agent_id}`. Its ONLY jobs are:
 *   - durable identity + tiny state (applied schedule version, last wake),
 *   - the recurring schedules (the platform's SQLite-backed scheduler),
 *   - turning a fired schedule into an idempotent enqueue call to Firmngin.
 *
 * It deliberately does NOT hold chat history, long-poll, or the model call:
 * those stay on the run queue + Worker engine (plan §2.1 "Tidak menangani:
 * ... long polling, heavy LLM wait", §6.4). A scheduler callback must be short
 * and idempotent because the platform may replay it after eviction.
 *
 * More things live here because nothing else can order or remember them, and
 * none stores a token, a provider key or a model call:
 *   - the **steer inbox** (src/runtime/steer-inbox.ts): the owner's message that
 *     arrives mid-turn, accepted only for a live interactive turn, deduped by the
 *     backend's `client_message_id` and drained oldest first,
 *   - the **run journal** (src/runtime/tool-journal.ts): durable progress, the
 *     intent/outcome of each tool call, and the owner's stop, so a re-dispatched
 *     wake resumes work instead of re-spending it,
 *   - the **approval checkpoint** (src/runtime/approval.ts): the one pending call
 *     an approved re-dispatch executes, with the arguments the owner decided on,
 *   - the **model response cache** (src/runtime/model-cache.ts): bounded per-step
 *     model replies for one run, so a re-dispatch replays a step instead of
 *     paying the provider for the same request again.
 *
 * Everything platform-specific arrives through `WorkspaceAgentObjectHost`: the
 * storage handle, the scheduler, this object's name, the backend call and the
 * clock. Nothing here imports a platform module, so both hosts execute it (the
 * `.ts` extensions on its own imports are for the Node host, which requires
 * one where the Worker's bundler does not).
 */

import {
  clearPendingReportState,
  pendingReportFor,
  recordPendingReportState,
  type PendingReportState,
  type PendingRunReport,
} from '../runtime/pending-report.ts'
import type { TerminalRunReport } from '../runtime/turn.ts'
import {
  approvalCheckpointFor,
  clearApprovalCheckpointState,
  recordApprovalCheckpointState,
  type ApprovalCheckpoint,
  type ApprovalState,
} from '../runtime/approval.ts'
import {
  authorizeWakeState,
  completeWakeState,
  releaseWakeState,
  type WakeSecurityState,
} from '../runtime/wake-security.ts'
import type { SteerAcceptResult } from '../runtime/steer-inbox.ts'
import {
  acceptSteer as acceptSteerState,
  cancelSteerTurn as cancelSteerTurnState,
  closeSteerTurn as closeSteerTurnState,
  deleteSteerInbox,
  drainSteers as drainSteerState,
  openSteerTurn as openSteerTurnState,
  type SteerInboxState,
  type SteerItem,
} from '../runtime/steer-inbox.ts'
import {
  RunJournalStorage,
  type IntentDecision,
  type JournalClaim,
  type JournalTxn,
  type RunJournal,
} from '../runtime/tool-journal.ts'
import {
  liveRunModelCache,
  recordModelStepState,
  runModelCacheKey,
  type CachedModelStep,
  type RunModelCacheState,
} from '../runtime/model-cache.ts'
import { DEFAULT_TIME_ZONE, normalizeTimeZone, nextCronOccurrenceMs } from '../runtime/timezone.ts'

/** One desired schedule as owned by the backend (`agent_schedules`). */
export interface DesiredSchedule {
  schedule_id: string
  name: string
  kind: 'cron' | 'interval' | 'once'
  /** Cron expression, evaluated on `timezone`'s wall clock. */
  cron?: string
  /**
   * The IANA zone the cron expression is authored in (`Asia/Jakarta`). Absent or
   * unusable means UTC, and the object says so instead of guessing the host's
   * zone: a self-hosted container usually runs in UTC and an owner usually does
   * not.
   */
  timezone?: string
  interval_seconds?: number
  /** Single firing instant (epoch ms) for a `once` schedule. */
  run_at_ms?: number
  payload?: Record<string, unknown>
  enabled: boolean
  desired_version: number
}

export interface ScheduleSyncResult {
  agent_id: string
  applied_version: number
  applied_config_version: number
  created: number
  cancelled: number
  unchanged: number
}

export interface RuntimeState {
  object_name: string
  agent_id: string
  workspace_id: string
  applied_version: number
  applied_config_version: number
  last_wake_at: string | null
  schedules: Array<{ id: string, schedule_id: string, type: string, next_time: number | null }>
}

export interface DueRunPayload extends Record<string, unknown> {
  workspace_id: string
  agent_id: string
  schedule_id: string
  schedule_name?: string
  /**
   * Present only on a zone-authored cron row: the recurrence and the zone it is
   * evaluated in, so the dated occurrence this row carries can arm the next one.
   * A UTC cron keeps its recurrence on the row itself (`Schedule.cron`).
   */
  cron?: string
  timezone?: string
}

const APPLIED_VERSION_KEY = 'applied_version'
const APPLIED_CONFIG_VERSION_KEY = 'applied_config_version'
const LAST_WAKE_KEY = 'last_wake_at'
const WAKE_SECURITY_KEY = 'wake_security_v1'
const PENDING_REPORTS_KEY = 'pending_reports_v1'
const STEER_INBOX_KEY = 'steer_inbox_v1'
const APPROVAL_CHECKPOINTS_KEY = 'approval_checkpoints_v1'
const SCHEDULE_WATERMARK_KEY = 'schedule_watermark_v1'
/** Bound on the per-schedule fence map: an agent's live schedules plus headroom. */
const MAX_SCHEDULE_WATERMARKS = 64

export function durableObjectName(workspaceID: string, agentID: string): string {
  return `w:${workspaceID}:a:${agentID}`
}

/** The transaction handle the object's storage hands a `transaction` closure. */
export interface ObjectTxn {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
}

/** `ctx.storage` as far as this object uses it. */
export interface ObjectStore {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  transaction<T>(fn: (txn: ObjectTxn) => Promise<T>): Promise<T>
}

/**
 * One armed schedule, as the platform scheduler reports it: `time` is unix
 * SECONDS, and `payload` is whatever the object gave it when arming.
 */
export interface ObjectSchedule {
  id: string
  callback: string
  payload?: any
  type: string
  time?: number
  cron?: string
  intervalSeconds?: number
}

/** The four scheduler operations this object uses. */
export interface ObjectScheduler {
  list(): Promise<ObjectSchedule[]>
  set(
    when: Date | number | string,
    callback: string,
    payload: Record<string, unknown>,
    options?: { idempotent?: boolean },
  ): Promise<unknown>
  every(
    intervalSeconds: number,
    callback: string,
    payload: Record<string, unknown>,
    options?: { idempotent?: boolean },
  ): Promise<unknown>
  cancel(id: string): Promise<boolean>
}

export interface WorkspaceAgentObjectHost {
  /** `ctx.storage` on Cloudflare, one SQLite object scope on Node. */
  storage: ObjectStore
  scheduler: ObjectScheduler
  /**
   * Arms the platform's scheduler and runs the object's boot hooks — the
   * Cloudflare `lifecycle.start()`, which is what used to be called here.
   * Idempotent, and a concurrent second call joins the first.
   */
  start(): Promise<void>
  /**
   * `ctx.id.name` (`w:{workspace}:a:{agent}`) as the platform reports it. A
   * function, not a value, because the Durable Object half must raise for an
   * unnamed object at the same call it always did — reading it here, never in a
   * constructor, is what keeps `getRuntimeState()` and `identity()` identical.
   */
  name(): string
  /**
   * The backend call an enqueue makes, already carrying the URL and the
   * credential. `null` when this object has no backend to call (no URL or no
   * token), which is the early return the schedule callback always had.
   */
  fetchJson(method: string, path: string, body: unknown): Promise<{ ok: boolean, status: number, body: any } | null>
  now(): number
}

export class WorkspaceAgentObject {
  constructor(private readonly host: WorkspaceAgentObjectHost) {}

  /** Durable replay/rate/event gate for authenticated realtime wakes. */
  async authorizeWake(input: {
    workspace_id: string
    agent_id: string
    event_id: string
    nonce: string
    now: number
  }): Promise<{ accepted: boolean, duplicate: boolean, duplicate_completed: boolean, rate_limited: boolean }> {
    const identity = this.identity()
    if (input.workspace_id !== identity.workspaceID || input.agent_id !== identity.agentID) {
      return { accepted: false, duplicate: false, duplicate_completed: false, rate_limited: false }
    }
    return await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<WakeSecurityState>(WAKE_SECURITY_KEY)
      const decision = authorizeWakeState(current, input.nonce, input.event_id, input.now)
      await txn.put(WAKE_SECURITY_KEY, decision.state)
      return {
        accepted: decision.accepted,
        duplicate: decision.duplicate,
        duplicate_completed: decision.duplicateCompleted,
        rate_limited: decision.rateLimited,
      }
    })
  }

  async completeWake(eventId: string): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      const current = (await txn.get<WakeSecurityState>(WAKE_SECURITY_KEY)) || { nonces: {}, events: {}, requests: [] }
      await txn.put(WAKE_SECURITY_KEY, completeWakeState(current, eventId, this.host.now()))
    })
  }

  async releaseWake(eventId: string): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      const current = (await txn.get<WakeSecurityState>(WAKE_SECURITY_KEY)) || { nonces: {}, events: {}, requests: [] }
      await txn.put(WAKE_SECURITY_KEY, releaseWakeState(current, eventId))
    })
  }

  /**
   * Durable fence for a turn that finished but whose terminal report was never
   * acknowledged. The next wake for this run replays the report instead of
   * re-entering the turn, so a retry cannot re-spend the user's model key.
   */
  async getPendingReport(runId: string): Promise<PendingRunReport | null> {
    const state = await this.host.storage.get<PendingReportState>(PENDING_REPORTS_KEY)
    return pendingReportFor(state, runId, this.host.now())
  }

  async recordPendingReport(runId: string, report: TerminalRunReport): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<PendingReportState>(PENDING_REPORTS_KEY)
      await txn.put(PENDING_REPORTS_KEY, recordPendingReportState(current, runId, report, this.host.now()))
    })
  }

  async clearPendingReport(runId: string): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<PendingReportState>(PENDING_REPORTS_KEY)
      await txn.put(PENDING_REPORTS_KEY, clearPendingReportState(current, runId, this.host.now()))
    })
  }

  // -------------------------------------------------------------------------
  // Approval checkpoint: a parked turn's pending call, kept by the runtime.
  // The backend owns the question and the decision; this is the call the
  // approved re-dispatch executes, with the exact arguments the owner saw.
  // -------------------------------------------------------------------------

  async getApprovalCheckpoint(input: { run_id: string }): Promise<ApprovalCheckpoint | null> {
    const state = await this.host.storage.get<ApprovalState>(APPROVAL_CHECKPOINTS_KEY)
    return approvalCheckpointFor(state, String(input.run_id || ''), this.host.now())
  }

  async parkApprovalCheckpoint(input: {
    run_id: string
    checkpoint_id: string
    tool: string
    call_name: string
    args: unknown
    call_id: string
    seq: number
  }): Promise<void> {
    const runId = String(input.run_id || '')
    if (!runId) return
    await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<ApprovalState>(APPROVAL_CHECKPOINTS_KEY)
      const checkpoint: ApprovalCheckpoint = {
        checkpoint_id: input.checkpoint_id,
        tool: input.tool,
        call_name: input.call_name,
        args: input.args,
        call_id: input.call_id,
        seq: input.seq,
        created_at: this.host.now(),
      }
      await txn.put(APPROVAL_CHECKPOINTS_KEY, recordApprovalCheckpointState(current, runId, checkpoint, this.host.now()))
    })
  }

  async clearApprovalCheckpoint(input: { run_id: string }): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<ApprovalState>(APPROVAL_CHECKPOINTS_KEY)
      if (!current) return
      const next = clearApprovalCheckpointState(current, String(input.run_id || ''), this.host.now())
      await txn.put(APPROVAL_CHECKPOINTS_KEY, next)
    })
  }

  // -------------------------------------------------------------------------
  // Steer inbox: the owner's mid-turn message, ordered and deduped here.
  // The backend keeps no copy, so a refusal is always a fact about the run.
  // -------------------------------------------------------------------------

  /**
   * Registers this turn as the thread's live steer target. Called before the
   * turn's first model request, which is what makes a later accept possible at
   * all: a steer that arrives before a turn exists is refused (`NOT_ACTIVE`) and
   * the backend queues the message normally.
   */
  async openSteerTurn(input: {
    workspace_id: string
    agent_id: string
    conversation_id: string
    run_id: string
    lane: string
  }): Promise<{ opened: boolean }> {
    if (!this.owns(input.workspace_id, input.agent_id)) return { opened: false }
    return await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      const decision = openSteerTurnState(current, {
        conversation_id: input.conversation_id,
        run_id: input.run_id,
        lane: input.lane,
      }, this.host.now())
      await txn.put(STEER_INBOX_KEY, decision.state)
      return { opened: decision.opened }
    })
  }

  /**
   * Accepts one relayed steer. The answer is the wire answer: an id that a
   * retried relay of the same `client_message_id` gets back unchanged, or the
   * reason the run cannot take it (which the backend answers as 409).
   */
  async acceptSteer(input: {
    workspace_id: string
    agent_id: string
    conversation_id: string
    run_id: string
    client_message_id: string
    content: string
  }): Promise<SteerAcceptResult> {
    if (!this.owns(input.workspace_id, input.agent_id)) return { accepted: false, error: 'NOT_ACTIVE' }
    return await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      const decision = acceptSteerState(current, {
        workspace_id: input.workspace_id,
        agent_id: input.agent_id,
        conversation_id: input.conversation_id,
        run_id: input.run_id,
        client_message_id: input.client_message_id,
        content: input.content,
      }, this.host.now())
      if (decision.state !== current) await txn.put(STEER_INBOX_KEY, decision.state)
      return decision.result
    })
  }

  /**
   * Hands the turn its next accepted inputs, oldest first, and removes them: a
   * drained item is one the loop is about to send to the model, and an item still
   * in the box is one no turn has seen.
   */
  async drainSteers(input: {
    conversation_id: string
    run_id: string
    limit?: number
  }): Promise<{ items: SteerItem[] }> {
    return await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      const decision = drainSteerState(current, {
        conversation_id: input.conversation_id,
        run_id: input.run_id,
        limit: input.limit,
      }, this.host.now())
      if (decision.items.length) await txn.put(STEER_INBOX_KEY, decision.state)
      return { items: decision.items }
    })
  }

  /**
   * The turn reached the boundary past which it will make no further request:
   * intake closes with that decision, so nothing more is accepted for this run,
   * and what was accepted and never drained goes with it — no turn of this run
   * will read it (`closeSteerTurn` in the inbox state machine).
   */
  async closeSteerTurn(input: { conversation_id: string, run_id: string }): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      if (!current) return
      const next = closeSteerTurnState(current, input, this.host.now())
      if (next !== current) await txn.put(STEER_INBOX_KEY, next)
    })
  }

  /**
   * The owner stopped this run: intake closes and the thread's undelivered items
   * go with it. They were corrections to an answer that is no longer coming.
   */
  async cancelSteerTurn(input: { conversation_id: string, run_id: string }): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      if (!current) return
      await txn.put(STEER_INBOX_KEY, cancelSteerTurnState(current, input, this.host.now()))
    })
  }

  /**
   * Deletion hook: one thread's fence and items, or every steer this agent holds.
   * Dedupe keys are left to their TTL — they carry no content, and forgetting one
   * early would let a relayed retry enqueue a duplicate.
   */
  async deleteSteerState(input: { conversation_id?: string } = {}): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      if (!current) return
      await txn.put(STEER_INBOX_KEY, deleteSteerInbox(current, String(input.conversation_id || ''), this.host.now()))
    })
  }

  // -------------------------------------------------------------------------
  // Run journal: durable progress and the replay fence for one run.
  // Reads, decisions and writes happen inside the object's own transaction, so
  // two turns claiming the same call see one winner and one refusal.
  // -------------------------------------------------------------------------

  /** The run's journal header, or null when this run has never written one. */
  async readRunJournal(input: { run_id: string }): Promise<RunJournal | null> {
    return await this.host.storage.transaction(async (txn) => {
      return await runJournalStorage(txn).read(String(input.run_id || ''), this.host.now())
    })
  }

  /**
   * Write-ahead intent, atomic with the decision: `execute`, `cached`, `resend` or
   * `blocked`. The caller acts on this answer, never on a decision it made itself
   * from an earlier read, so a simultaneous duplicate claim cannot also execute.
   */
  async claimToolEffect(input: JournalClaim): Promise<IntentDecision> {
    const claim: JournalClaim = { ...input, run_id: String(input.run_id || '') }
    if (!claim.run_id) return { action: 'blocked', reason: 'unavailable' }
    return await this.host.storage.transaction(async (txn) => {
      return await runJournalStorage(txn).claim(claim, this.host.now())
    })
  }

  /**
   * Pins one paid call's idempotency id, atomically and per call. Answers the id the
   * request must send: the one already recorded for this call when there is one, so a
   * concurrent duplicate is settled instead of charged again.
   */
  async pinToolRequestId(input: {
    run_id: string
    conversation_id?: string
    key: string
    attempt_id: string
    request_id: string
  }): Promise<{ request_id: string }> {
    return await this.host.storage.transaction(async (txn) => {
      return await runJournalStorage(txn).pinRequestId({
        ...input,
        run_id: String(input.run_id || ''),
      }, this.host.now())
    })
  }

  /** How the tool call ended, with the head of its result. */
  async recordToolOutcome(input: {
    run_id: string
    conversation_id?: string
    key: string
    call_id?: string
    tool: string
    attempt_id?: string
    text: string
    is_error: boolean
  }): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      await runJournalStorage(txn).outcome(input, this.host.now())
    })
  }

  /** Assistant turns this attempt completed: durable structured progress. */
  async recordRunProgress(input: { run_id: string, conversation_id?: string, turns: number }): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      await runJournalStorage(txn).progress(input, this.host.now())
    })
  }

  /** The owner stopped the run; a later wake reports it instead of executing. */
  async markRunCancelled(input: { run_id: string, conversation_id?: string }): Promise<void> {
    await this.host.storage.transaction(async (txn) => {
      await runJournalStorage(txn).cancel(input, this.host.now())
    })
  }

  /** Deletion hook for one run's journal: its header and every record it owns. */
  async deleteRunJournal(input: { run_id: string }): Promise<void> {
    const runId = String(input.run_id || '')
    await this.host.storage.transaction(async (txn) => {
      // `forget` also drops the run's model cache key (`runKeys`).
      await runJournalStorage(txn).forget(runId)
    })
  }

  // -------------------------------------------------------------------------
  // Model response cache: bounded per-step assistant replies for one run.
  // Best effort by design — a cache miss only costs a provider request.
  // -------------------------------------------------------------------------

  /** The run's cached steps, or null when it has none (or they expired). */
  async getRunModelCache(input: { run_id: string }): Promise<RunModelCacheState | null> {
    const runId = String(input?.run_id || '')
    if (!runId) return null
    const state = await this.host.storage.get<RunModelCacheState>(runModelCacheKey(runId))
    return liveRunModelCache(state, this.host.now())
  }

  /**
   * Records one assistant reply for the request digest that produced it.
   * A duplicate digest, a full cache or an oversized message is a no-op: the
   * cache never evicts an earlier step and never stores a truncated reply.
   */
  async recordRunModelStep(input: { run_id: string, digest: string, message: CachedModelStep['message'] }): Promise<void> {
    const runId = String(input?.run_id || '')
    if (!runId) return
    await this.host.storage.transaction(async (txn) => {
      const key = runModelCacheKey(runId)
      const current = await txn.get<RunModelCacheState>(key)
      const next = recordModelStepState(
        current,
        runId,
        { digest: String(input?.digest || ''), message: input?.message },
        this.host.now(),
      )
      if (next) await txn.put(key, next)
    })
  }

  /** Drops one run's cached model steps. */
  async clearRunModelCache(input: { run_id: string }): Promise<void> {
    const runId = String(input?.run_id || '')
    if (!runId) return
    await this.host.storage.transaction(async (txn) => {
      await txn.delete(runModelCacheKey(runId))
    })
  }

  /**
   * Replaces this agent's recurring schedules with the backend's desired state.
   * Idempotent: a no-op sync creates and cancels nothing. Unrelated schedules
   * on the object are never touched (they would be a different callback).
   */
  async syncSchedules(desired: DesiredSchedule[], configRevision = 0): Promise<ScheduleSyncResult> {
    await this.host.start()
    const identity = this.identity()

    const wanted = new Map<string, DesiredSchedule>()
    for (const item of desired) {
      if (!item?.schedule_id) continue
      if (item.enabled) wanted.set(item.schedule_id, item)
    }

    const existing = await this.host.scheduler.list()
    const existingByScheduleID = new Map<string, ObjectSchedule>()
    let cancelled = 0
    for (const schedule of existing) {
      if (schedule.callback !== 'enqueueDueRun') continue
      const payload = (schedule.payload || {}) as DueRunPayload
      const scheduleID = String(payload.schedule_id || '')
      if (!scheduleID) continue
      const target = wanted.get(scheduleID)
      if (target && sameSignature(schedule, target)) {
        existingByScheduleID.set(scheduleID, schedule)
        continue
      }
      // Gone, disabled, or changed: drop it and re-create below when wanted.
      if (await this.host.scheduler.cancel(schedule.id)) cancelled++
    }

    let created = 0
    let unchanged = 0
    let skipped = 0
    for (const [scheduleID, target] of wanted) {
      if (existingByScheduleID.has(scheduleID)) {
        unchanged++
        continue
      }
      const payload: DueRunPayload = {
        workspace_id: identity.workspaceID,
        agent_id: identity.agentID,
        schedule_id: scheduleID,
        schedule_name: target.name,
        ...(target.payload || {}),
      }
      const options = { idempotent: true }
      try {
        if (target.kind === 'once') {
          const runAt = Number(target.run_at_ms || 0)
          // A once schedule with no instant cannot be represented; the backend
          // rejects it at authoring, so this only guards a stale payload.
          if (!Number.isFinite(runAt) || runAt <= 0) continue
          await this.host.scheduler.set(new Date(runAt), 'enqueueDueRun', payload, options)
        } else if (target.kind === 'interval') {
          const seconds = Math.max(1, Math.floor(Number(target.interval_seconds || 0)))
          await this.host.scheduler.every(seconds, 'enqueueDueRun', payload, options)
        } else {
          const cron = String(target.cron || '').trim()
          if (!cron) continue
          const zone = normalizeTimeZone(target.timezone)
          if (zone === DEFAULT_TIME_ZONE) {
            // The plain path, unchanged: a UTC cron is armed as a cron, and both
            // platforms evaluate it in UTC.
            await this.host.scheduler.set(cron, 'enqueueDueRun', payload, options)
          } else {
            // A cron authored on the owner's clock is not a UTC cron: a platform
            // cron would drift by an hour twice a year. The object therefore owns
            // the instant — this occurrence is armed as a dated row, and
            // `enqueueDueRun` arms the next one from the recurrence in the payload.
            // Same arithmetic on both hosts, because it is the same code.
            const next = nextCronOccurrenceMs(cron, zone, this.host.now())
            await this.host.scheduler.set(
              new Date(next),
              'enqueueDueRun',
              { ...payload, cron, timezone: zone },
              options,
            )
          }
        }
      } catch (error) {
        // One unparseable expression must not abort the whole sync: the other
        // schedules still converge, and the backend's authoring validation is
        // what keeps this from happening (see normalizeAgentScheduleCron).
        console.error(
          `schedule ${scheduleID} skipped: ${error instanceof Error ? error.message : error}`,
        )
        skipped++
        continue
      }
      created++
    }

    const appliedVersion = desired.reduce((max, item) => Math.max(max, Number(item.desired_version || 0)), 0)
    const appliedConfigVersion = Math.max(0, Math.floor(Number(configRevision) || 0))
    await this.host.storage.put(APPLIED_VERSION_KEY, appliedVersion)
    await this.host.storage.put(APPLIED_CONFIG_VERSION_KEY, appliedConfigVersion)

    if (skipped) {
      console.error(`${skipped} schedule(s) could not be applied`)
    }

    return {
      agent_id: identity.agentID,
      applied_version: appliedVersion,
      applied_config_version: appliedConfigVersion,
      created,
      cancelled,
      unchanged,
    }
  }

  /** Small durable state for the backend's `agent_runtime_bindings` row. */
  async getRuntimeState(): Promise<RuntimeState> {
    await this.host.start()
    const identity = this.identity()
    const appliedVersion = Number((await this.host.storage.get<number>(APPLIED_VERSION_KEY)) || 0)
    const appliedConfigVersion = Number((await this.host.storage.get<number>(APPLIED_CONFIG_VERSION_KEY)) || 0)
    const lastWakeAt = (await this.host.storage.get<string>(LAST_WAKE_KEY)) || null
    const schedules = (await this.host.scheduler.list())
      .filter((schedule) => schedule.callback === 'enqueueDueRun')
      .map((schedule) => ({
        id: schedule.id,
        schedule_id: String((schedule.payload as DueRunPayload | undefined)?.schedule_id || ''),
        type: String(schedule.type || ''),
        next_time: typeof schedule.time === 'number' ? schedule.time : null,
      }))
    return {
      object_name: this.host.name() || '',
      agent_id: identity.agentID,
      workspace_id: identity.workspaceID,
      applied_version: appliedVersion,
      applied_config_version: appliedConfigVersion,
      last_wake_at: lastWakeAt,
      schedules,
    }
  }

  // -------------------------------------------------------------------------
  // Schedule callback: enqueue only. The backend owns run creation + dedupe.
  // -------------------------------------------------------------------------

  /**
   * The scheduler's `enqueueDueRun` callback — registered by each platform on
   * its own scheduler, and deliberately not part of the RPC surface.
   */
  async enqueueDueRun(payload: DueRunPayload, schedule: ObjectSchedule | undefined): Promise<void> {
    const agentID = String(payload?.agent_id || this.identity().agentID)
    const scheduleID = String(payload?.schedule_id || '')
    if (!agentID || !scheduleID) return

    // A zone-authored cron is a chain of dated occurrences, and the next link is
    // armed BEFORE anything is sent: an enqueue that fails, times out or is
    // retried can then never end the recurrence. The arm is idempotent, so a
    // retry of this same occurrence collapses onto the row the first attempt
    // already created instead of adding a second one.
    await this.armNextCronOccurrence(payload, schedule)

    // The occurrence timestamp must be stable across a retried callback so the
    // backend can collapse replays into one run. The scheduler's stored time is
    // the occurrence it just fired; when it is not plausible, fall back to the
    // current minute bucket (cron precision). The backend additionally rejects
    // any occurrence at or before its own `last_occurrence_at`.
    const occurrence = occurrenceAt(schedule, this.host.now())
    const occurrenceMs = Date.parse(occurrence)

    // Durable per-schedule fence: an occurrence at or before the last one the
    // backend accepted is a replay (or a stale callback) and is a no-op here.
    const watermarks = await this.host.storage.get<ScheduleWatermarkState>(SCHEDULE_WATERMARK_KEY)
    if (Number.isFinite(occurrenceMs) && (watermarks?.[scheduleID] ?? 0) >= occurrenceMs) return

    const result = await this.host.fetchJson('POST', `/agents/${agentID}/scheduled-runs`, {
      schedule_id: scheduleID,
      occurrence_at: occurrence,
    })
    // No backend URL or no token: nothing was sent, and the Worker never wrote
    // a wake stamp for a call it did not make (agent.ts returned before both).
    if (!result) return
    await this.host.storage.put(LAST_WAKE_KEY, new Date(this.host.now()).toISOString())

    if (!result.ok) {
      // 409/429 are expected (duplicate occurrence, agent busy/paused); only a
      // 401/403 means the credential is gone and must surface loudly. The
      // watermark stays behind a failed attempt: the occurrence may never have
      // been recorded, and a replay must still be able to send it.
      if (result.status === 401 || result.status === 403) {
        console.error('scheduled enqueue rejected:', result.status, JSON.stringify(result.body ?? null).slice(0, 200))
      }
      return
    }
    // Advance only after the backend accepted the occurrence: a replay of an
    // accepted one is fenced locally, while a lost response still relies on the
    // backend's own dedupe rather than skipping a genuinely never-sent occurrence.
    if (Number.isFinite(occurrenceMs)) {
      await recordScheduleWatermark(this.host.storage, scheduleID, occurrenceMs)
    }
    console.log(`scheduled enqueue accepted: agent=${agentID} schedule=${scheduleID} occurrence=${occurrence}`)
  }

  /**
   * The occurrence after a row that never ran: the self-hosted loop skips an
   * occurrence that came due while the process was down for longer than
   * `SCHEDULE_CATCHUP_MAX`, and a chain of dated occurrences would end there.
   * Its row is already consumed by the claim, so this arms the successor — the
   * same arithmetic `enqueueDueRun` runs when the occurrence does fire.
   *
   * Cloudflare never calls it: an alarm fires late rather than not at all.
   */
  async rearmOccurrence(payload: DueRunPayload, schedule: ObjectSchedule | undefined): Promise<void> {
    await this.armNextCronOccurrence(payload, schedule)
  }

  /**
   * Arms the next occurrence of a zone-authored cron row, or does nothing for a
   * row whose recurrence the platform already holds (a UTC cron, an interval).
   * The instant comes from the fired occurrence, not from "now", so a late fire
   * does not shift the owner's daily time.
   */
  private async armNextCronOccurrence(payload: DueRunPayload, schedule: ObjectSchedule | undefined): Promise<void> {
    const cron = String(payload?.cron || '').trim()
    const zone = normalizeTimeZone(payload?.timezone)
    if (!cron || zone === DEFAULT_TIME_ZONE) return
    const firedAtMs = Number(schedule?.time || 0) * 1000
    const from = Number.isFinite(firedAtMs) && firedAtMs > 0 ? firedAtMs : this.host.now()
    try {
      const next = nextCronOccurrenceMs(cron, zone, from)
      await this.host.scheduler.set(new Date(next), 'enqueueDueRun', { ...payload }, { idempotent: true })
    } catch (error) {
      // An unparseable recurrence is the authoring step's bug, and it must not
      // take the enqueue that is still owed for this occurrence with it.
      console.error(`schedule ${String(payload?.schedule_id || '')} could not re-arm: ${error instanceof Error ? error.message : error}`)
    }
  }

  /** Whether an RPC names this object's own workspace and agent. */
  private owns(workspaceId: string, agentId: string): boolean {
    const identity = this.identity()
    return String(workspaceId || '') === identity.workspaceID && String(agentId || '') === identity.agentID
  }

  /**
   * Identity comes from the object name (`w:{workspace}:a:{agent}`), never from
   * user-supplied payload: the platform reads it back as the object's name.
   */
  private identity(): { workspaceID: string, agentID: string } {
    const name = String(this.host.name() || '')
    const match = /^w:([^:]+):a:([^:]+)$/.exec(name)
    if (!match) return { workspaceID: '', agentID: '' }
    return { workspaceID: match[1], agentID: match[2] }
  }
}

/**
 * The object's transaction, narrowed to the four operations the journal needs
 * (get / put / delete, all inside one atomic closure). The journal module stays
 * free of platform types, and both hosts' transactions are exactly this shape.
 */
function journalTxn(txn: unknown): JournalTxn {
  return txn as JournalTxn
}

/** The journal plus the run's model cache key: one sweep deletes both. */
function runJournalStorage(txn: unknown): RunJournalStorage {
  return new RunJournalStorage(journalTxn(txn), (runId) => [runModelCacheKey(runId)])
}

function sameSignature(schedule: ObjectSchedule, desired: DesiredSchedule): boolean {
  const payload = (schedule.payload || {}) as DueRunPayload
  if (String(payload.schedule_name || '') !== String(desired.name || '')) return false
  if (desired.kind === 'once') {
    // A dated schedule is a single job: match on its instant. The SDK stores it
    // as type 'scheduled' (or 'delayed' for a relative set) with `time` in unix
    // seconds, so a mismatch here would cancel and re-create it on every push.
    if (schedule.type !== 'scheduled' && schedule.type !== 'delayed') return false
    const runAt = Number(desired.run_at_ms || 0)
    if (!Number.isFinite(runAt) || runAt <= 0) return false
    const next = Number(schedule.time || 0)
    if (!next) return false
    return Math.abs(next * 1000 - runAt) < 1000
  }
  if (desired.kind === 'interval') {
    if (schedule.type !== 'interval') return false
    return Number(schedule.intervalSeconds || 0) === Math.max(1, Math.floor(Number(desired.interval_seconds || 0)))
  }
  const cron = String(desired.cron || '').trim()
  const zone = normalizeTimeZone(desired.timezone)
  if (zone !== DEFAULT_TIME_ZONE) {
    // A zone cron is one dated occurrence at a time: the recurrence lives in the
    // payload, and the row's `time` is only where the next occurrence happens to
    // be. Matching on the cron string alone would cancel and re-create this row on
    // every push, losing an occurrence each time.
    return String(payload.cron || '') === cron && normalizeTimeZone(payload.timezone) === zone
  }
  if (schedule.type !== 'cron') return false
  return String(schedule.cron || '') === cron
}

/** schedule_id -> epoch ms of the last occurrence the backend accepted. */
type ScheduleWatermarkState = Record<string, number>

/** Durable per-schedule fence: advance after the backend accepted the occurrence. */
async function recordScheduleWatermark(storage: ObjectStore, scheduleID: string, occurrenceMs: number): Promise<void> {
  await storage.transaction(async (txn) => {
    const current = await txn.get<ScheduleWatermarkState>(SCHEDULE_WATERMARK_KEY)
    await txn.put(SCHEDULE_WATERMARK_KEY, nextScheduleWatermark(current, scheduleID, occurrenceMs))
  })
}

/** Advance one schedule's watermark, keeping the map bounded to the newest entries. */
function nextScheduleWatermark(state: ScheduleWatermarkState | undefined, scheduleID: string, occurrenceMs: number): ScheduleWatermarkState {
  const next: ScheduleWatermarkState = { ...(state || {}) }
  next[scheduleID] = Math.max(Number(next[scheduleID] || 0), occurrenceMs)
  return Object.fromEntries(
    Object.entries(next)
      .filter(([, at]) => Number.isFinite(at))
      .sort((left, right) => right[1] - left[1])
      .slice(0, MAX_SCHEDULE_WATERMARKS),
  )
}

function occurrenceAt(schedule: ObjectSchedule | undefined, now: number): string {
  const stored = Number(schedule?.time || 0) * 1000
  if (Number.isFinite(stored) && Math.abs(now - stored) <= 30 * 60_000) {
    return new Date(stored).toISOString()
  }
  const minute = 60_000
  return new Date(Math.floor(now / minute) * minute).toISOString()
}
