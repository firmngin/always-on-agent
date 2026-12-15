/**
 * How many tool calls of one loop may be in flight at once.
 *
 * When the model asks for several independent things in one response — two
 * lookups, two sub-agents — the answers should arrive in the time of the slowest,
 * not the sum. The cap is what keeps that from becoming a burst: a provider's
 * rate limit, a workspace MCP server and a subrequest budget are all shared, so
 * the loop runs `TOOL_CONCURRENCY` calls at a time (default 4) and no more.
 *
 * One scope per loop. A sub-agent gets its own scope, never the parent's: a spawn
 * call holds a slot of the parent's scope for its whole lifetime, and a child
 * taking slots from that same scope would wait for the spawn that is waiting for
 * it — a deadlock the moment the cap is reached.
 */

/** Calls in flight per loop when `TOOL_CONCURRENCY` says nothing usable. */
export const DEFAULT_TOOL_CONCURRENCY = 4
/** A cap above this is a burst, not a turn: the ceiling is the config, not the model. */
export const MAX_TOOL_CONCURRENCY = 16

/** `TOOL_CONCURRENCY`, resolved: a whole number in range, or the default. */
export function resolveToolConcurrency(raw: unknown): number {
  const value = Math.floor(Number(raw))
  if (!Number.isFinite(value) || value < 1) return DEFAULT_TOOL_CONCURRENCY
  return Math.min(value, MAX_TOOL_CONCURRENCY)
}

export interface ToolScope {
  /** Runs one tool call, waiting for a free slot first. */
  run<T>(effect: () => Promise<T>): Promise<T>
  /** Calls running right now. */
  inFlight(): number
}

/** A FIFO counting semaphore: no starvation, no priority, no reentrancy. */
export function createToolScope(limit: number): ToolScope {
  const bound = resolveToolConcurrency(limit)
  const waiting: Array<() => void> = []
  let active = 0

  const acquire = (): Promise<void> => {
    if (active < bound) {
      active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => waiting.push(resolve))
  }

  const release = (): void => {
    const next = waiting.shift()
    // The slot is handed straight to the next waiter: it never drops to zero, so
    // a call arriving between a release and the next acquire cannot overtake it.
    if (next) next()
    else active -= 1
  }

  return {
    async run<T>(effect: () => Promise<T>): Promise<T> {
      await acquire()
      try {
        return await effect()
      } finally {
        release()
      }
    },
    inFlight: () => active,
  }
}
