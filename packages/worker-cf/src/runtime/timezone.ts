/**
 * The owner's timezone, for everything the agent does with a clock.
 *
 * A self-hosted container runs in UTC and a Worker runs in UTC; an owner in
 * `Asia/Jakarta` or `America/New_York` does not. Two things follow from that and
 * are implemented here, once, for both hosts:
 *
 *  - **A schedule's cron expression is authored on the owner's wall clock.** The
 *    same expression must fire at the same *local* time every day, so "09:00"
 *    stays 09:00 through a DST change — which a UTC cron cannot express, because
 *    the UTC instant moves by an hour twice a year. `nextCronOccurrenceMs()`
 *    evaluates the expression in the zone and answers the instant.
 *  - **The clock the model reads is the owner's.** `promptClock()` renders the
 *    current instant in the zone, naming the zone, so "what happened yesterday"
 *    means the owner's yesterday.
 *
 * Zone math is `Intl.DateTimeFormat.formatToParts` only — no fixed offsets, no
 * `process.env.TZ`, no dependency. The platform's own zone database therefore
 * decides DST, including the two cases that break naive implementations:
 *  - **Spring forward**: a wall-clock time that does not exist is skipped, the
 *    way cron skips it (02:30 on a night that jumps 02:00 → 03:00 does not run
 *    at 03:30; it does not run at all),
 *  - **Fall back**: a wall-clock time that happens twice fires once, at the
 *    earlier instant.
 *
 * Wire and storage values stay UTC (ISO-8601); only the rendering and the
 * cron evaluation are zoned.
 */

/** Used when the backend sends nothing, an empty value, or an unusable zone. */
export const DEFAULT_TIME_ZONE = 'UTC'

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
/** `0 0 29 2 *` recurs every four years; this bound is what keeps it terminating. */
const MAX_SEARCH_DAYS = 366 * 8

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const formatters = new Map<string, Intl.DateTimeFormat>()

/**
 * The formatter for one zone, cached: creating one is the expensive part and
 * this runs on every schedule arm and every prompt.
 */
function formatter(zone: string): Intl.DateTimeFormat {
  const cached = formatters.get(zone)
  if (cached) return cached
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  // Prime it once: the first formatToParts call builds the zone data, and an
  // unusable zone throws there or not at all.
  created.formatToParts(new Date(0))
  formatters.set(zone, created)
  return created
}

/** An ECMA-402 offset zone (`+07:00`, `-0500`): a fixed offset, never a location. */
const OFFSET_ZONE = /^[+-]\d{2}:?\d{2}$/

/** True when the platform's zone database knows `zone` as an IANA location. */
export function isTimeZone(zone: unknown): boolean {
  if (typeof zone !== 'string') return false
  const value = zone.trim()
  if (!value || value.length > 64) return false
  // A fixed offset is not a location: it would peg the owner to one side of
  // their own DST change, and not every runtime accepts it as a zone either.
  if (OFFSET_ZONE.test(value)) return false
  try {
    formatter(value)
    return true
  } catch {
    return false
  }
}

/**
 * The zone to use for `raw`: the named one when it is a real IANA location,
 * `UTC` otherwise. A backend that sends nothing, or a client that sends
 * `+07:00`, cannot silently shift every schedule — the fallback is stated.
 */
export function normalizeTimeZone(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_TIME_ZONE
  const value = raw.trim()
  if (!value) return DEFAULT_TIME_ZONE
  return isTimeZone(value) ? value : DEFAULT_TIME_ZONE
}

export interface WallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  /** 0 = Sunday … 6 = Saturday, in this zone. */
  weekday: number
}

/** The wall clock of `instantMs` in `zone`. */
export function wallClockAt(instantMs: number, zone: string): WallClock {
  const parts = formatter(normalizeTimeZone(zone)).formatToParts(new Date(instantMs))
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((part) => part.type === type)
    return found ? Number(found.value) : 0
  }
  const wall: WallClock = {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    // `h23` never reports 24; a locale that mandates h24 would break the math
    // below, so it is folded here rather than trusted.
    hour: read('hour') % 24,
    minute: read('minute'),
    second: read('second'),
    weekday: 0,
  }
  wall.weekday = new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay()
  return wall
}

