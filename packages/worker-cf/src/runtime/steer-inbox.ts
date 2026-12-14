/**
 * The local ordered steer inbox, as a pure state machine over one Durable
 * Object value.
 *
 * One object per `(workspace_id, agent_id)` already exists for schedules and
 * pending reports; the steer inbox lives there because that is the only place a
 * message can be ordered and deduped without asking the backend anything. The
 * backend stores no steer: it signs one request, learns whether it was accepted
 * (`{accepted:true, id}`) or refused (`409`), and is done.
 *
 * The five rules this state keeps:
 *
 *   - **Only a live interactive turn accepts.** A turn registers itself before
 *     its first model request (`openSteerTurn`), which is what "active" means
 *     here. A steer naming another run is stale; one naming a thread with no
 *     live turn is not active; both are refused, never queued for later guessing.
 *   - **An item belongs to the run that accepted it.** Draining requires the
 *     item's own `run_id` to be the draining run's, and a run that ends without
 *     reading an item drops it. Forwarding it to the thread's next turn would
 *     answer a message the owner withdrew by sending another one.
 *   - **Order is arrival order.** `seq` is the object's own counter, so the turn
 *     receives accepted inputs oldest first and a retry can never reorder them.
 *   - **Dedupe is the backend's retry.** `client_message_id` is the idempotency
 *     key: the same id answers the same answer — the inbox id for an accepted
 *     item, the same refusal for a refused one — and never a different run's
 *     verdict. That is what keeps a retried relay from being accepted by a turn
 *     that is not the one it was sent to.
 *   - **Intake closing is atomic with the turn's decision to stop**
 *     (`closeSteerTurn`, `cancelSteerTurn`, and a takeover by the thread's next
 *     run): a steer accepted after that decision could never be honoured by the
 *     run it was accepted for, so it is refused instead (`STALE_RUN`).
 */

import type { SteerAcceptError, SteerRequest } from './steer'

export interface SteerItem {
  /** The inbox id answered to the backend; stable for a retried relay. */
  id: string
  /** Object-wide arrival order, so a thread's items always drain oldest first. */
  seq: number
  conversation_id: string
  /** The run the item was accepted for: the only run that may read it. */
  run_id: string
  client_message_id: string
  content: string
  accepted_at: number
}

export interface ActiveSteerTurn {
  conversation_id: string
  run_id: string
  lane: string
  opened_at: number
  /**
   * A turn that dies without closing (eviction, crash, timeout) leaves this
   * record behind. Past the lease it is stale and intake closes itself, so a
   * refrain from a dead turn cannot accept a steer nobody will read.
   */
  expires_at: number
  closed_at?: number
}

/**
 * What the relay was told about one `client_message_id`, kept so a retry gets the
 * same answer. A refusal is recorded too: the same message must never become
 * acceptable later just because a different turn of the thread opened intake.
 */
export interface SteerSeen {
  /** The inbox id, empty for a refusal. */
  id: string
  at: number
  /** The run this answer was about. */
  run_id: string
  /** Whether the item was taken; a retry replays the same verdict. */
  accepted: boolean
  error?: SteerAcceptError
}

export interface SteerInboxState {
  next_seq: number
  active: Record<string, ActiveSteerTurn>
  items: SteerItem[]
  /** `client_message_id` -> the answer it was given, for the relay's retries. */
  seen: Record<string, SteerSeen>
}

export type SteerAcceptResult =
  | { accepted: true, id: string }
  | { accepted: false, error: SteerAcceptError }

/**
 * How long an accepted but undelivered steer may wait for the boundary of **its
 * own** run. Past it the run is over and the correction is stale; it is pruned
 * rather than carried into a later turn.
 */
export const STEER_ITEM_TTL_MS = 30 * 60_000
/**
 * Longer than the Worker's own 4-minute turn cap and shorter than the backend's
 * stale-run window: a turn still alive keeps accepting, a dead one releases
 * intake without leaving a fence a later turn has to wait for.
 */
export const STEER_TURN_LEASE_MS = 12 * 60_000
/** Accepted items held for one agent at once; a steer is a correction, not a queue. */
export const MAX_STEER_ITEMS = 12
/** Dedupe keys kept, so bounded storage covers the relay's retry window. */
export const MAX_STEER_SEEN = 32
/** Items handed to the model per boundary: a steer joins the turn it corrects. */
export const MAX_STEER_DRAIN = 4

