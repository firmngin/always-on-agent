/**
 * Local analytics for the self-hosted runtime: CPU/RAM/disk samples and token
 * usage per model and per agent. Everything lives in <DATA_DIR>/analytics.sqlite
 * (separate from chat.sqlite), stays on the host, and is pruned by age and by
 * size (oldest rows first plus incremental vacuum) so the file stays bounded.
 */

import { mkdirSync, statfsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { UsageObserver, UsageObserverInput } from '../../worker-cf/src/index.ts'

export type AnalyticsRangeKey = '1h' | '24h' | '7d' | '30d' | '90d'

export const DEFAULT_ANALYTICS_RANGE: AnalyticsRangeKey = '7d'

const RANGE_CONFIG: Record<AnalyticsRangeKey, { windowMs: number; systemBucketMs: number; tokenBucketMs: number }> = {
  '1h': { windowMs: 3_600_000, systemBucketMs: 60_000, tokenBucketMs: 300_000 },
  '24h': { windowMs: 86_400_000, systemBucketMs: 300_000, tokenBucketMs: 3_600_000 },
  '7d': { windowMs: 604_800_000, systemBucketMs: 3_600_000, tokenBucketMs: 86_400_000 },
  '30d': { windowMs: 2_592_000_000, systemBucketMs: 21_600_000, tokenBucketMs: 86_400_000 },
  '90d': { windowMs: 7_776_000_000, systemBucketMs: 86_400_000, tokenBucketMs: 86_400_000 },
}

export const ANALYTICS_RANGE_KEYS = Object.keys(RANGE_CONFIG) as AnalyticsRangeKey[]

export function isAnalyticsRange(value: unknown): value is AnalyticsRangeKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(RANGE_CONFIG, value)
}

const MIN_STORE_MAX_BYTES = 16 * 1024
const DAY_MS = 86_400_000
const PRUNE_INTERVAL_MS = 60_000
const ERROR_LOG_INTERVAL_MS = 60_000
const PRUNE_BATCH_START = 500
const PRUNE_BATCH_MAX = 50_000
const PRUNE_MAX_ITERATIONS = 64
const WAL_SIZE_LIMIT_BYTES = 8 * 1024 * 1024

const SQL_CREATE_SAMPLES = `CREATE TABLE IF NOT EXISTS samples (
  ts INTEGER PRIMARY KEY,
  cpu_pct REAL NOT NULL,
  rss_bytes INTEGER NOT NULL,
  heap_used_bytes INTEGER NOT NULL,
  disk_used_bytes INTEGER NOT NULL,
  disk_total_bytes INTEGER NOT NULL,
  uptime_s INTEGER NOT NULL
)`

const SQL_CREATE_USAGE = `CREATE TABLE IF NOT EXISTS usage_events (
  ts INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  conversation_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  prompt_tokens INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, seq)
)`

const SQL_INSERT_SAMPLE = `INSERT OR REPLACE INTO samples
  (ts, cpu_pct, rss_bytes, heap_used_bytes, disk_used_bytes, disk_total_bytes, uptime_s)
  VALUES (?, ?, ?, ?, ?, ?, ?)`

