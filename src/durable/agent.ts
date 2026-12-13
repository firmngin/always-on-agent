/**
 * Named Durable Object per agent — the durable lifecycle + scheduler core the
 * product plan (v1.2 §2.1, §6.1, §9.3) requires.
 *
 * One object per `(workspace_id, agent_id)`, addressed by
 * `w:{workspace_id}:a:{agent_id}` through `getByName()`. Its ONLY jobs are:
 *   - durable identity + tiny state (applied schedule version, last wake),
 *   - the recurring schedules (Cloudflare Agents `Scheduler`, SQLite-backed),
 *   - turning a fired schedule into an idempotent enqueue call to Firmngin.
 *
 * It deliberately does NOT hold chat history, long-poll, or the model call:
 * those stay on the run queue + Worker engine (plan §2.1 "Tidak menangani:
 * ... long polling, heavy LLM wait", §6.4). A scheduler callback must be short
 * and idempotent because Cloudflare may replay it after eviction.
 *
 * Two more things live here because nothing else can order or remember them, and
 * neither stores a token, a provider key or a model call:
 *   - the **steer inbox** (src/runtime/steer-inbox.ts): the owner's message that
 *     arrives mid-turn, accepted only for a live interactive turn, deduped by the
 *     backend's `client_message_id` and drained oldest first,
 *   - the **run journal** (src/runtime/tool-journal.ts): durable progress, the
 *     intent/outcome of each tool call, and the owner's stop, so a re-dispatched
 *     wake resumes work instead of re-spending it.
 *
 * The Worker always syncs these objects from the backend's signed
 * `POST /v1/schedules` push (there is no cron trigger and no fallback
 * scheduler), so the Durable Object stays the one owner of recurring work.
 */

import { DurableObject } from 'cloudflare:workers'
import { Lifecycle } from 'agents/lifecycle'
import { Scheduler, type Schedule } from 'agents/schedules'
import { resolveBackendUrl, runtimeFetch, type BackendEnvLike } from '../runtime/endpoints'
import {
  clearPendingReportState,
  pendingReportFor,
  recordPendingReportState,
  type PendingReportState,
  type PendingRunReport,
} from '../runtime/pending-report'
import type { TerminalRunReport } from '../runtime/turn'
import {
  authorizeWakeState,
  completeWakeState,
  releaseWakeState,
  type WakeSecurityState,
} from '../runtime/wake-security'
import type { SteerAcceptResult } from '../runtime/steer-inbox'
import {
  acceptSteer as acceptSteerState,
  cancelSteerTurn as cancelSteerTurnState,
  closeSteerTurn as closeSteerTurnState,
  deleteSteerInbox,
  drainSteers as drainSteerState,
  openSteerTurn as openSteerTurnState,
  type SteerInboxState,
  type SteerItem,
} from '../runtime/steer-inbox'
import {
  RunJournalStorage,
  type IntentDecision,
  type JournalClaim,
  type JournalTxn,
  type RunJournal,
} from '../runtime/tool-journal'

export interface WorkspaceAgentEnv extends BackendEnvLike {
  WORKER_TOKEN: string
}

/** One desired schedule as owned by the backend (`agent_schedules`). */
export interface DesiredSchedule {
  schedule_id: string
  name: string
  kind: 'cron' | 'interval' | 'once'
  /** UTC cron expression (the backend converts from the authored timezone). */
  cron?: string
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

interface DueRunPayload extends Record<string, unknown> {
  workspace_id: string
  agent_id: string
  schedule_id: string
  schedule_name?: string
}

const APPLIED_VERSION_KEY = 'applied_version'
const APPLIED_CONFIG_VERSION_KEY = 'applied_config_version'
const LAST_WAKE_KEY = 'last_wake_at'
const WAKE_SECURITY_KEY = 'wake_security_v1'
const PENDING_REPORTS_KEY = 'pending_reports_v1'
const STEER_INBOX_KEY = 'steer_inbox_v1'

export function durableObjectName(workspaceID: string, agentID: string): string {
  return `w:${workspaceID}:a:${agentID}`
}

export class WorkspaceAgent extends DurableObject<WorkspaceAgentEnv> {
  /**
   * Callback names are registered unconditionally: a schedule stores the name,
   * not the function, so the map must exist after an eviction wake-up.
   */
  readonly scheduler = new Scheduler({
    callbacks: {
      enqueueDueRun: (payload: DueRunPayload, schedule: Schedule<DueRunPayload>) => this.enqueueDueRun(payload, schedule),
    },
    retry: { maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 4000 },
    onError: (error) => {
      // Never fail the object: a lost enqueue is recovered by the next
      // occurrence and by the backend's stale-run reconciliation.
      console.error('scheduled enqueue failed:', error instanceof Error ? error.message : error)
    },
  })

