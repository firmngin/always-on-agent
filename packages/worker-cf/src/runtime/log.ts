/**
 * Log level gate and warning throttle for the Worker (and the self-hosted
 * runner, which boots the same source).
 *
 * `LOG_LEVEL` defaults to `info`: debug carries per-run diagnostics and
 * successful registration/heartbeat chatter, so an idle deployment stays quiet.
 * Accepted values: debug | info | warn | error | off (unknown falls back to info).
 *
 * Entries are passed through to `console` untouched (one object per event); the
 * self-hosted runner serializes them to a single line at the console boundary.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type LogSetting = LogLevel | 'off'

const RANK: Record<LogSetting, number> = { debug: 0, info: 1, warn: 2, error: 3, off: 4 }
let setting: LogSetting = 'info'

export function configureLogLevel(env: { LOG_LEVEL?: string } | null | undefined): void {
  const raw = String(env?.LOG_LEVEL || '').trim().toLowerCase()
  setting = raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error' || raw === 'off'
    ? raw
    : 'info'
}

export function currentLogLevel(): LogSetting {
  return setting
}

export function logAt(level: LogLevel, entry: unknown): boolean {
  if (RANK[level] < RANK[setting]) return false
  if (level === 'error') console.error(entry)
  else if (level === 'warn') console.warn(entry)
  else console.log(entry)
  return true
}

export function logDebug(entry: unknown): void {
  logAt('debug', entry)
}

export function logInfo(entry: unknown): void {
  logAt('info', entry)
}

export function logWarn(entry: unknown): void {
  logAt('warn', entry)
}

export function logError(entry: unknown): void {
  logAt('error', entry)
}

/** Five minutes: a repeated failure is still visible without flooding a log. */
export const THROTTLE_INTERVAL_MS = 5 * 60_000
const throttled = new Map<string, { last: number; suppressed: number }>()

/**
 * Emits the first occurrence of `key` and then at most one line per interval,
 * carrying how many repeats were dropped (`repeated`). Returns whether it emitted.
 */
export function logThrottled(
  level: LogLevel,
  key: string,
  entry: Record<string, unknown>,
  options: { now?: number; intervalMs?: number } = {},
): boolean {
  if (RANK[level] < RANK[setting]) return false
  const now = options.now ?? Date.now()
  const intervalMs = options.intervalMs ?? THROTTLE_INTERVAL_MS
  const previous = throttled.get(key)
  if (!previous) {
    throttled.set(key, { last: now, suppressed: 0 })
    return logAt(level, entry)
  }
  if (now - previous.last >= intervalMs) {
    const repeated = previous.suppressed
    throttled.set(key, { last: now, suppressed: 0 })
    return logAt(level, repeated > 0 ? { ...entry, repeated } : entry)
  }
  previous.suppressed += 1
  return false
}

/** Test helper: resets the module's level and throttle state. */
export function resetLogStateForTests(): void {
  setting = 'info'
  throttled.clear()
}
