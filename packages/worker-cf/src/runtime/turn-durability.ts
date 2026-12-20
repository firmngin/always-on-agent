/**
 * What both turn engines are handed so a run outlives its invocation.
 *
 * Two different things, one seam, because a turn gets them at the same moment
 * (after the claim, before the first model request) and must give both back when
 * it ends:
 *
 *   - **steering** — the owner's message that arrives *while* this turn runs. It
 *     is not a queued turn: the backend never stores it, so the Durable Object
 *     holds the ordered, deduped copy and the loop drains it at a boundary where
 *     the next thing that happens is a model request.
 *   - **journal** — what this run has already done (tool intents and completed
 *     results), so a re-dispatched wake continues instead of re-spending it.
 *
 * Both are optional by construction (`steering` is `null` when the deployment has
 * no Durable Object): the turn still runs. The journal is *not* optional — a turn
 * always gets one, and when the object cannot be reached it fails closed for
 * writes and paid calls instead of pretending the fence exists (a read-only call
 * degrades, because it has no effect worth fencing).
 */

import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { EffectClass, ToolJournal } from './tool-journal'
import type { ApprovalCheckpoint } from './approval'
import type { CachedModelStep } from './model-cache'

/** One accepted input, as the model must read it: the owner's own words. */
export interface DrainedSteer {
  /** The inbox id the backend was acknowledged with. */
  id: string
  content: string
}

export interface SteeringChannel {
  /**
   * Accepted inputs not yet in context, oldest first. Draining is the delivery:
   * an item taken here is one the loop is about to send to the model. `limit`
   * is how many this boundary may deliver: one in `one-at-a-time` mode, the
   * inbox's own cap in `all`. What is left stays in the durable inbox for the
   * following boundaries — never lost, never acknowledged early.
   */
  drain(limit?: number): Promise<DrainedSteer[]>
  /** The loop will make no further request: intake closes for good. */
  close(): Promise<void>
}

/**
 * How many queued inputs a boundary hands the model, the same two modes pi
 * names (`QueueMode`): `one-at-a-time` (the library default) delivers the oldest
 * queued input and leaves the rest for the following boundaries, `all` delivers
 * everything the inbox holds.
 */
export type QueueMode = 'one-at-a-time' | 'all'

/** `STEERING_MODE` / `FOLLOWUP_MODE`, resolved: anything unreadable is the default. */
export function queueMode(raw: unknown): QueueMode {
  return String(raw ?? '').trim().toLowerCase() === 'all' ? 'all' : 'one-at-a-time'
}

/** The limit one drain passes to the inbox for that mode. */
export function queueDrainLimit(mode: QueueMode): number | undefined {
  return mode === 'all' ? undefined : 1
}

/** One park request: the call the owner is asked about and the event seq it was sent at. */
export interface ApprovalParkInput {
  checkpoint_id: string
  tool: string
  call_name: string
  args: unknown
  call_id: string
  seq: number
}

/**
 * The approval checkpoint store a turn parks into and resumes from. Absent (no
 * object) means the runtime cannot ask for permission: a call that needs it is
 * refused instead of run.
 */
export interface ApprovalChannel {
  load(): Promise<ApprovalCheckpoint | null>
  park(input: ApprovalParkInput): Promise<void>
  clear(): Promise<void>
}

/**
 * The run's cached assistant replies, one per request digest. Absent (or null)
 * means memoisation is off for this turn: every step calls the provider.
 */
export interface ModelCacheChannel {
  /** Cached steps an earlier attempt of this run recorded; never throws in practice. */
  load(): Promise<CachedModelStep[]>
  /** Records one live reply for a later attempt; best effort, may resolve without storing. */
  record(digest: string, message: AssistantMessage): Promise<void>
}

export interface TurnDurability {
  steering: SteeringChannel | null
  journal: ToolJournal | null
  /** The run's approval checkpoint store, when the deployment has an object. */
  approval?: ApprovalChannel | null
  /** Per-step model response memoisation, when the deployment has an object. */
  modelCache?: ModelCacheChannel | null
  /**
   * Whether re-sending this tool's effect is settled by an idempotency key the
   * tool sends itself (the paid tools), instead of being an effect nobody can
   * take back (the monitor writes).
   */
  replaySafe: (tool: string) => boolean
  /**
   * What the call may do to the world: a read degrades when the journal is
   * unreachable, a write or a paid call is refused. Asked per call because one
   * tool (the monitor tool) reads and writes through the same name.
   */
  effect: (tool: string, args: unknown) => EffectClass
}

/**
 * Drains the steering channel without letting the intake fail the turn: a
 * Durable Object that cannot be reached is an empty inbox this boundary, and the
 * items stay where they are for the next one.
 */
export async function drainSteering(
  channel: SteeringChannel | null | undefined,
  runId = '',
  mode: QueueMode = 'one-at-a-time',
): Promise<DrainedSteer[]> {
  if (!channel) return []
  try {
    return await channel.drain(queueDrainLimit(mode))
  } catch (error) {
    console.warn({
      event: 'run.stage',
      run_id: runId,
      stage: 'steer_drain_unavailable',
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 120),
    })
    return []
  }
}

/** Closes intake; never throws, because a turn must be able to end. */
export async function closeSteering(
  channel: SteeringChannel | null | undefined,
  runId = '',
): Promise<void> {
  if (!channel) return
  try {
    await channel.close()
  } catch (error) {
    console.warn({
      event: 'run.stage',
      run_id: runId,
      stage: 'steer_close_unavailable',
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 120),
    })
  }
}
