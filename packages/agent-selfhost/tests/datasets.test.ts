import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createDatasetHost, type DatasetLimits } from '../src/datasets.ts'
import { tempDataDir } from './support/harness.ts'

const ENTITY = '0b0e7a52-6f0e-4a50-9f0c-0d3a3f3c1a11'
const START = Date.parse('2026-01-01T00:00:00Z')
const ARGS = { device_id: 'dsi-1', device_entity_id: ENTITY, start: '2026-01-01T00:00:00Z', end: '2026-01-02T00:00:00Z' }

/** The backend's export: `values` one second apart, `cursor` is the next index. */
function backend(values: string[], failAt: Set<number> = new Set()) {
  const calls: number[] = []
  return {
    calls,
    failAt,
    async fetchChunk(query: Record<string, string>): Promise<string> {
      const from = Number(query.cursor || 0)
      calls.push(from)
      if (failAt.has(from)) throw new Error('backend unavailable')
      const slice = values.slice(from, from + Number(query.limit))
      const next = from + slice.length
      const complete = next >= values.length
      return JSON.stringify({
        status_code: 200,
        body: {
          data: [{ samples: slice.map((v, i) => JSON.stringify([(START + (from + i) * 1000) * 1000, v])).join('\n') }],
          meta: { rows: slice.length, complete, next_cursor: complete ? null : String(next) },
        },
      })
    },
  }
}

function tools(root: string, source: { fetchChunk(query: Record<string, string>): Promise<string> }, limits: DatasetLimits = {}, agentId = 'a1') {
  const [load, query] = createDatasetHost(root, { chunkRows: 10, retryDelayMs: 1, ...limits })
    .tools({ workspaceId: 'ws1', agentId, fetchChunk: (q) => source.fetchChunk(q) })
  const call = async (tool: typeof load, params: unknown, signal?: AbortSignal) => {
    const answer = await tool.execute('c1', params as never, signal)
    return JSON.parse((answer.content[0] as { text: string }).text)
  }
  return {
    load: (params: unknown = ARGS) => call(load, params),
    query: (params: unknown, signal?: AbortSignal) => call(query, params, signal),
  }
}

test('a load follows the cursor and SQL sees negative, text and empty readings as they are', async (t) => {
  const source = backend(['-18.5', '2', '1e1', 'offline', '', ...Array.from({ length: 20 }, (_, i) => String(i))])
  const { load, query } = tools(tempDataDir(t), source)
  const loaded = await load()
  assert.equal(loaded.complete, true)
  assert.equal(loaded.rows, 25)
  assert.equal(loaded.numeric_rows, 23)
  assert.deepEqual(source.calls, [0, 10, 20])
  const answer = await query({
    dataset_ids: [loaded.dataset_id],
    sql: "SELECT min(num) AS low, max(num) AS high, count(num) AS n, sum(value = 'offline') AS text, percentile(num, 0) AS p0, stddev(num) > 0 AS spread FROM samples",
  })
  assert.deepEqual(answer, { truncated: false, rows: [{ low: -18.5, high: 19, n: 23, text: 1, p0: -18.5, spread: 1 }] })
  // A complete dataset answers from disk.
  await load()
  assert.equal(source.calls.length, 3)
})

test('a failed chunk keeps what was loaded, and the same call continues without duplicates', async (t) => {
  const source = backend(Array.from({ length: 30 }, (_, i) => String(i)), new Set([20]))
  const { load, query } = tools(tempDataDir(t), source)
  const partial = await load()
  assert.equal(partial.complete, false)
  assert.equal(partial.rows, 20)
  assert.match(partial.next, /backend unavailable/)
  const warned = await query({ dataset_ids: [partial.dataset_id], sql: 'SELECT count(*) AS n FROM samples' })
  assert.deepEqual(warned.incomplete, [partial.dataset_id])

  source.failAt.clear()
  source.calls.length = 0
  const done = await load()
  assert.equal(done.dataset_id, partial.dataset_id)
  assert.equal(done.complete, true)
  assert.deepEqual(source.calls, [20])
  const count = await query({ dataset_ids: [done.dataset_id], sql: 'SELECT count(*) AS n, count(DISTINCT ts) AS d FROM samples' })
  assert.deepEqual(count.rows, [{ n: 30, d: 30 }])
})

test('a load stops at its time budget and says how to continue', async (t) => {
  const source = backend(Array.from({ length: 30 }, () => '1'))
  const slow = { fetchChunk: async (q: Record<string, string>) => { await new Promise((r) => setTimeout(r, 30)); return source.fetchChunk(q) } }
  const partial = await tools(tempDataDir(t), slow, { loadBudgetMs: 10 }).load()
  assert.equal(partial.complete, false)
  assert.equal(partial.rows, 10)
  assert.match(partial.next, /same arguments/)
})

