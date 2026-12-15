/**
 * `tool.progress` — what a running tool is doing right now, for the dashboard.
 *
 * A tool that takes seconds (an MCP call the server reports progress on, a
 * sub-agent the parent is waiting for) has nothing to say until it answers. One
 * `tool.progress` event per update would put a model-length burst on the event
 * budget, so the latest text is forwarded at most ~4 times a second per call and
 * whatever was held back is flushed just before the call's own `tool.result`.
 *
 * The throttle is per call id, and both engines share this one implementation so
 * the two hosts and the two engines rate-limit identically.
 */

/** At most ~4 progress events a second per call. */
export const TOOL_PROGRESS_MIN_INTERVAL_MS = 250
/** Characters one progress text may carry; the tail is cut. */
export const TOOL_PROGRESS_MAX_CHARS = 240

/** Emits one progress text for one running call. */
export type ToolProgressSink = (id: string, name: string, text: string) => Promise<void>

export interface ToolProgress {
  /** Latest progress for a running call, throttled. */
  update(id: string, name: string, text: string): Promise<void>
  /** The call ended: send whatever the throttle held back. */
  finish(id: string, name: string): Promise<void>
}

export function createToolProgress(push: ToolProgressSink): ToolProgress {
  const calls = new Map<string, { at: number, last: string, pending: string }>()
  return {
    async update(id: string, name: string, text: string): Promise<void> {
      const value = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, TOOL_PROGRESS_MAX_CHARS)
      if (!id || !value) return
      const entry = calls.get(id) ?? { at: 0, last: '', pending: '' }
      calls.set(id, entry)
      if (value === entry.last || value === entry.pending) return
      const now = Date.now()
      if (!entry.at || now - entry.at >= TOOL_PROGRESS_MIN_INTERVAL_MS) {
        entry.at = now
        entry.last = value
        entry.pending = ''
        await push(id, name, value)
        return
      }
      entry.pending = value
    },
    async finish(id: string, name: string): Promise<void> {
      const entry = calls.get(id)
      if (!entry) return
      calls.delete(id)
      if (entry.pending && entry.pending !== entry.last) {
        entry.last = entry.pending
        await push(id, name, entry.pending)
      }
    },
  }
}