/** The zone's offset at `instantMs`, in milliseconds east of UTC. */
export function zoneOffsetMs(instantMs: number, zone: string): number {
  const whole = Math.floor(instantMs / 1000) * 1000
  const wall = wallClockAt(whole, zone)
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - whole
}

/**
 * The instant a wall-clock time names in `zone`, or null when that wall clock
 * does not exist there (the hour a spring-forward skips over).
 */
function resolveWallClock(naiveMs: number, zone: string): number | null {
  const candidates = new Set<number>()
  for (const probe of [naiveMs - DAY_MS, naiveMs, naiveMs + DAY_MS]) {
    const instant = naiveMs - zoneOffsetMs(probe, zone)
    const wall = wallClockAt(instant, zone)
    if (Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) === naiveMs) {
      candidates.add(instant)
    }
  }
  // Ambiguous (fall back): the earlier instant is the one cron runs at.
  return candidates.size ? Math.min(...candidates) : null
}

/** `YYYY-MM-DDTHH:mm:ss`, the shape an ISO-8601 instant carries before its offset. */
function isoShape(wall: WallClock): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}`
}

/** The zone's offset at `instantMs`, rendered as `+07:00` / `-04:00`. */
export function zoneOffsetText(instantMs: number, zone: string): string {
  const offset = zoneOffsetMs(instantMs, zone)
  const sign = offset < 0 ? '-' : '+'
  const total = Math.abs(Math.round(offset / MINUTE_MS))
  return `${sign}${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

/**
 * One instant rendered on the owner's clock, offset included and the zone named:
 * `2026-01-15T09:30:00-05:00[America/New_York]`. The bracketed name is what
 * makes it unambiguous — `-05:00` alone is also Bogotá and Toronto.
 */
export function formatZoned(instantMs: number, zone: string): string {
  const safe = normalizeTimeZone(zone)
  return `${isoShape(wallClockAt(instantMs, safe))}${zoneOffsetText(instantMs, safe)}[${safe}]`
}

/**
 * The clock block the system prompt carries: the owner's local time with the
 * zone named, the matching UTC instant, and the rule for every other time the
 * agent shows. Empty-free by construction — with no backend value it says UTC
 * and says so, instead of pretending the container's zone is the owner's.
 */
export function promptClock(nowMs: number, zone: unknown): string {
  const safe = normalizeTimeZone(zone)
  const wall = wallClockAt(nowMs, safe)
  const declared = String(zone ?? '').trim()
  const fallback = !declared || declared !== safe
    ? ` (the backend sent no usable timezone${declared ? `, "${declared}" is not an IANA location` : ''})`
    : ''
  const lines = [
    '# Current time',
    `Now: ${formatZoned(nowMs, safe)} — ${WEEKDAYS[wall.weekday]} — UTC ${new Date(nowMs).toISOString()}.`,
    `The owner's timezone is ${safe}${fallback}.`,
    `Render every date or time you show the owner in ${safe}, with the zone named, and treat a local time the owner gives you as ${safe} time.`,
    'Times you store, send to a tool, or compare stay UTC ISO-8601 (for example 2026-01-15T14:30:00Z).',
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Cron, evaluated on a wall clock
// ---------------------------------------------------------------------------

/** The five-field dialect the backend validates: star, n, a-b, star with a step, and lists. */
interface CronFields {
  minutes: number[]
  hours: number[]
  months: number[]
  days: number[]
  weekdays: number[]
  /** Vixie cron's rule needs to know whether a day field was restricted at all. */
  dayRestricted: boolean
  weekdayRestricted: boolean
}

const SPANS = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12 },
  { min: 0, max: 7 },
]

const parsedCron = new Map<string, CronFields>()

function parseCronField(field: string, min: number, max: number): number[] {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const [rangePart, stepPart, extra] = part.split('/')
    if (extra !== undefined) throw new Error(`cron field "${field}" has more than one step`)
    const step = stepPart === undefined ? 1 : Number(stepPart)
    if (!Number.isInteger(step) || step <= 0) throw new Error(`cron field "${field}" has an invalid step "${stepPart}"`)
    let start = min
    let end = max
    if (rangePart !== '*') {
      const bounds = rangePart.split('-')
      if (bounds.length > 2) throw new Error(`cron field "${field}" has an invalid range "${rangePart}"`)
      start = Number(bounds[0])
      end = bounds.length === 2 ? Number(bounds[1]) : start
      if (!Number.isInteger(start) || !Number.isInteger(end)) throw new Error(`cron field "${field}" is not numeric`)
      if (start < min || start > max || end < min || end > max) {
        throw new Error(`cron field "${field}" is outside ${min}-${max}`)
      }
      if (end < start) throw new Error(`cron field "${field}" is reversed`)
    }
    for (let value = start; value <= end; value += step) values.add(value)
  }
  return [...values].sort((left, right) => left - right)
}

