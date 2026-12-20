/**
 * Approval checkpoint: a run that needs the owner's permission before a tool's
 * effect stops at a checkpoint and is re-dispatched after the decision.
 *
 * The backend owns the question and the decision (`approval.requested` parks the
 * run in `waiting_approval`; an approve re-queues the same message and run).
 * The runtime owns the checkpoint: which call was about to run, with which exact
 * arguments, and which event seq the approval.requested event carried. Because
 * an approve re-dispatches the run and only an approve can re-dispatch a parked
 * run, the next claim of a run that already holds a checkpoint resumes the
 * approved call instead of starting the turn over.
 *
 * The seq is what makes the park idempotent: a retried wake re-emits the same
 * approval.requested at the same seq, and the backend drops it as a duplicate
 * when it was already recorded (accepted: 0). A duplicate means the approval was
 * already granted; a fresh accept means the run was not parked yet.
 */

import { toolCallIdentity } from './tool-journal'

export interface ApprovalCheckpoint {
  /** Stable id of the question: derived from the tool and its exact arguments. */
  checkpoint_id: string
  /** Canonical tool id (the journal's identity). */
  tool: string
  /** The tool name the model called (what the resumed transcript carries). */
  call_name: string
  /** The exact arguments the owner is asked about; the resume executes these. */
  args: unknown
  /** The model's own tool-call id, so the resumed transcript continues it. */
  call_id: string
  /** Seq of the approval.requested event; a resumed run's events start above it. */
  seq: number
  created_at: number
}

export interface ApprovalState {
  checkpoints: Record<string, ApprovalCheckpoint>
}

/**
 * A pending question outlives the backend's 30-minute approval TTL with margin,
 * and bounds the state value the way the journal and pending reports do.
 */
export const APPROVAL_CHECKPOINT_TTL_MS = 2 * 60 * 60_000
export const MAX_APPROVAL_CHECKPOINTS = 16
/** The approval.requested event carries tool_args: keep it well under the event cap. */
export const MAX_APPROVAL_ARGS_BYTES = 16 * 1024

/** The checkpoint id for one call: stable across retries, unique per tool + args. */
export async function approvalCheckpointId(tool: string, args: unknown): Promise<string | null> {
  const identity = await toolCallIdentity(tool, args)
  if (!identity.ok) return null
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity.key))
  const hex = [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('')
  return `ckpt-${hex}`
}

/** The `approval.requested` event content (a JSON string; the backend owns the hash). */
export function approvalEventContent(checkpoint: Pick<ApprovalCheckpoint, 'checkpoint_id' | 'tool' | 'args'>): string {
  return JSON.stringify({
    checkpoint_id: checkpoint.checkpoint_id,
    tool_name: checkpoint.tool,
    tool_args: checkpoint.args ?? {},
  })
}

export function approvalCheckpointFor(
  state: ApprovalState | undefined,
  runId: string,
  now: number,
): ApprovalCheckpoint | null {
  const checkpoint = state?.checkpoints?.[runId]
  if (!checkpoint) return null
  return now - checkpoint.created_at > APPROVAL_CHECKPOINT_TTL_MS ? null : checkpoint
}

export function recordApprovalCheckpointState(
  state: ApprovalState | undefined,
  runId: string,
  checkpoint: ApprovalCheckpoint,
  now: number,
): ApprovalState {
  const checkpoints = liveCheckpoints(state, now)
  checkpoints[runId] = checkpoint
  return { checkpoints: boundCheckpoints(checkpoints) }
}

export function clearApprovalCheckpointState(
  state: ApprovalState | undefined,
  runId: string,
  now: number,
): ApprovalState {
  const checkpoints = liveCheckpoints(state, now)
  delete checkpoints[runId]
  return { checkpoints }
}

function liveCheckpoints(state: ApprovalState | undefined, now: number): Record<string, ApprovalCheckpoint> {
  return Object.fromEntries(
    Object.entries(state?.checkpoints || {})
      .filter(([, checkpoint]) => now - checkpoint.created_at <= APPROVAL_CHECKPOINT_TTL_MS),
  )
}

function boundCheckpoints(checkpoints: Record<string, ApprovalCheckpoint>): Record<string, ApprovalCheckpoint> {
  const newest = Object.entries(checkpoints)
    .sort((a, b) => b[1].created_at - a[1].created_at)
    .slice(0, MAX_APPROVAL_CHECKPOINTS)
  return Object.fromEntries(newest)
}