test('a hidden entity, a short chunk and a failed first read are errors, never an empty dataset', async (t) => {
  const root = tempDataDir(t)
  const hidden = { fetchChunk: async () => JSON.stringify({ body: { data: [], meta: { rows: 0, complete: true } } }) }
  await assert.rejects(tools(root, hidden).load(), /may not read that entity/)
  const other = { fetchChunk: async () => JSON.stringify({ body: { data: [{ device_entity_id: 'another', samples: '[1,"1"]' }], meta: { rows: 1, complete: true } } }) }
  await assert.rejects(tools(root, other).load(), /unexpected format/)
  const short = { fetchChunk: async () => JSON.stringify({ body: { data: [{ samples: '[1,"1"]' }], meta: { rows: 2, complete: true } } }) }
  await assert.rejects(tools(root, short).load(), /incomplete/)
  await assert.rejects(tools(root, backend(['1'], new Set([0]))).load(), /backend unavailable/)
})

test('a window needs offsets, at most 31 days, and an end that has passed', async (t) => {
  const { load } = tools(tempDataDir(t), backend(['1']))
  await assert.rejects(load({ ...ARGS, start: '2026-01-01' }), /offset/)
  await assert.rejects(load({ ...ARGS, end: '2026-02-02T00:00:00Z' }), /31 days/)
  await assert.rejects(load({ ...ARGS, end: ARGS.start }), /after start/)
  const now = Date.now()
  await assert.rejects(load({ ...ARGS, start: new Date(now - 1000).toISOString(), end: new Date(now + 3_600_000).toISOString() }), /future/)
})

test('SQL can only read the datasets of its own agent', async (t) => {
  const root = tempDataDir(t)
  const mine = tools(root, backend(['1', '2']))
  const { dataset_id: id } = await mine.load()
  const ask = (sql: string) => mine.query({ dataset_ids: [id], sql })
  const evil = join(root, 'evil.sqlite')
  for (const sql of [`ATTACH '${evil}' AS x`, 'PRAGMA database_list', 'DELETE FROM samples', `VACUUM INTO '${evil}'`]) {
    await assert.rejects(ask(sql), /Only one SELECT/)
  }
  await assert.rejects(ask('WITH q AS (SELECT 1) DELETE FROM samples'), /readonly/)
  // Only the first statement is compiled.
  assert.deepEqual((await ask(`SELECT 1 AS a; ATTACH '${evil}' AS x`)).rows, [{ a: 1 }])
  assert.equal(existsSync(evil), false)
  await assert.rejects(mine.query({ dataset_ids: ['../../chat'], sql: 'SELECT 1' }), /does not exist/)
  await assert.rejects(tools(root, backend([]), {}, 'a2').query({ dataset_ids: [id], sql: 'SELECT 1' }), /does not exist/)
})

test('a runaway query is killed, on its timeout and on a stop', async (t) => {
  const { load, query } = tools(tempDataDir(t), backend(['1']), { queryTimeoutMs: 400 })
  const { dataset_id: id } = await load()
  const forever = { dataset_ids: [id], sql: 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT max(i) FROM n' }
  await assert.rejects(query(forever), /longer than/)
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 50)
  await assert.rejects(query(forever, stop.signal), /stopped/)
})

test('results are bounded and several datasets join as d1, d2', async (t) => {
  const { load, query } = tools(tempDataDir(t), backend(Array.from({ length: 30 }, (_, i) => String(i))))
  const first = await load()
  const second = await load({ ...ARGS, end: '2026-01-01T12:00:00Z' })
  const cut = await query({ dataset_ids: [first.dataset_id], sql: 'SELECT num FROM samples', max_rows: 5 })
  assert.equal(cut.rows.length, 5)
  assert.equal(cut.truncated, true)
  const joined = await query({ dataset_ids: [first.dataset_id, second.dataset_id], sql: 'SELECT count(*) AS n FROM d1.samples a JOIN d2.samples b USING (ts)' })
  assert.deepEqual(joined.rows, [{ n: 30 }])
})

test('the store drops the oldest dataset when it outgrows its limit', async (t) => {
  const root = tempDataDir(t)
  const { load } = tools(root, backend(['1']), { maxStoreBytes: 1 })
  await load()
  await load({ ...ARGS, end: '2026-01-01T12:00:00Z' })
  const kept = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.sqlite') && name.includes('ds_'))
  assert.equal(kept.length, 1)
})
