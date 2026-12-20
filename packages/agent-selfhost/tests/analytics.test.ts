import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import {
  ANALYTICS_RANGE_KEYS,
  isAnalyticsRange,
  openAnalytics,
  type AnalyticsOptions,
  type AnalyticsStore,
  type SystemSample,
} from '../src/analytics.ts'

const DAY_MS = 86_400_000

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-analytics-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function sample(overrides: Partial<SystemSample> = {}): SystemSample {
  return {
    cpu_pct: 25.5,
    rss_bytes: 104_857_600,
    heap_used_bytes: 52_428_800,
    disk_used_bytes: 50_000_000_000,
    disk_total_bytes: 100_000_000_000,
    uptime_s: 42,
    ...overrides,
  }
}

function openStore(
  t: TestContext,
  dataDir: string,
  overrides: Partial<AnalyticsOptions> = {},
): AnalyticsStore {
  const store = openAnalytics({
    dataDir,
    enabled: true,
    sampleIntervalMs: 30_000,
    retentionDays: 90,
    maxBytes: 100 * 1024 * 1024,
    version: '2.8.0',
    build: 'abc123def456',
    log: () => {},
    ...overrides,
  })
  assert.ok(store, 'analytics store must open when enabled')
  t.after(() => store.close())
  return store
}

function dbSize(dataDir: string): number {
  let total = 0
  for (const name of ['analytics.sqlite', 'analytics.sqlite-wal']) {
    try {
      total += statSync(join(dataDir, name)).size
    } catch {
      // Missing sidecar counts as zero.
    }
  }
  return total
}

test('disabled analytics creates no database file', (t) => {
  const dataDir = tempDir(t)
  const store = openAnalytics({
    dataDir,
    enabled: false,
    sampleIntervalMs: 30_000,
    retentionDays: 90,
    maxBytes: 100 * 1024 * 1024,
    version: '2.8.0',
    build: '',
  })
  assert.equal(store, null)
  assert.equal(existsSync(join(dataDir, 'analytics.sqlite')), false)
})

test('samples aggregate into buckets, stats and the latest point', (t) => {
  const dataDir = tempDir(t)
  let now = Date.UTC(2026, 0, 10, 12, 0, 0)
  let current = sample()
  const store = openStore(t, dataDir, { now: () => now, sample: () => current })

  const empty = store.overview('1h')
  assert.equal(empty.version, '2.8.0')
  assert.equal(empty.build, 'abc123def456')
  assert.equal(empty.generated_at, new Date(now).toISOString())
  assert.equal(empty.range.key, '1h')
  assert.equal(empty.range.from, now - 3_600_000)
  assert.equal(empty.range.to, now)
  assert.equal(empty.range.system_bucket_ms, 60_000)
  assert.equal(empty.range.token_bucket_ms, 300_000)
  assert.equal(empty.system.latest, null)
  assert.deepEqual(empty.system.series, [])
  assert.deepEqual(empty.system.stats, {
    cpu_avg: 0,
    cpu_max: 0,
    rss_avg: 0,
    rss_max: 0,
    disk_used_bytes: 0,
    disk_total_bytes: 0,
  })
  assert.deepEqual(empty.tokens, {
    totals: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, requests: 0, agents: 0, models: 0 },
    series: [],
    series_by_agent: [],
    agents: [],
  })

  store.sampleNow()
  now += 120_000
  current = sample({
    cpu_pct: 30.5,
    rss_bytes: 209_715_200,
    heap_used_bytes: 104_857_600,
    disk_used_bytes: 60_000_000_000,
    disk_total_bytes: 100_000_000_000,
    uptime_s: 162,
  })
  store.sampleNow()

  const overview = store.overview('1h')
  assert.equal(overview.system.latest!.ts, now)
  assert.equal(overview.system.latest!.cpu_pct, 30.5)
  assert.equal(overview.system.latest!.rss_bytes, 209_715_200)
  assert.equal(overview.system.series.length, 2)
  const [first, second] = overview.system.series
  assert.equal(first!.cpu_avg, 25.5)
  assert.equal(first!.samples, 1)
  assert.equal(second!.cpu_avg, 30.5)
  assert.equal(second!.rss_avg, 209_715_200)
  assert.equal(second!.disk_used_avg, 60_000_000_000)
  assert.deepEqual(overview.system.stats, {
    cpu_avg: 28,
    cpu_max: 30.5,
    rss_avg: 157_286_400,
    rss_max: 209_715_200,
    disk_used_bytes: 60_000_000_000,
    disk_total_bytes: 100_000_000_000,
  })
})

