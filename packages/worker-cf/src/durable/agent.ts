/**
 * Named Durable Object per agent — the Cloudflare HALF of the agent object.
 *
 * One object per `(workspace_id, agent_id)`, addressed by
 * `w:{workspace_id}:a:{agent_id}` through `getByName()`. Every decision it makes
 * lives in `./object-core.ts` and is shared verbatim with the self-hosted Node
 * object (`packages/agent-selfhost/src/object.ts`), so the two runtimes cannot
 * drift. What is left here is the wiring only:
 *   - the runtime pieces the platform owns: `DurableObject`, the SDK `Scheduler`
 *     and `Lifecycle`, `ctx.storage`,
 *   - the backend call an enqueue makes (`runtimeFetch` + this deployment's
 *     `URL_BACKEND` / `WORKER_TOKEN`),
 *   - one delegating method per core method, which is the object's RPC surface.
 *
 * Nothing else may be added below the delegations: a decision written here is a
 * decision the self-hosted runtime does not have.
 */

import { DurableObject } from 'cloudflare:workers'
import { Lifecycle } from 'agents/lifecycle'
import { Scheduler, type Schedule } from 'agents/schedules'
import { resolveBackendUrl, runtimeFetch, type BackendEnvLike } from '../runtime/endpoints'
import type { PendingRunReport } from '../runtime/pending-report'
import type { TerminalRunReport } from '../runtime/turn'
import type { SteerAcceptResult, SteerItem } from '../runtime/steer-inbox'
import type { IntentDecision, JournalClaim, RunJournal } from '../runtime/tool-journal'
import type { ApprovalCheckpoint } from '../runtime/approval'
import type { CachedModelStep, RunModelCacheState } from '../runtime/model-cache'
import {
  WorkspaceAgentObject,
  durableObjectName,
  type DesiredSchedule,
  type DueRunPayload,
  type RuntimeState,
  type ScheduleSyncResult,
} from './object-core'

export { durableObjectName }
export type { DesiredSchedule, DueRunPayload, ScheduleSyncResult, RuntimeState }

export interface WorkspaceAgentEnv extends BackendEnvLike {
  WORKER_TOKEN: string
}

export class WorkspaceAgent extends DurableObject<WorkspaceAgentEnv> {
  /**
   * Callback names are registered unconditionally: a schedule stores the name,
   * not the function, so the map must exist after an eviction wake-up.
   */
  readonly scheduler = new Scheduler({
    callbacks: {
      // The payload is the core's `DueRunPayload`; declared wide here so the
      // scheduler's `set`/`every` types match the platform-neutral host.
      enqueueDueRun: (payload: Record<string, unknown>, schedule: Schedule<any>) => this.core.enqueueDueRun(payload as DueRunPayload, schedule),
    },
    retry: { maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 4000 },
    onError: (error) => {
      // Never fail the object: a lost enqueue is recovered by the next
      // occurrence and by the backend's stale-run reconciliation.
      console.error('scheduled enqueue failed:', error instanceof Error ? error.message : error)
    },
  })

  readonly lifecycle = Lifecycle.install(this).use(this.scheduler)

  /** Every decision this object makes; this class supplies the platform to it. */
  readonly core: WorkspaceAgentObject

  constructor(ctx: DurableObjectState, env: WorkspaceAgentEnv) {
    super(ctx, env)
    this.core = new WorkspaceAgentObject({
      storage: this.ctx.storage,
      scheduler: this.scheduler,
      // Native RPC bypasses `fetch`, so the lifecycle is started explicitly
      // exactly where the core used to call it (syncSchedules/getRuntimeState).
      start: () => this.lifecycle.start(),
      // `Lifecycle.name` reads `ctx.id.name` (with its legacy storage fallback)
      // and raises for an unnamed object; reading it per call keeps that.
      name: () => this.lifecycle.name,
      // A DO has its own subrequest budget, so this call is deliberately not
      // charged to the Worker invocation that armed the schedule.
      fetchJson: async (method, path, body) => {
        const apiUrl = resolveBackendUrl(this.env)
        const token = String(this.env.WORKER_TOKEN || '')
        if (!apiUrl || !token) return null
        return await runtimeFetch(apiUrl, token, path, { method, body: JSON.stringify(body) })
      },
      now: () => Date.now(),
    })
  }