export function emptySteerInbox(): SteerInboxState {
  return { next_seq: 1, active: {}, items: [], seen: {} }
}

/** Drops expired items, stale turns and old dedupe keys. Every entry point starts here. */
export function pruneSteerInbox(state: SteerInboxState | undefined, now: number): SteerInboxState {
  const current = state || emptySteerInbox()
  const active: Record<string, ActiveSteerTurn> = {}
  for (const [conversationId, turn] of Object.entries(current.active || {})) {
    // An expired fence is exactly as good as no fence: intake is closed either way.
    if (!turn || turn.expires_at <= now) continue
    active[conversationId] = turn
  }
  const seen: Record<string, SteerSeen> = {}
  for (const [clientMessageId, entry] of Object.entries(current.seen || {})) {
    if (!entry || now - entry.at > STEER_ITEM_TTL_MS) continue
    seen[clientMessageId] = entry
  }
  return {
    next_seq: Number.isFinite(current.next_seq) && current.next_seq > 0 ? Math.floor(current.next_seq) : 1,
    active,
    items: (current.items || []).filter((item) => item && now - item.accepted_at <= STEER_ITEM_TTL_MS),
    seen,
  }
}

/**
 * Registers this turn as the thread's live steer target. Only an interactive
 * turn registers: a scheduled or analysis run has no owner reading the answer as
 * it streams, so a steer to it is refused rather than accepted and never read.
 *
 * A different run of the same thread takes the thread over, and the previous
 * run's undelivered items go with it: the run that accepted them will never read
 * them, and the next turn is answering a different message. This is what makes
 * the binding strict — an item is delivered to its own run or not at all.
 */
export function openSteerTurn(
  state: SteerInboxState | undefined,
  input: { conversation_id: string, run_id: string, lane: string },
  now: number,
): { state: SteerInboxState, opened: boolean } {
  const current = pruneSteerInbox(state, now)
  const conversationId = String(input.conversation_id || '')
  const runId = String(input.run_id || '')
  if (!conversationId || !runId || input.lane !== 'interactive') {
    return { state: current, opened: false }
  }
  const existing = current.active[conversationId]
  const sameRun = existing?.run_id === runId
  if (!sameRun) {
    // The predecessor is gone: dropping its undelivered items is the delivery
    // rule, not an eviction — no turn of that run will ever read them.
    current.items = current.items.filter((item) => item.run_id !== existing?.run_id)
  }
  current.active[conversationId] = {
    conversation_id: conversationId,
    run_id: runId,
    lane: 'interactive',
    opened_at: sameRun && existing ? existing.opened_at : now,
    expires_at: now + STEER_TURN_LEASE_MS,
  }
  return { state: current, opened: true }
}

/**
 * Takes one steer into the inbox, or refuses it. A refusal is always a fact
 * about the run (not live, or already past the point of reading it), never a
 * capacity guess.
 *
 * Both verdicts are recorded against `client_message_id`, so the relay's retry
 * cannot change the answer and cannot move the message to another run: an
 * accepted item keeps its id, a refused one keeps its refusal, and a message
 * that arrives naming a different run is refused as stale.
 */
export function acceptSteer(
  state: SteerInboxState | undefined,
  steer: SteerRequest,
  now: number,
): { state: SteerInboxState, result: SteerAcceptResult } {
  const current = pruneSteerInbox(state, now)
  const conversationId = steer.conversation_id
  // Dedupe first: the same relay retry is the same request, whatever has
  // happened to the thread since — including a turn that has closed or a
  // successor run that would otherwise take it.
  const already = current.seen[steer.client_message_id]
  if (already) {
    if (already.run_id !== steer.run_id) {
      return { state: current, result: { accepted: false, error: 'STALE_RUN' } }
    }
    if (already.accepted) return { state: current, result: { accepted: true, id: already.id } }
    return { state: current, result: { accepted: false, error: already.error || 'STALE_RUN' } }
  }

  const refusal = admit(current, steer, now)
  if (refusal) {
    current.seen = boundSeen({
      ...current.seen,
      [steer.client_message_id]: { id: '', at: now, run_id: steer.run_id, accepted: false, error: refusal },
    })
    return { state: current, result: { accepted: false, error: refusal } }
  }

  const id = crypto.randomUUID()
  const seq = current.next_seq
  current.next_seq = seq + 1
  current.items = [...current.items, {
    id,
    seq,
    conversation_id: conversationId,
    run_id: steer.run_id,
    client_message_id: steer.client_message_id,
    content: steer.content,
    accepted_at: now,
  }]
  current.seen = boundSeen({ ...current.seen, [steer.client_message_id]: { id, at: now, run_id: steer.run_id, accepted: true } })
  return { state: current, result: { accepted: true, id } }
}