test('start takes one sample immediately and the interval is unrefed', (t) => {
  const dataDir = tempDir(t)
  const now = Date.UTC(2026, 0, 10, 12, 0, 0)
  const store = openStore(t, dataDir, { now: () => now, sample: () => sample() })
  store.start()
  const overview = store.overview('1h')
  assert.equal(overview.system.series.length, 1)
  assert.equal(overview.system.latest!.ts, now)
  store.close()
  store.close()
  // Calls after close are ignored rather than throwing.
  store.sampleNow()
  store.recordUsage({
    ts: now,
    run_id: 'after-close',
    seq: 1,
    workspace_id: 'w',
    agent_id: 'a',
    agent_name: '',
    model: 'm',
    prompt_tokens: 1,
    completion_tokens: 1,
    duration_ms: 1,
  })
})

test('usage is recorded per model and agent, deduped by run_id and seq, and filtered by range', (t) => {
  const dataDir = tempDir(t)
  const now = Date.UTC(2026, 0, 10, 12, 0, 0)
  const store = openStore(t, dataDir, { now: () => now, sample: () => sample() })

  const record = (input: {
    ts: number
    run_id: string
    seq: number
    agent_id: string
    agent_name: string
    model: string
    prompt_tokens: number
    completion_tokens: number
    duration_ms: number
  }) => {
    store.observer.recordUsage({
      conversation_id: 'conv-1',
      workspace_id: 'workspace-1',
      ...input,
    })
  }

  record({
    ts: now - 3 * DAY_MS,
    run_id: 'run-a-1',
    seq: 1,
    agent_id: 'agent-a',
    agent_name: 'Alpha',
    model: 'openai/gpt-4o-mini',
    prompt_tokens: 100,
    completion_tokens: 20,
    duration_ms: 200,
  })
  record({
    ts: now - 2 * DAY_MS,
    run_id: 'run-b-1',
    seq: 1,
    agent_id: 'agent-b',
    agent_name: 'Beta Old',
    model: 'openai/gpt-4o-mini',
    prompt_tokens: 10,
    completion_tokens: 5,
    duration_ms: 50,
  })
  // A newer event for the same agent and run key is ignored, not added twice.
  record({
    ts: now - 1 * DAY_MS,
    run_id: 'run-a-1',
    seq: 1,
    agent_id: 'agent-a',
    agent_name: 'Alpha',
    model: 'openai/gpt-4o-mini',
    prompt_tokens: 9_999,
    completion_tokens: 9_999,
    duration_ms: 9_999,
  })
  record({
    ts: now - 1 * DAY_MS,
    run_id: 'run-a-2',
    seq: 1,
    agent_id: 'agent-a',
    agent_name: '',
    model: 'anthropic/claude',
    prompt_tokens: 200,
    completion_tokens: 30,
    duration_ms: 300,
  })
  record({
    ts: now - 1 * DAY_MS,
    run_id: 'run-b-2',
    seq: 1,
    agent_id: 'agent-b',
    agent_name: 'Beta',
    model: 'openai/gpt-4o-mini',
    prompt_tokens: 50,
    completion_tokens: 10,
    duration_ms: 100,
  })
  record({
    ts: now - 10 * DAY_MS,
    run_id: 'run-c-1',
    seq: 1,
    agent_id: 'agent-c',
    agent_name: 'Gamma',
    model: 'google/gemini',
    prompt_tokens: 999,
    completion_tokens: 999,
    duration_ms: 999,
  })

  const week = store.overview('7d')
  assert.deepEqual(week.tokens.totals, {
    prompt_tokens: 360,
    completion_tokens: 65,
    total_tokens: 425,
    requests: 4,
    agents: 2,
    models: 2,
  })
  assert.equal(week.range.from, now - 7 * DAY_MS)
  assert.equal(week.range.token_bucket_ms, DAY_MS)

  const dayBucket = (ts: number) => Math.floor(ts / DAY_MS) * DAY_MS
  assert.deepEqual(week.tokens.series, [
    { bucket: dayBucket(now - 3 * DAY_MS), model: 'openai/gpt-4o-mini', prompt_tokens: 100, completion_tokens: 20, requests: 1 },
    { bucket: dayBucket(now - 2 * DAY_MS), model: 'openai/gpt-4o-mini', prompt_tokens: 10, completion_tokens: 5, requests: 1 },
    { bucket: dayBucket(now - 1 * DAY_MS), model: 'anthropic/claude', prompt_tokens: 200, completion_tokens: 30, requests: 1 },
    { bucket: dayBucket(now - 1 * DAY_MS), model: 'openai/gpt-4o-mini', prompt_tokens: 50, completion_tokens: 10, requests: 1 },
  ])
  assert.deepEqual(week.tokens.series_by_agent, [
    {
      bucket: dayBucket(now - 3 * DAY_MS),
      agent_id: 'agent-a',
      agent_name: 'Alpha',
      prompt_tokens: 100,
      completion_tokens: 20,
      requests: 1,
    },
    {
      bucket: dayBucket(now - 2 * DAY_MS),
      agent_id: 'agent-b',
      agent_name: 'Beta',
      prompt_tokens: 10,
      completion_tokens: 5,
      requests: 1,
    },
    {
      bucket: dayBucket(now - 1 * DAY_MS),
      agent_id: 'agent-a',
      agent_name: 'Alpha',
      prompt_tokens: 200,
      completion_tokens: 30,
      requests: 1,
    },
    {
      bucket: dayBucket(now - 1 * DAY_MS),
      agent_id: 'agent-b',
      agent_name: 'Beta',
      prompt_tokens: 50,
      completion_tokens: 10,
      requests: 1,
    },
  ])
  assert.deepEqual(week.tokens.agents, [
    {
      agent_id: 'agent-a',
      agent_name: 'Alpha',
      models: ['anthropic/claude', 'openai/gpt-4o-mini'],
      prompt_tokens: 300,
      completion_tokens: 50,
      total_tokens: 350,
      requests: 2,
      avg_duration_ms: 250,
      last_used_at: now - 1 * DAY_MS,
    },
    {
      agent_id: 'agent-b',
      agent_name: 'Beta',
      models: ['openai/gpt-4o-mini'],
      prompt_tokens: 60,
      completion_tokens: 15,
      total_tokens: 75,
      requests: 2,
      avg_duration_ms: 75,
      last_used_at: now - 1 * DAY_MS,
    },
  ])

  // Default range is 7d; 30d also includes the older agent-c event.
  assert.deepEqual(store.overview().tokens.totals, week.tokens.totals)
  assert.deepEqual(store.overview('').tokens.totals, week.tokens.totals)
  const month = store.overview('30d')
  assert.deepEqual(month.tokens.totals, {
    prompt_tokens: 1_359,
    completion_tokens: 1_064,
    total_tokens: 2_423,
    requests: 5,
    agents: 3,
    models: 3,
  })
  assert.equal(month.tokens.agents[0]!.agent_id, 'agent-c')
})