  readonly lifecycle = Lifecycle.install(this).use(this.scheduler)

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
    return await this.ctx.storage.transaction(async (txn) => {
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
    await this.ctx.storage.transaction(async (txn) => {
      const current = (await txn.get<WakeSecurityState>(WAKE_SECURITY_KEY)) || { nonces: {}, events: {}, requests: [] }
      await txn.put(WAKE_SECURITY_KEY, completeWakeState(current, eventId, Date.now()))
    })
  }

  async releaseWake(eventId: string): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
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
    const state = await this.ctx.storage.get<PendingReportState>(PENDING_REPORTS_KEY)
    return pendingReportFor(state, runId, Date.now())
  }

  async recordPendingReport(runId: string, report: TerminalRunReport): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<PendingReportState>(PENDING_REPORTS_KEY)
      await txn.put(PENDING_REPORTS_KEY, recordPendingReportState(current, runId, report, Date.now()))
    })
  }

  async clearPendingReport(runId: string): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<PendingReportState>(PENDING_REPORTS_KEY)
      await txn.put(PENDING_REPORTS_KEY, clearPendingReportState(current, runId, Date.now()))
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
    return await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      const decision = openSteerTurnState(current, {
        conversation_id: input.conversation_id,
        run_id: input.run_id,
        lane: input.lane,
      }, Date.now())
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
    return await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      const decision = acceptSteerState(current, {
        workspace_id: input.workspace_id,
        agent_id: input.agent_id,
        conversation_id: input.conversation_id,
        run_id: input.run_id,
        client_message_id: input.client_message_id,
        content: input.content,
      }, Date.now())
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
    return await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      const decision = drainSteerState(current, {
        conversation_id: input.conversation_id,
        run_id: input.run_id,
        limit: input.limit,
      }, Date.now())
      if (decision.items.length) await txn.put(STEER_INBOX_KEY, decision.state)
      return { items: decision.items }
    })
  }

  /**
   * The turn reached the boundary past which it will make no further request:
   * intake closes with that decision, so nothing more is accepted for this run.
   * Undrained items stay for the thread's next turn instead of being dropped.
   */
  async closeSteerTurn(input: { conversation_id: string, run_id: string }): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      if (!current) return
      const next = closeSteerTurnState(current, input, Date.now())
      if (next !== current) await txn.put(STEER_INBOX_KEY, next)
    })
  }

  /**
   * The owner stopped this run: intake closes and the thread's undelivered items
   * go with it. They were corrections to an answer that is no longer coming.
   */
  async cancelSteerTurn(input: { conversation_id: string, run_id: string }): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      if (!current) return
      await txn.put(STEER_INBOX_KEY, cancelSteerTurnState(current, input, Date.now()))
    })
  }

  /**
   * Deletion hook: one thread's fence and items, or every steer this agent holds.
   * Dedupe keys are left to their TTL — they carry no content, and forgetting one
   * early would let a relayed retry enqueue a duplicate.
   */
  async deleteSteerState(input: { conversation_id?: string } = {}): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<SteerInboxState>(STEER_INBOX_KEY)
      if (!current) return
      await txn.put(STEER_INBOX_KEY, deleteSteerInbox(current, String(input.conversation_id || ''), Date.now()))
    })
  }

  // -------------------------------------------------------------------------
  // Run journal: durable progress and the replay fence for one run.
  // Reads, decisions and writes happen inside the object's own transaction, so
  // two turns claiming the same call see one winner and one refusal.
  // -------------------------------------------------------------------------

  /** The run's journal header, or null when this run has never written one. */
  async readRunJournal(input: { run_id: string }): Promise<RunJournal | null> {
    return await this.ctx.storage.transaction(async (txn) => {
      return await new RunJournalStorage(journalTxn(txn)).read(String(input.run_id || ''), Date.now())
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
    return await this.ctx.storage.transaction(async (txn) => {
      return await new RunJournalStorage(journalTxn(txn)).claim(claim, Date.now())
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
    return await this.ctx.storage.transaction(async (txn) => {
      return await new RunJournalStorage(journalTxn(txn)).pinRequestId({
        ...input,
        run_id: String(input.run_id || ''),
      }, Date.now())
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
    await this.ctx.storage.transaction(async (txn) => {
      await new RunJournalStorage(journalTxn(txn)).outcome(input, Date.now())
    })
  }

  /** Assistant turns this attempt completed: durable structured progress. */
  async recordRunProgress(input: { run_id: string, conversation_id?: string, turns: number }): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      await new RunJournalStorage(journalTxn(txn)).progress(input, Date.now())
    })
  }

  /** The owner stopped the run; a later wake reports it instead of executing. */
  async markRunCancelled(input: { run_id: string, conversation_id?: string }): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      await new RunJournalStorage(journalTxn(txn)).cancel(input, Date.now())
    })
  }

  /** Deletion hook for one run's journal: its header and every record it owns. */
  async deleteRunJournal(input: { run_id: string }): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      await new RunJournalStorage(journalTxn(txn)).forget(String(input.run_id || ''))
    })
  }

  /**
   * Replaces this agent's recurring schedules with the backend's desired state.
   * Idempotent: a no-op sync creates and cancels nothing. Unrelated schedules
   * on the object are never touched (they would be a different callback).
   */
  async syncSchedules(desired: DesiredSchedule[], configRevision = 0): Promise<ScheduleSyncResult> {
    await this.lifecycle.start()
    const identity = this.identity()

    const wanted = new Map<string, DesiredSchedule>()
    for (const item of desired) {
      if (!item?.schedule_id) continue
      if (item.enabled) wanted.set(item.schedule_id, item)
    }

    const existing = await this.scheduler.list()
    const existingByScheduleID = new Map<string, Schedule<any>>()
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
      if (await this.scheduler.cancel(schedule.id)) cancelled++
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
          await this.scheduler.set(new Date(runAt), 'enqueueDueRun', payload, options)
        } else if (target.kind === 'interval') {
          const seconds = Math.max(1, Math.floor(Number(target.interval_seconds || 0)))
          await this.scheduler.every(seconds, 'enqueueDueRun', payload, options)
        } else {
          const cron = String(target.cron || '').trim()
          if (!cron) continue
          await this.scheduler.set(cron, 'enqueueDueRun', payload, options)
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
    await this.ctx.storage.put(APPLIED_VERSION_KEY, appliedVersion)
    await this.ctx.storage.put(APPLIED_CONFIG_VERSION_KEY, appliedConfigVersion)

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
    await this.lifecycle.start()
    const identity = this.identity()
    const appliedVersion = Number((await this.ctx.storage.get<number>(APPLIED_VERSION_KEY)) || 0)
    const appliedConfigVersion = Number((await this.ctx.storage.get<number>(APPLIED_CONFIG_VERSION_KEY)) || 0)
    const lastWakeAt = (await this.ctx.storage.get<string>(LAST_WAKE_KEY)) || null
    const schedules = (await this.scheduler.list())
      .filter((schedule) => schedule.callback === 'enqueueDueRun')
      .map((schedule) => ({
        id: schedule.id,
        schedule_id: String((schedule.payload as DueRunPayload | undefined)?.schedule_id || ''),
        type: String(schedule.type || ''),
        next_time: typeof schedule.time === 'number' ? schedule.time : null,
      }))
    return {
      object_name: this.lifecycle.name || '',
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

  private async enqueueDueRun(payload: DueRunPayload, schedule: Schedule<DueRunPayload>): Promise<void> {
    const agentID = String(payload?.agent_id || this.identity().agentID)
    const scheduleID = String(payload?.schedule_id || '')
    if (!agentID || !scheduleID) return

    const apiUrl = resolveBackendUrl(this.env)
    const token = String(this.env.WORKER_TOKEN || '')
    if (!apiUrl || !token) return

    // The occurrence timestamp must be stable across a retried callback so the
    // backend can collapse replays into one run. The scheduler's stored time is
    // the occurrence it just fired; when it is not plausible, fall back to the
    // current minute bucket (cron precision). The backend additionally rejects
    // any occurrence at or before its own `last_occurrence_at`.
    const occurrence = occurrenceAt(schedule)

    const result = await runtimeFetch(apiUrl, token, `/agents/${agentID}/scheduled-runs`, {
      method: 'POST',
      body: JSON.stringify({ schedule_id: scheduleID, occurrence_at: occurrence }),
    })
    await this.ctx.storage.put(LAST_WAKE_KEY, new Date().toISOString())

    if (!result.ok) {
      // 409/429 are expected (duplicate occurrence, agent busy/paused); only a
      // 401/403 means the credential is gone and must surface loudly.
      if (result.status === 401 || result.status === 403) {
        console.error('scheduled enqueue rejected:', result.status, JSON.stringify(result.body ?? null).slice(0, 200))
      }
      return
    }
    console.log(`scheduled enqueue accepted: agent=${agentID} schedule=${scheduleID} occurrence=${occurrence}`)
  }

  /** Whether an RPC names this object's own workspace and agent. */
  private owns(workspaceId: string, agentId: string): boolean {
    const identity = this.identity()
    return String(workspaceId || '') === identity.workspaceID && String(agentId || '') === identity.agentID
  }

  /**
   * Identity comes from the object name (`w:{workspace}:a:{agent}`), never from
   * user-supplied payload: Cloudflare reads it back as `ctx.id.name`.
   */
  private identity(): { workspaceID: string, agentID: string } {
    const name = String(this.lifecycle.name || '')
    const match = /^w:([^:]+):a:([^:]+)$/.exec(name)
    if (!match) return { workspaceID: '', agentID: '' }
    return { workspaceID: match[1], agentID: match[2] }
  }
}

/**
 * The object's transaction, narrowed to the four operations the journal needs
 * (get / put / delete, all inside one atomic closure). The journal module stays
 * free of platform types, and the DO's transaction is exactly this shape.
 */
function journalTxn(txn: unknown): JournalTxn {
  return txn as JournalTxn
}

function sameSignature(schedule: Schedule<any>, desired: DesiredSchedule): boolean {
  const payload = (schedule.payload || {}) as DueRunPayload
  if (String(payload.schedule_name || '') !== String(desired.name || '')) return false
  if (desired.kind === 'once') {
    // A dated schedule is a single job: match on its instant. The SDK stores it
    // as type 'scheduled' (or 'delayed' for a relative set) with `time` in unix
    // seconds, so a mismatch here would cancel and re-create it on every push.
    if (schedule.type !== 'scheduled' && schedule.type !== 'delayed') return false
    const runAt = Number(desired.run_at_ms || 0)
    if (!Number.isFinite(runAt) || runAt <= 0) return false
    const next = Number((schedule as { time?: number }).time || 0)
    if (!next) return false
    return Math.abs(next * 1000 - runAt) < 1000
  }
  if (desired.kind === 'interval') {
    if (schedule.type !== 'interval') return false
    return Number(schedule.intervalSeconds || 0) === Math.max(1, Math.floor(Number(desired.interval_seconds || 0)))
  }
  if (schedule.type !== 'cron') return false
  return String(schedule.cron || '') === String(desired.cron || '').trim()
}

function occurrenceAt(schedule: Schedule<any> | undefined): string {
  const now = Date.now()
  const stored = Number(schedule?.time || 0) * 1000
  if (Number.isFinite(stored) && Math.abs(now - stored) <= 30 * 60_000) {
    return new Date(stored).toISOString()
  }
  const minute = 60_000
  return new Date(Math.floor(now / minute) * minute).toISOString()
}