  async authorizeWake(input: {
    workspace_id: string
    agent_id: string
    event_id: string
    nonce: string
    now: number
  }): Promise<{ accepted: boolean, duplicate: boolean, duplicate_completed: boolean, rate_limited: boolean }> {
    return await this.core.authorizeWake(input)
  }

  async completeWake(eventId: string): Promise<void> {
    await this.core.completeWake(eventId)
  }

  async releaseWake(eventId: string): Promise<void> {
    await this.core.releaseWake(eventId)
  }

  async getPendingReport(runId: string): Promise<PendingRunReport | null> {
    return await this.core.getPendingReport(runId)
  }

  async recordPendingReport(runId: string, report: TerminalRunReport): Promise<void> {
    await this.core.recordPendingReport(runId, report)
  }

  async clearPendingReport(runId: string): Promise<void> {
    await this.core.clearPendingReport(runId)
  }

  async getApprovalCheckpoint(input: { run_id: string }): Promise<ApprovalCheckpoint | null> {
    return await this.core.getApprovalCheckpoint(input)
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
    await this.core.parkApprovalCheckpoint(input)
  }

  async clearApprovalCheckpoint(input: { run_id: string }): Promise<void> {
    await this.core.clearApprovalCheckpoint(input)
  }

  async openSteerTurn(input: {
    workspace_id: string
    agent_id: string
    conversation_id: string
    run_id: string
    lane: string
  }): Promise<{ opened: boolean }> {
    return await this.core.openSteerTurn(input)
  }

  async acceptSteer(input: {
    workspace_id: string
    agent_id: string
    conversation_id: string
    run_id: string
    client_message_id: string
    content: string
  }): Promise<SteerAcceptResult> {
    return await this.core.acceptSteer(input)
  }

  async drainSteers(input: {
    conversation_id: string
    run_id: string
    limit?: number
  }): Promise<{ items: SteerItem[] }> {
    return await this.core.drainSteers(input)
  }

  async closeSteerTurn(input: { conversation_id: string, run_id: string }): Promise<void> {
    await this.core.closeSteerTurn(input)
  }

  async cancelSteerTurn(input: { conversation_id: string, run_id: string }): Promise<void> {
    await this.core.cancelSteerTurn(input)
  }

  async deleteSteerState(input: { conversation_id?: string } = {}): Promise<void> {
    await this.core.deleteSteerState(input)
  }

  async readRunJournal(input: { run_id: string }): Promise<RunJournal | null> {
    return await this.core.readRunJournal(input)
  }

  async claimToolEffect(input: JournalClaim): Promise<IntentDecision> {
    return await this.core.claimToolEffect(input)
  }

  async pinToolRequestId(input: {
    run_id: string
    conversation_id?: string
    key: string
    attempt_id: string
    request_id: string
  }): Promise<{ request_id: string }> {
    return await this.core.pinToolRequestId(input)
  }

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
    await this.core.recordToolOutcome(input)
  }

  async recordRunProgress(input: { run_id: string, conversation_id?: string, turns: number }): Promise<void> {
    await this.core.recordRunProgress(input)
  }

  async markRunCancelled(input: { run_id: string, conversation_id?: string }): Promise<void> {
    await this.core.markRunCancelled(input)
  }

  async deleteRunJournal(input: { run_id: string }): Promise<void> {
    await this.core.deleteRunJournal(input)
  }

  async getRunModelCache(input: { run_id: string }): Promise<RunModelCacheState | null> {
    return await this.core.getRunModelCache(input)
  }

  async recordRunModelStep(input: { run_id: string, digest: string, message: CachedModelStep['message'] }): Promise<void> {
    await this.core.recordRunModelStep(input)
  }

  async clearRunModelCache(input: { run_id: string }): Promise<void> {
    await this.core.clearRunModelCache(input)
  }

  async syncSchedules(desired: DesiredSchedule[], configRevision = 0): Promise<ScheduleSyncResult> {
    return await this.core.syncSchedules(desired, configRevision)
  }

  async getRuntimeState(): Promise<RuntimeState> {
    return await this.core.getRuntimeState()
  }
}