test('invalid ranges are rejected and the supported list is fixed', (t) => {
  const dataDir = tempDir(t)
  const store = openStore(t, dataDir, { now: () => Date.UTC(2026, 0, 10, 12, 0, 0), sample: () => sample() })
  assert.deepEqual(ANALYTICS_RANGE_KEYS, ['1h', '24h', '7d', '30d', '90d'])
  assert.equal(isAnalyticsRange('7d'), true)
  assert.equal(isAnalyticsRange('1y'), false)
  for (const range of ['1y', '2h', '7D', '24']) {
    assert.throws(() => store.overview(range), /unsupported analytics range/)
  }
})

test('retention deletes rows older than retentionDays and keeps recent ones', (t) => {
  const dataDir = tempDir(t)
  const end = Date.UTC(2026, 0, 10, 12, 0, 0)
  let now = end - 2 * DAY_MS
  const logs: string[] = []
  const store = openStore(t, dataDir, {
    retentionDays: 1,
    now: () => now,
    sample: () => sample(),
    log: (line) => logs.push(line),
  })

  store.sampleNow()
  store.recordUsage({
    ts: now,
    run_id: 'old',
    seq: 1,
    workspace_id: 'w',
    agent_id: 'agent-old',
    agent_name: 'Old',
    model: 'm',
    prompt_tokens: 500,
    completion_tokens: 500,
    duration_ms: 10,
  })

  now = end - 1_000
  store.sampleNow()
  store.recordUsage({
    ts: now,
    run_id: 'recent',
    seq: 1,
    workspace_id: 'w',
    agent_id: 'agent-recent',
    agent_name: 'Recent',
    model: 'm',
    prompt_tokens: 7,
    completion_tokens: 3,
    duration_ms: 10,
  })

  now = end
  store.prune()
  assert.ok(logs.some((line) => line.startsWith('analytics pruned:')), 'pruning logs one line when it removes data')
  const overview = store.overview('90d')
  assert.equal(overview.system.series.reduce((sum, point) => sum + point.samples, 0), 1)
  assert.equal(overview.system.latest!.ts, end - 1_000)
  assert.equal(overview.tokens.totals.requests, 1)
  assert.equal(overview.tokens.totals.prompt_tokens, 7)
  assert.equal(overview.tokens.totals.completion_tokens, 3)
  assert.deepEqual(overview.tokens.agents.map((agent) => agent.agent_id), ['agent-recent'])
})