export function parseCron(cron: string): CronFields {
  const expression = String(cron || '').trim().replace(/\s+/g, ' ')
  const cached = parsedCron.get(expression)
  if (cached) return cached
  const fields = expression.split(' ')
  if (fields.length !== 5) throw new Error(`cron "${expression}" must have exactly five fields`)
  const values = fields.map((field, index) => parseCronField(field, SPANS[index].min, SPANS[index].max))
  // 7 and 0 are both Sunday, as every cron dialect that allows 7 means it.
  const weekdays = [...new Set(values[4].map((value) => value % 7))].sort((left, right) => left - right)
  const parsed: CronFields = {
    minutes: values[0],
    hours: values[1],
    days: values[2],
    months: values[3],
    weekdays,
    dayRestricted: values[2].length !== 31,
    weekdayRestricted: weekdays.length !== 7,
  }
  parsedCron.set(expression, parsed)
  return parsed
}

/** Vixie cron: both day fields restricted means either one may match. */
function dayMatches(fields: CronFields, wall: WallClock): boolean {
  const dayOfMonth = fields.days.includes(wall.day)
  const dayOfWeek = fields.weekdays.includes(wall.weekday)
  if (fields.dayRestricted && fields.weekdayRestricted) return dayOfMonth || dayOfWeek
  return dayOfMonth && dayOfWeek
}

/**
 * The first instant strictly after `afterMs` at which `cron` fires on `zone`'s
 * wall clock. Throws for an expression the dialect does not accept — the caller
 * (a schedule sync) reports it and keeps the other schedules.
 */
export function nextCronOccurrenceMs(cron: string, zone: unknown, afterMs: number): number {
  const safe = normalizeTimeZone(zone)
  const fields = parseCron(cron)
  const start = wallClockAt(afterMs, safe)
  // The search runs on wall-clock milliseconds: the day arithmetic is calendar
  // arithmetic, and the zone only enters when a candidate is resolved to an
  // instant. That is what makes a 09:00 schedule stay at 09:00.
  const startNaive = Date.UTC(start.year, start.month - 1, start.day, start.hour, start.minute)
  for (let offset = 0; offset <= MAX_SEARCH_DAYS; offset += 1) {
    const day = new Date(Date.UTC(start.year, start.month - 1, start.day + offset))
    const wall: WallClock = {
      year: day.getUTCFullYear(),
      month: day.getUTCMonth() + 1,
      day: day.getUTCDate(),
      hour: 0,
      minute: 0,
      second: 0,
      weekday: day.getUTCDay(),
    }
    if (!fields.months.includes(wall.month)) continue
    if (!dayMatches(fields, wall)) continue
    const midnight = Date.UTC(wall.year, wall.month - 1, wall.day)
    for (const hour of fields.hours) {
      for (const minute of fields.minutes) {
        const naive = midnight + hour * HOUR_MS + minute * MINUTE_MS
        if (naive < startNaive) continue
        const instant = resolveWallClock(naive, safe)
        if (instant !== null && instant > afterMs) return instant
      }
    }
  }
  throw new Error(`cron "${cron}" has no occurrence within ${MAX_SEARCH_DAYS} days of ${new Date(afterMs).toISOString()}`)
}