const SQL_INSERT_USAGE = `INSERT OR IGNORE INTO usage_events
  (ts, run_id, seq, conversation_id, workspace_id, agent_id, agent_name, model, prompt_tokens, completion_tokens, duration_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

const SQL_DELETE_SAMPLES_AGE = 'DELETE FROM samples WHERE ts < ?'
const SQL_DELETE_USAGE_AGE = 'DELETE FROM usage_events WHERE ts < ?'
// Oldest-first rotation: samples and usage events are each trimmed from the head.
const SQL_DELETE_OLDEST_SAMPLES = `DELETE FROM samples WHERE rowid IN (
  SELECT rowid FROM samples ORDER BY ts ASC, rowid ASC LIMIT ?
)`
const SQL_DELETE_OLDEST_USAGE = `DELETE FROM usage_events WHERE rowid IN (
  SELECT rowid FROM usage_events ORDER BY ts ASC, rowid ASC LIMIT ?
)`
const SQL_COUNT_SAMPLES = 'SELECT COUNT(*) AS count FROM samples'
const SQL_COUNT_USAGE = 'SELECT COUNT(*) AS count FROM usage_events'

const SQL_LATEST_SAMPLE = `SELECT ts, cpu_pct, rss_bytes, heap_used_bytes, disk_used_bytes, disk_total_bytes, uptime_s
  FROM samples WHERE ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 1`

const SQL_SYSTEM_SERIES = `SELECT
  CAST(ts / ? AS INTEGER) * ? AS bucket,
  AVG(cpu_pct) AS cpu_avg,
  MAX(cpu_pct) AS cpu_max,
  AVG(rss_bytes) AS rss_avg,
  MAX(rss_bytes) AS rss_max,
  AVG(heap_used_bytes) AS heap_used_avg,
  AVG(disk_used_bytes) AS disk_used_avg,
  AVG(disk_total_bytes) AS disk_total_avg,
  COUNT(*) AS samples
  FROM samples WHERE ts >= ? AND ts <= ?
  GROUP BY bucket ORDER BY bucket ASC`

const SQL_SYSTEM_STATS = `SELECT
  AVG(cpu_pct) AS cpu_avg,
  MAX(cpu_pct) AS cpu_max,
  AVG(rss_bytes) AS rss_avg,
  MAX(rss_bytes) AS rss_max,
  COUNT(*) AS samples
  FROM samples WHERE ts >= ? AND ts <= ?`

const SQL_TOKEN_TOTALS = `SELECT
  COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
  COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
  COUNT(*) AS requests,
  COUNT(DISTINCT agent_id) AS agents,
  COUNT(DISTINCT NULLIF(model, '')) AS models
  FROM usage_events WHERE ts >= ? AND ts <= ?`

const SQL_TOKEN_SERIES_BY_MODEL = `SELECT
  CAST(ts / ? AS INTEGER) * ? AS bucket,
  model,
  COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
  COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
  COUNT(*) AS requests
  FROM usage_events WHERE ts >= ? AND ts <= ?
  GROUP BY bucket, model ORDER BY bucket ASC, model ASC`

const SQL_TOKEN_SERIES_BY_AGENT = `SELECT
  CAST(ts / ? AS INTEGER) * ? AS bucket,
  agent_id,
  COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
  COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
  COUNT(*) AS requests
  FROM usage_events WHERE ts >= ? AND ts <= ?
  GROUP BY bucket, agent_id ORDER BY bucket ASC, agent_id ASC`

const SQL_AGENT_NAMES = `SELECT agent_id, agent_name FROM (
  SELECT agent_id, agent_name,
         ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY ts DESC, rowid DESC) AS rn
  FROM usage_events
  WHERE ts >= ? AND ts <= ? AND agent_name <> ''
) WHERE rn = 1`

const SQL_AGENT_MODELS = `SELECT DISTINCT agent_id, model
  FROM usage_events WHERE ts >= ? AND ts <= ? AND model <> ''
  ORDER BY agent_id ASC, model ASC`

const SQL_AGENTS = `SELECT
  agent_id,
  COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
  COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
  COUNT(*) AS requests,
  AVG(duration_ms) AS avg_duration_ms,
  MAX(ts) AS last_used_at
  FROM usage_events WHERE ts >= ? AND ts <= ?
  GROUP BY agent_id
  ORDER BY SUM(prompt_tokens) + SUM(completion_tokens) DESC, agent_id ASC`

export interface SystemSample {
  cpu_pct: number
  rss_bytes: number
  heap_used_bytes: number
  disk_used_bytes: number
  disk_total_bytes: number
  uptime_s: number
}

export interface AnalyticsOptions {
  dataDir: string
  sampleIntervalMs: number
  retentionDays: number
  maxBytes: number
  enabled: boolean
  version: string
  build: string
  log?: (line: string) => void
  now?: () => number
  sample?: () => SystemSample
}

export interface SystemSeriesPoint {
  bucket: number
  cpu_avg: number
  cpu_max: number
  rss_avg: number
  rss_max: number
  heap_used_avg: number
  disk_used_avg: number
  disk_total_avg: number
  samples: number
}

export interface TokenSeriesPoint {
  bucket: number
  model: string
  prompt_tokens: number
  completion_tokens: number
  requests: number
}

export interface AgentSeriesPoint {
  bucket: number
  agent_id: string
  agent_name: string
  prompt_tokens: number
  completion_tokens: number
  requests: number
}

export interface AgentUsageRow {
  agent_id: string
  agent_name: string
  models: string[]
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  requests: number
  avg_duration_ms: number
  last_used_at: number
}

export interface AnalyticsOverview {
  version: string
  build: string
  generated_at: string
  range: { key: AnalyticsRangeKey; from: number; to: number; system_bucket_ms: number; token_bucket_ms: number }
  system: {
    latest: (SystemSample & { ts: number }) | null
    series: SystemSeriesPoint[]
    stats: {
      cpu_avg: number
      cpu_max: number
      rss_avg: number
      rss_max: number
      disk_used_bytes: number
      disk_total_bytes: number
    }
  }
  tokens: {
    totals: {
      prompt_tokens: number
      completion_tokens: number
      total_tokens: number
      requests: number
      agents: number
      models: number
    }
    series: TokenSeriesPoint[]
    series_by_agent: AgentSeriesPoint[]
    agents: AgentUsageRow[]
  }
}

export interface AnalyticsStore {
  readonly observer: UsageObserver
  start(): void
  sampleNow(): void
  recordUsage(input: UsageObserverInput): void
  prune(): void
  overview(range?: string): AnalyticsOverview
  close(): void
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'bigint') return Number(value)
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function roundTo(value: unknown, digits: number): number {
  const factor = 10 ** digits
  return Math.round(toNumber(value) * factor) / factor
}

function toInt(value: unknown): number {
  return Math.round(toNumber(value))
}

class SqliteAnalytics implements AnalyticsStore {
  readonly observer: UsageObserver
  private readonly db: DatabaseSync
  private readonly dbPath: string
  private readonly statements = new Map<string, StatementSync>()
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | null = null
  private lastPruneAt = 0
  private lastErrorLogAt = 0
  private lastCpuUsage: NodeJS.CpuUsage | null = null
  private lastCpuAt: number | null = null
  private closed = false

  constructor(private readonly options: AnalyticsOptions) {
    mkdirSync(options.dataDir, { recursive: true })
    this.dbPath = join(options.dataDir, 'analytics.sqlite')
    this.now = options.now ?? (() => Date.now())
    this.observer = { recordUsage: (input) => this.recordUsage(input) }
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec('PRAGMA journal_mode=WAL')
    this.db.exec('PRAGMA synchronous=NORMAL')
    this.db.exec('PRAGMA busy_timeout=5000')
    const autoVacuum = toNumber((this.db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: unknown } | undefined)?.auto_vacuum)
    // SQLite's pragma value for INCREMENTAL is 2 (FULL is 1).
    if (autoVacuum !== 2) {
      this.db.exec('PRAGMA auto_vacuum=INCREMENTAL')
      this.db.exec('VACUUM')
    }
    this.db.exec(`PRAGMA journal_size_limit=${WAL_SIZE_LIMIT_BYTES}`)
    this.db.exec(SQL_CREATE_SAMPLES)
    this.db.exec(SQL_CREATE_USAGE)
    this.db.exec('CREATE INDEX IF NOT EXISTS usage_events_ts ON usage_events(ts)')
    this.db.exec('CREATE INDEX IF NOT EXISTS usage_events_agent_ts ON usage_events(agent_id, ts)')
    this.lastPruneAt = this.now()
    this.prune()
  }

  start(): void {
    if (this.closed || this.timer) return
    this.sampleNow()
    this.timer = setInterval(() => this.sampleNow(), this.options.sampleIntervalMs)
    this.timer.unref()
  }

  sampleNow(): void {
    if (this.closed) return
    try {
      const sample = this.options.sample ? this.options.sample() : this.collectSample()
      const ts = Math.trunc(this.now())
      this.statement(SQL_INSERT_SAMPLE).run(
        ts,
        roundTo(sample.cpu_pct, 2),
        toInt(sample.rss_bytes),
        toInt(sample.heap_used_bytes),
        toInt(sample.disk_used_bytes),
        toInt(sample.disk_total_bytes),
        toInt(sample.uptime_s),
      )
    } catch (error) {
      this.logError('sample', error)
    }
    if (this.now() - this.lastPruneAt >= PRUNE_INTERVAL_MS) this.prune()
  }

  recordUsage(input: UsageObserverInput): void {
    if (this.closed) return
    try {
      this.statement(SQL_INSERT_USAGE).run(
        Math.trunc(toNumber(input.ts)),
        String(input.run_id ?? ''),
        Math.trunc(toNumber(input.seq)),
        String(input.conversation_id ?? ''),
        String(input.workspace_id ?? ''),
        String(input.agent_id ?? ''),
        String(input.agent_name ?? ''),
        String(input.model ?? ''),
        Math.trunc(toNumber(input.prompt_tokens)),
        Math.trunc(toNumber(input.completion_tokens)),
        Math.trunc(toNumber(input.duration_ms)),
      )
    } catch (error) {
      this.logError('record_usage', error)
    }
  }

  prune(): void {
    if (this.closed) return
    let removedByAge = 0
    let removedBySize = 0
    try {
      const cutoff = this.now() - this.options.retentionDays * DAY_MS
      removedByAge = this.deleteRows(SQL_DELETE_SAMPLES_AGE, cutoff) + this.deleteRows(SQL_DELETE_USAGE_AGE, cutoff)
      // Checkpoint and reclaim before measuring: un-checkpointed WAL pages are
      // transient and must not trigger rotation on their own.
      this.reclaim()
      let batch = PRUNE_BATCH_START
      for (let iteration = 0; iteration < PRUNE_MAX_ITERATIONS; iteration += 1) {
        const before = this.sizeBytes()
        if (before <= this.options.maxBytes) break
        const deletedSamples = this.deleteRows(SQL_DELETE_OLDEST_SAMPLES, batch)
        const deletedUsage = this.deleteRows(SQL_DELETE_OLDEST_USAGE, batch)
        const deleted = deletedSamples + deletedUsage
        if (deleted === 0) break
        removedBySize += deleted
        this.reclaim()
        const after = this.sizeBytes()
        if (after <= this.options.maxBytes) break
        let nextBatch = Math.min(batch * 2, PRUNE_BATCH_MAX)
        if (after < before) {
          // Size the next batch from the observed bytes/row so rotation lands
          // just under the cap instead of overshooting and discarding recent rows.
          const bytesPerRow = (before - after) / deleted
          if (bytesPerRow > 0) {
            // The batch is applied to both tables, so the per-table count is
            // half the estimated row count and avoids wiping recent rows.
            const rowsToDelete = (after - this.options.maxBytes) / bytesPerRow
            nextBatch = Math.max(1, Math.min(PRUNE_BATCH_MAX, Math.ceil(rowsToDelete / 2)))
          }
        }
        const remaining = Math.max(this.countRows(SQL_COUNT_SAMPLES), this.countRows(SQL_COUNT_USAGE))
        if (remaining === 0) break
        // Never delete more than half of what is left in one step: page-level
        // fragmentation makes bytes/row estimates noisy, and halving converges
        // without wiping recent rows when the cap still leaves room for some.
        batch = Math.max(1, Math.min(nextBatch, Math.ceil(remaining / 2)))
      }
    } catch (error) {
      this.logError('prune', error)
    } finally {
      this.lastPruneAt = this.now()
      const removed = removedByAge + removedBySize
      if (removed > 0) {
        this.log(`analytics pruned: removed=${removed} age_removed=${removedByAge} size_removed=${removedBySize} size_bytes=${this.sizeBytes()}`)
      }
    }
  }

  overview(range: string = DEFAULT_ANALYTICS_RANGE): AnalyticsOverview {
    if (this.closed) throw new Error('analytics: store is closed')
    const key = range === '' ? DEFAULT_ANALYTICS_RANGE : range
    if (!isAnalyticsRange(key)) throw new Error(`unsupported analytics range: ${String(range)}`)
    const config = RANGE_CONFIG[key]
    const to = Math.trunc(this.now())
    const from = to - config.windowMs
    const latest = this.latestSample(from, to)
    const statsRow = (this.statement(SQL_SYSTEM_STATS).get(from, to) as Record<string, unknown> | undefined) ?? {}
    const seriesRows = this.statement(SQL_SYSTEM_SERIES).all(config.systemBucketMs, config.systemBucketMs, from, to) as Array<Record<string, unknown>>
    const systemSeries: SystemSeriesPoint[] = seriesRows.map((row) => ({
      bucket: toInt(row.bucket),
      cpu_avg: roundTo(row.cpu_avg, 2),
      cpu_max: roundTo(row.cpu_max, 2),
      rss_avg: toInt(row.rss_avg),
      rss_max: toInt(row.rss_max),
      heap_used_avg: toInt(row.heap_used_avg),
      disk_used_avg: toInt(row.disk_used_avg),
      disk_total_avg: toInt(row.disk_total_avg),
      samples: toInt(row.samples),
    }))

    const totalsRow = (this.statement(SQL_TOKEN_TOTALS).get(from, to) as Record<string, unknown> | undefined) ?? {}
    const promptTokens = toInt(totalsRow.prompt_tokens)
    const completionTokens = toInt(totalsRow.completion_tokens)

    const modelSeriesRows = this.statement(SQL_TOKEN_SERIES_BY_MODEL)
      .all(config.tokenBucketMs, config.tokenBucketMs, from, to) as Array<Record<string, unknown>>
    const series: TokenSeriesPoint[] = modelSeriesRows.map((row) => ({
      bucket: toInt(row.bucket),
      model: String(row.model ?? ''),
      prompt_tokens: toInt(row.prompt_tokens),
      completion_tokens: toInt(row.completion_tokens),
      requests: toInt(row.requests),
    }))

    const nameRows = this.statement(SQL_AGENT_NAMES).all(from, to) as Array<Record<string, unknown>>
    const names = new Map<string, string>()
    for (const row of nameRows) {
      const agentId = String(row.agent_id ?? '')
      if (agentId) names.set(agentId, String(row.agent_name ?? ''))
    }

    const agentSeriesRows = this.statement(SQL_TOKEN_SERIES_BY_AGENT)
      .all(config.tokenBucketMs, config.tokenBucketMs, from, to) as Array<Record<string, unknown>>
    const seriesByAgent: AgentSeriesPoint[] = agentSeriesRows.map((row) => {
      const agentId = String(row.agent_id ?? '')
      return {
        bucket: toInt(row.bucket),
        agent_id: agentId,
        agent_name: names.get(agentId) ?? '',
        prompt_tokens: toInt(row.prompt_tokens),
        completion_tokens: toInt(row.completion_tokens),
        requests: toInt(row.requests),
      }
    })

    const modelRows = this.statement(SQL_AGENT_MODELS).all(from, to) as Array<Record<string, unknown>>
    const modelsByAgent = new Map<string, string[]>()
    for (const row of modelRows) {
      const agentId = String(row.agent_id ?? '')
      const model = String(row.model ?? '')
      if (!agentId || !model) continue
      const list = modelsByAgent.get(agentId) ?? []
      list.push(model)
      modelsByAgent.set(agentId, list)
    }

    const agentRows = this.statement(SQL_AGENTS).all(from, to) as Array<Record<string, unknown>>
    const agents: AgentUsageRow[] = agentRows.map((row) => {
      const agentId = String(row.agent_id ?? '')
      const agentPrompt = toInt(row.prompt_tokens)
      const agentCompletion = toInt(row.completion_tokens)
      return {
        agent_id: agentId,
        agent_name: names.get(agentId) ?? '',
        models: modelsByAgent.get(agentId) ?? [],
        prompt_tokens: agentPrompt,
        completion_tokens: agentCompletion,
        total_tokens: agentPrompt + agentCompletion,
        requests: toInt(row.requests),
        avg_duration_ms: toInt(row.avg_duration_ms),
        last_used_at: toInt(row.last_used_at),
      }
    })
    agents.sort((a, b) => b.total_tokens - a.total_tokens || a.agent_id.localeCompare(b.agent_id))

    return {
      version: this.options.version,
      build: this.options.build,
      generated_at: new Date(to).toISOString(),
      range: {
        key,
        from,
        to,
        system_bucket_ms: config.systemBucketMs,
        token_bucket_ms: config.tokenBucketMs,
      },
      system: {
        latest,
        series: systemSeries,
        stats: {
          cpu_avg: roundTo(statsRow.cpu_avg, 2),
          cpu_max: roundTo(statsRow.cpu_max, 2),
          rss_avg: toInt(statsRow.rss_avg),
          rss_max: toInt(statsRow.rss_max),
          disk_used_bytes: latest ? latest.disk_used_bytes : 0,
          disk_total_bytes: latest ? latest.disk_total_bytes : 0,
        },
      },
      tokens: {
        totals: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          requests: toInt(totalsRow.requests),
          agents: toInt(totalsRow.agents),
          models: toInt(totalsRow.models),
        },
        series,
        series_by_agent: seriesByAgent,
        agents,
      },
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.statements.clear()
    try {
      this.db.close()
    } catch {
      // Already closed.
    }
  }

  private collectSample(): SystemSample {
    const usage = process.cpuUsage()
    const nowMs = performance.now()
    let cpuPct = 0
    if (this.lastCpuUsage && this.lastCpuAt !== null) {
      const elapsedMicros = (nowMs - this.lastCpuAt) * 1000
      const deltaMicros = (usage.user - this.lastCpuUsage.user) + (usage.system - this.lastCpuUsage.system)
      if (elapsedMicros > 0 && deltaMicros > 0) cpuPct = (deltaMicros / elapsedMicros) * 100
    }
    this.lastCpuUsage = usage
    this.lastCpuAt = nowMs
    const memory = process.memoryUsage()
    let diskUsedBytes = 0
    let diskTotalBytes = 0
    try {
      const info = statfsSync(this.options.dataDir, { bigint: true })
      const blockSize = toNumber(info.bsize)
      const blocks = toNumber(info.blocks)
      const freeBlocks = toNumber(info.bfree)
      if (blockSize > 0 && blocks > 0) {
        diskTotalBytes = blocks * blockSize
        diskUsedBytes = Math.max(0, (blocks - freeBlocks) * blockSize)
      }
    } catch {
      // Filesystems without statfs support report zero disk rather than failing the sample.
    }
    return {
      cpu_pct: cpuPct,
      rss_bytes: memory.rss,
      heap_used_bytes: memory.heapUsed,
      disk_used_bytes: diskUsedBytes,
      disk_total_bytes: diskTotalBytes,
      uptime_s: Math.round(process.uptime()),
    }
  }

  private latestSample(from: number, to: number): (SystemSample & { ts: number }) | null {
    const row = this.statement(SQL_LATEST_SAMPLE).get(from, to) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      ts: toInt(row.ts),
      cpu_pct: roundTo(row.cpu_pct, 2),
      rss_bytes: toInt(row.rss_bytes),
      heap_used_bytes: toInt(row.heap_used_bytes),
      disk_used_bytes: toInt(row.disk_used_bytes),
      disk_total_bytes: toInt(row.disk_total_bytes),
      uptime_s: toInt(row.uptime_s),
    }
  }

  private deleteRows(sql: string, value: number): number {
    const result = this.statement(sql).run(value)
    return Math.max(0, toInt(result.changes))
  }

  private countRows(sql: string): number {
    const row = this.statement(sql).get() as { count?: unknown } | undefined
    return Math.max(0, toInt(row?.count))
  }

  private reclaim(): void {
    try {
      this.db.exec('PRAGMA incremental_vacuum')
    } catch {
      try {
        this.db.exec('VACUUM')
      } catch {
        // Nothing else to reclaim with.
      }
    }
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // A busy checkpoint is retried on the next prune.
    }
  }

  private sizeBytes(): number {
    let total = 0
    for (const file of [this.dbPath, `${this.dbPath}-wal`]) {
      try {
        total += statSync(file).size
      } catch {
        // Missing sidecar counts as zero.
      }
    }
    return total
  }

  private statement(sql: string): StatementSync {
    const cached = this.statements.get(sql)
    if (cached) return cached
    const prepared = this.db.prepare(sql)
    this.statements.set(sql, prepared)
    return prepared
  }

  private log(line: string): void {
    this.options.log?.(line)
  }

  private logError(stage: string, error: unknown): void {
    const now = Date.now()
    if (now - this.lastErrorLogAt < ERROR_LOG_INTERVAL_MS) return
    this.lastErrorLogAt = now
    this.log(`analytics ${stage} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function openAnalytics(options: AnalyticsOptions): AnalyticsStore | null {
  if (!options.enabled) return null
  if (!Number.isFinite(options.maxBytes) || options.maxBytes < MIN_STORE_MAX_BYTES) {
    throw new Error(`analytics: maxBytes must be at least ${MIN_STORE_MAX_BYTES}`)
  }
  if (!Number.isFinite(options.sampleIntervalMs) || options.sampleIntervalMs <= 0) {
    throw new Error('analytics: sampleIntervalMs must be positive')
  }
  if (!Number.isFinite(options.retentionDays) || options.retentionDays <= 0) {
    throw new Error('analytics: retentionDays must be positive')
  }
  return new SqliteAnalytics(options)
}