test('size cap rotates oldest rows in batches and shrinks the SQLite file', (t) => {
  const dataDir = tempDir(t)
  const base = Date.UTC(2026, 0, 10, 12, 0, 0)
  const maxBytes = 64 * 1024
  let now = base
  const logs: string[] = []
  const store = openStore(t, dataDir, {
    maxBytes,
    retentionDays: 3650,
    now: () => now,
    sample: () => sample(),
    log: (line) => logs.push(line),
  })

  for (let i = 0; i < 3000; i += 1) {
    const ts = base + i
    store.recordUsage({
      ts,
      run_id: 'run-' + i,
      seq: 1,
      workspace_id: 'w',
      agent_id: 'agent-a',
      agent_name: 'Alpha',
      model: 'openai/gpt-4o-mini',
      prompt_tokens: 10,
      completion_tokens: 5,
      duration_ms: 20,
    })
  }
  for (let i = 0; i < 3000; i += 1) {
    now = base + i + 1
    store.sampleNow()
  }
  const lastTs = base + 3000
  const before = dbSize(dataDir)
  assert.ok(before > maxBytes, `expected the store to exceed ${maxBytes} bytes, got ${before}`)

  store.prune()
  const after = dbSize(dataDir)
  assert.ok(after <= maxBytes, `expected ${after} <= ${maxBytes} after rotation`)
  assert.ok(after < before, `expected rotation to shrink the store (${before} -> ${after})`)
  assert.ok(logs.length >= 1 && logs.some((line) => line.startsWith('analytics pruned:')))
  assert.equal(logs.length, 1, 'one prune run logs one line')

  // Oldest-first: the retained samples are a suffix of the inserted timestamps.
  const db = new DatabaseSync(join(dataDir, 'analytics.sqlite'), { readOnly: true })
  t.after(() => db.close())
  const row = db.prepare('SELECT COUNT(*) AS count, MIN(ts) AS min_ts, MAX(ts) AS max_ts FROM samples').get() as {
    count: number
    min_ts: number
    max_ts: number
  }
  assert.ok(row.count > 0 && row.count < 3000, `expected some but not all samples kept, got ${row.count}`)
  assert.equal(row.max_ts, lastTs, 'the newest sample is kept')
  assert.equal(row.min_ts, lastTs - row.count + 1, 'only the oldest rows were removed')
  const usage = db.prepare('SELECT COUNT(*) AS count, MIN(ts) AS min_ts, MAX(ts) AS max_ts FROM usage_events').get() as {
    count: number
    min_ts: number
    max_ts: number
  }
  assert.ok(usage.count > 0 && usage.count < 3000, `expected some but not all usage events kept, got ${usage.count}`)
  assert.equal(usage.max_ts, base + 2999, 'the newest usage event is kept')
  assert.equal(usage.min_ts, base + 2999 - usage.count + 1, 'usage events were also removed oldest-first')
})

test('openAnalytics validates maxBytes and interval options', (t) => {
  const dataDir = tempDir(t)
  const base: AnalyticsOptions = {
    dataDir,
    enabled: true,
    sampleIntervalMs: 30_000,
    retentionDays: 90,
    maxBytes: 100 * 1024 * 1024,
    version: '2.8.0',
    build: '',
  }
  assert.throws(() => openAnalytics({ ...base, maxBytes: 1024 }), /maxBytes/)
  assert.throws(() => openAnalytics({ ...base, sampleIntervalMs: 0 }), /sampleIntervalMs/)
  assert.throws(() => openAnalytics({ ...base, retentionDays: 0 }), /retentionDays/)
})