/** Why this run cannot take the steer, or null when it can. */
function admit(current: SteerInboxState, steer: SteerRequest, now: number): SteerAcceptError | null {
  // Pruning already dropped expired fences, so an absent one is NOT_ACTIVE: the
  // run never registered, or its lease has run out.
  const active = current.active[steer.conversation_id]
  if (!active) return 'NOT_ACTIVE'
  if (active.closed_at) return 'STALE_RUN'
  if (active.run_id !== steer.run_id || active.lane !== 'interactive' || active.expires_at <= now) {
    return 'STALE_RUN'
  }
  return current.items.length >= MAX_STEER_ITEMS ? 'INBOX_FULL' : null
}

/**
 * Hands the turn its next accepted inputs, oldest first. Only the live run of
 * the thread may drain, and only the items accepted **for that run**: a turn
 * that lost the thread, or a successor run of the same thread, cannot consume an
 * input it did not accept.
 *
 * Removing the item here is the whole delivery guarantee: it is drained at a
 * boundary where the loop is about to send it to the model, so an item still in
 * the inbox is an item no turn has seen yet.
 */
export function drainSteers(
  state: SteerInboxState | undefined,
  input: { conversation_id: string, run_id: string, limit?: number },
  now: number,
): { state: SteerInboxState, items: SteerItem[] } {
  const current = pruneSteerInbox(state, now)
  const active = current.active[input.conversation_id]
  if (!active || active.closed_at || active.run_id !== input.run_id) {
    return { state: current, items: [] }
  }
  const limit = Math.max(1, Math.min(MAX_STEER_DRAIN, Math.floor(Number(input.limit) || MAX_STEER_DRAIN)))
  const ordered = current.items
    .filter((item) => item.conversation_id === input.conversation_id && item.run_id === input.run_id)
    .sort((a, b) => a.seq - b.seq)
  if (!ordered.length) return { state: current, items: [] }
  const items = ordered.slice(0, limit)
  const taken = new Set(items.map((item) => item.id))
  current.items = current.items.filter((item) => !taken.has(item.id))
  return { state: current, items }
}

/**
 * The turn has reached the boundary past which it will make no further request.
 * Closing is atomic with that decision: from here the run cannot honour an input,
 * so nothing more is accepted for it — and what was accepted and never drained is
 * dropped, because no turn of this run will read it and the thread's next turn is
 * not the turn it was meant for.
 */
export function closeSteerTurn(
  state: SteerInboxState | undefined,
  input: { conversation_id: string, run_id: string },
  now: number,
): SteerInboxState {
  const current = pruneSteerInbox(state, now)
  const active = current.active[input.conversation_id]
  if (!active || active.run_id !== input.run_id) return current
  current.active[input.conversation_id] = { ...active, closed_at: active.closed_at || now }
  current.items = current.items.filter((item) => item.run_id !== input.run_id)
  return current
}

/**
 * The owner stopped this run. Same rule as a close, with the reason recorded at
 * the call site: the inputs accepted for this run were corrections to an answer
 * that is no longer coming, and replaying them into the next turn would answer a
 * message the owner already withdrew.
 */
export function cancelSteerTurn(
  state: SteerInboxState | undefined,
  input: { conversation_id: string, run_id: string },
  now: number,
): SteerInboxState {
  return closeSteerTurn(state, input, now)
}

/**
 * Deletion. With a conversation, that thread's fence and items go; without one,
 * every steer this agent holds. Dedupe keys are left to their own TTL: they hold
 * no content, and forgetting one early would let the relay's retry enqueue a
 * duplicate.
 */
export function deleteSteerInbox(
  state: SteerInboxState | undefined,
  conversationId: string,
  now: number,
): SteerInboxState {
  const current = pruneSteerInbox(state, now)
  if (!conversationId) return { ...current, active: {}, items: [] }
  const active = { ...current.active }
  delete active[conversationId]
  return { ...current, active, items: current.items.filter((item) => item.conversation_id !== conversationId) }
}

function boundSeen(seen: Record<string, SteerSeen>): Record<string, SteerSeen> {
  const newest = Object.entries(seen)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_STEER_SEEN)
  return Object.fromEntries(newest)
}
