/**
 * The Durable Object's run journal, over `storage.ts`.
 *
 * The policy lives in `src/runtime/tool-journal.ts` and is not reimplemented here:
 * `RunJournalStorage` takes a `JournalTxn` (get / put / delete) and reads, decides
 * and writes one call's fence — `claim` answers `execute` / `cached` / `resend` /
 * `blocked`, `pinRequestId` answers the idempotency id a paid call must send. What
 * the Worker adds is the object: `durable/agent.ts:334-406` runs one
 * `RunJournalStorage` per `ctx.storage.transaction`, and this is the same wiring
 * against the self-hosted storage. So every decision here is the Worker's decision,
 * taken by the Worker's own code.
 *
 * The transaction is the fence. A claim's read, decision and intent write are one
 * `BEGIN IMMEDIATE`, and `storage.ts` runs one call at a time per object, so two
 * turns claiming the same call — the re-dispatched wake racing a slow original —
 * see one `execute` and one refusal, never two effects. Nothing is cached between
 * transactions: a fence that cannot be read is the same as one that was never
 * written, which is exactly what the journal assumes.
 */

import {
  RunJournalStorage,
  type IntentDecision,
  type JournalClaim,
  type RunJournal,
} from '../../worker-cf/src/runtime/tool-journal.ts'
import type { ObjectStorage } from './storage.ts'

/** One object's journal: every method is a single transaction over `storage`. */
export class DurableRunJournal {
  constructor(private readonly storage: ObjectStorage) {}

  /** The run's header, or null when this run has never written one (or expired). */
  read(runId: string): Promise<RunJournal | null> {
    return this.storage.transaction((txn) => new RunJournalStorage(txn).read(String(runId || ''), Date.now()))
  }

  /**
   * Write-ahead intent, atomic with the decision: `execute`, `cached`, `resend` or
   * `blocked`. The caller acts on this answer, not on an earlier read, so a
   * simultaneous duplicate claim cannot also execute.
   */
  claim(claim: JournalClaim): Promise<IntentDecision> {
    const input: JournalClaim = { ...claim, run_id: String(claim.run_id || '') }
    // A claim that cannot name its run has no fence to read, so an effect nobody
    // could record is refused — the answer agent.ts:343 gives for the same input.
    if (!input.run_id) return Promise.resolve({ action: 'blocked', reason: 'unavailable' })
    return this.storage.transaction((txn) => new RunJournalStorage(txn).claim(input, Date.now()))
  }

  /**
   * Pins one paid call's idempotency id before its request leaves, and answers the
   * id already recorded for this call when there is one: the backend settles that
   * id, so a resent call is refunded rather than charged twice.
   */
  pinRequestId(input: {
    run_id: string
    conversation_id?: string
    key: string
    attempt_id: string
    request_id: string
  }): Promise<{ request_id: string }> {
    return this.storage.transaction((txn) =>
      new RunJournalStorage(txn).pinRequestId({ ...input, run_id: String(input.run_id || '') }, Date.now()),
    )
  }

  /** How a call ended, with the head of its result: a replay reports this instead of running it. */
  outcome(input: {
    run_id: string
    conversation_id?: string
    key: string
    call_id?: string
    tool: string
    attempt_id?: string
    text: string
    is_error: boolean
  }): Promise<void> {
    return this.storage.transaction((txn) => new RunJournalStorage(txn).outcome(input, Date.now()))
  }

  /** Assistant turns an attempt completed: structured progress, monotonic. */
  progress(input: { run_id: string, conversation_id?: string, turns: number }): Promise<void> {
    return this.storage.transaction((txn) => new RunJournalStorage(txn).progress(input, Date.now()))
  }

  /** The owner stopped the run: a re-dispatched wake reports the cancel instead of executing. */
  cancel(input: { run_id: string, conversation_id?: string }): Promise<void> {
    return this.storage.transaction((txn) => new RunJournalStorage(txn).cancel(input, Date.now()))
  }

  /** Deletion hook for one run: its header and every record it owns. */
  forget(runId: string): Promise<void> {
    return this.storage.transaction((txn) => new RunJournalStorage(txn).forget(String(runId || '')))
  }
}
