/**
 * Datasets on disk: `load_dataset` copies one entity's raw readings for one
 * window into a SQLite file of its own, `query_dataset` runs read-only SQL on it.
 *
 * Loading is resumable. A dataset's id is the hash of what it holds, and every
 * chunk commits its rows together with the cursor that follows them, so calling
 * `load_dataset` again with the same arguments — in this turn, a later one, or
 * after a crash — continues where the file ends and never stores a row twice.
 *
 * The SQL is written by a model, so it runs in a child process: SQLite is
 * synchronous and a runaway query can only be stopped by killing its process.
 * The child opens the files read-only (ATTACH inherits that, so SQL can create
 * or change nothing), compiles one statement, and gets an empty environment.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import {
  LOAD_DATASET_TOOL,
  QUERY_DATASET_TOOL,
  type DatasetHost,
  type DatasetSource,
} from '../../worker-cf/src/runtime/datasets.ts'

const DAY_MS = 24 * 60 * 60_000
export const MAX_WINDOW_MS = 31 * DAY_MS
const CHUNK_ROWS = 10_000
/** One call's share of the turn (4 minutes): what is left loads in the next call. */
const LOAD_BUDGET_MS = 90_000
const CHUNK_ATTEMPTS = 3
const MAX_DATASET_ROWS = 5_000_000
/** Datasets are a cache of the backend's data, so an old one is simply reloaded. */
const DATASET_TTL_MS = 7 * DAY_MS
const MAX_STORE_BYTES = 2 * 1024 ** 3
const QUERY_TIMEOUT_MS = 20_000
const MAX_QUERY_DATASETS = 5
const MAX_SQL_CHARS = 8_000
const DEFAULT_RESULT_ROWS = 100
const MAX_RESULT_ROWS = 1_000
const MAX_RESULT_CHARS = 64 * 1024

export interface DatasetLimits {
  chunkRows?: number
  loadBudgetMs?: number
  queryTimeoutMs?: number
  retryDelayMs?: number
  maxStoreBytes?: number
}

interface Chunk {
  rows: Array<[number, string]>
  complete: boolean
  nextCursor: string
}

function result(value: unknown): AgentToolResult<unknown> {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} }
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`)
  return value.trim()
}

/** An instant with an explicit offset: a bare date would mean the host's midnight or UTC's, not the owner's. */
function instant(value: unknown, name: string): number {
  const text = requiredText(value, name)
  const ms = /(?:Z|[+-]\d{2}:\d{2})$/i.test(text) ? Date.parse(text) : Number.NaN
  if (!Number.isFinite(ms)) throw new Error(`${name} must be an RFC3339 time with an offset, e.g. 2026-01-01T00:00:00+07:00`)
  return ms
}

/** One chunk as the backend's MCP tool answers it. Anything else throws: a shape not understood is not "no data". */
function parseChunk(text: string, entityId: string): Chunk {
  const parsed = JSON.parse(text) as { body?: { data?: unknown, meta?: Record<string, unknown> } }
  const body = parsed.body
  if (!body || !Array.isArray(body.data) || typeof body.meta?.complete !== 'boolean') {
    throw new Error('The readings came back in an unexpected format')
  }
  // One entity is asked for, so one series answers. The backend's MCP layer strips
  // internal ids, so the id is checked only when present; a denied entity is an
  // empty list.
  const [series, ...others] = body.data as Array<{ device_entity_id?: unknown, samples?: unknown } | null>
  if (!series) throw new Error('This agent may not read that entity')
  const id = series.device_entity_id
  if (others.length || typeof series.samples !== 'string' || (id !== undefined && String(id).toLowerCase() !== entityId.toLowerCase())) {
    throw new Error('The readings came back in an unexpected format')
  }
  const rows = series.samples ? series.samples.split('\n').map((line) => JSON.parse(line) as [number, string]) : []
  if (rows.length !== body.meta.rows) throw new Error('A chunk of readings arrived incomplete')
  const complete = body.meta.complete
  const nextCursor = typeof body.meta.next_cursor === 'string' ? body.meta.next_cursor : ''
  if (!complete && (!nextCursor || !rows.length)) throw new Error('The readings stopped without a way to continue')
  return { rows, complete, nextCursor }
}

const NUMERIC = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d{1,2})?$/i

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS samples (ts INTEGER NOT NULL, num REAL, value TEXT);
  CREATE INDEX IF NOT EXISTS samples_ts ON samples (ts);
  CREATE TABLE IF NOT EXISTS load_state (
    id INTEGER PRIMARY KEY CHECK (id = 1), cursor TEXT NOT NULL, complete INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO load_state VALUES (1, '', 0);
`

/** How many reads hold each dataset file: the store sweep must not delete those. */
const datasetInUse = new Map<string, number>()

/** Holds dataset files until the returned function is called; overlapping reads each count. */
export function holdDatasets(paths: Iterable<string>): () => void {
  const held = [...new Set(paths)]
  for (const path of held) datasetInUse.set(path, (datasetInUse.get(path) ?? 0) + 1)
  return () => {
    for (const path of held.splice(0)) {
      const left = (datasetInUse.get(path) ?? 1) - 1
      if (left > 0) datasetInUse.set(path, left)
      else datasetInUse.delete(path)
    }
  }
}

/** Drops one dataset with its journal files. */
function removeDataset(path: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(path + suffix, { force: true })
}

/** Expired datasets go first, then the oldest ones until the store fits. */
function sweep(root: string, keep: ReadonlySet<string>, maxBytes: number): void {
  const files: Array<{ path: string, at: number, size: number }> = []
  for (const entry of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!entry.endsWith('.sqlite')) continue
    const path = join(root, entry)
    const stat = statSync(path, { throwIfNoEntry: false })
    if (stat && !keep.has(path) && !datasetInUse.has(path)) files.push({ path, at: stat.mtimeMs, size: stat.size })
  }
  files.sort((a, b) => a.at - b.at)
  let total = files.reduce((sum, file) => sum + file.size, 0)
  for (const file of files) {
    if (Date.now() - file.at <= DATASET_TTL_MS && total <= maxBytes) break
    removeDataset(file.path)
    total -= file.size
  }
}

/**
 * The query process, as source rather than a file: the Docker image is one
 * bundle, and `node -e` needs no second asset beside it.
 */
const QUERY_PROCESS = `
const { DatabaseSync } = require('node:sqlite')
let input = ''
process.stdin.setEncoding('utf8').on('data', (part) => { input += part }).on('end', () => {
  let answer
  try {
    const { paths, sql, maxRows, maxChars } = JSON.parse(input)
    const db = new DatabaseSync(paths[0], { readOnly: true })
    db.exec('PRAGMA temp_store = MEMORY')
    paths.forEach((path, index) => db.prepare('ATTACH ? AS d' + (index + 1)).run(path))
    if (typeof db.aggregate === 'function') {
      const numbers = { start: () => [], step: (all, value) => { if (typeof value === 'number') all.push(value); return all } }
      db.aggregate('stddev', { ...numbers, result: (all) => {
        if (all.length < 2) return null
        let mean = 0, sum = 0, n = 0
        for (const value of all) { n += 1; const delta = value - mean; mean += delta / n; sum += delta * (value - mean) }
        return Math.sqrt(sum / (n - 1))
      } })
      db.aggregate('percentile', {
        start: () => ({ all: [], p: 50 }),
        step: (state, value, p) => { if (typeof value === 'number') state.all.push(value); state.p = p; return state },
        result: ({ all, p }) => {
          if (!all.length || !(p >= 0 && p <= 100)) return null
          const sorted = Float64Array.from(all).sort()
          const at = (sorted.length - 1) * p / 100, low = Math.floor(at)
          return sorted[low] + (sorted[Math.ceil(at)] - sorted[low]) * (at - low)
        },
      })
    }
    const rows = []
    let chars = 0, truncated = false
    for (const row of db.prepare(sql).iterate()) {
      const size = JSON.stringify(row).length + 1
      if (rows.length >= maxRows || chars + size > maxChars) { truncated = true; break }
      rows.push(row)
      chars += size
    }
    answer = { rows, truncated }
  } catch (error) {
    answer = { error: String(error && error.message || error) }
  }
  process.stdout.write(JSON.stringify(answer), () => process.exit(0))
})
`

function runQuery(
  input: { paths: string[], sql: string, maxRows: number, maxChars: number },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ rows: unknown[], truncated: boolean }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('The query was stopped'))
      return
    }
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', QUERY_PROCESS], {
      env: {},
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let output = ''
    let stopped = ''
    const stop = (reason: string) => {
      stopped ||= reason
      child.kill('SIGKILL')
    }
    const abort = () => stop('The query was stopped')
    const timer = setTimeout(
      () => stop(`The query ran longer than ${timeoutMs / 1000} s; narrow the time range or aggregate more`),
      timeoutMs,
    )
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.setEncoding('utf8').on('data', (part: string) => { output += part })
    child.stdin.on('error', () => undefined)
    child.on('error', (error) => { stopped ||= error.message })
    child.on('close', () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (stopped) {
        reject(new Error(stopped))
        return
      }
      try {
        const answer = JSON.parse(output) as { rows: unknown[], truncated: boolean, error?: string }
        if (answer.error) reject(new Error(`SQL error: ${answer.error}`))
        else resolve(answer)
      } catch {
        reject(new Error('The query process ended without an answer; it may have run out of memory'))
      }
    })
    child.stdin.end(JSON.stringify(input))
  })
}

/** One agent's dataset directory, as both dataset tools and `run_python` resolve it. */
export function datasetDirectory(root: string, source: { workspaceId: string, agentId: string }): string {
  const scope = createHash("sha256").update(`${source.workspaceId}\n${source.agentId}`).digest("hex").slice(0, 24)
  return join(root, scope)
}

/**
 * Resolves one dataset id for this agent: a foreign or malformed id is refused
 * with the same sentence `query_dataset` uses. The caller's `keep` set holds
 * the path so the store's sweep leaves a dataset in use alone.
 */
export function resolveDatasetFile(
  root: string,
  source: { workspaceId: string, agentId: string },
  id: string,
  keep?: Set<string>,
): { id: string, path: string, incomplete: boolean } {
  const text = id.trim()
  const path = join(datasetDirectory(root, source), `${text}.sqlite`)
  if (!/^ds_[0-9a-f]{24}$/.test(text) || !existsSync(path)) {
    throw new Error(`Dataset ${text.slice(0, 40)} does not exist; create it with load_dataset`)
  }
  keep?.add(path)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const state = db.prepare("SELECT complete FROM load_state").get() as { complete: number } | undefined
    return { id: text, path, incomplete: state?.complete !== 1 }
  } finally {
    db.close()
  }
}

export function createDatasetHost(root: string, limits: DatasetLimits = {}): DatasetHost {
  const chunkRows = limits.chunkRows ?? CHUNK_ROWS
  const loadBudgetMs = limits.loadBudgetMs ?? LOAD_BUDGET_MS
  const retryDelayMs = limits.retryDelayMs ?? 500
  /** Files in use: being loaded, or read by a run_python call; the sweep leaves them. */
  const loading = new Set<string>()

  return {
    tools(source: DatasetSource): AgentTool[] {
      const directory = datasetDirectory(root, source)

      const load: AgentTool = {
        name: LOAD_DATASET_TOOL,
        label: LOAD_DATASET_TOOL,
        executionMode: 'sequential',
        description:
          'Copy the raw readings of one entity for up to 31 days into a private dataset, then analyse them with query_dataset. ' +
          'The copying happens outside the conversation; you get a dataset_id, the row count and the covered time. ' +
          'If complete is false, call again with exactly the same arguments to continue. Never report an incomplete dataset as the full period. ' +
          'For many months, first look at summaries, then load only the periods that need raw detail.',
        parameters: {
          type: 'object',
          properties: {
            device_id: { type: 'string', description: 'The device_secret_id.' },
            device_entity_id: { type: 'string', description: 'The entity UUID.' },
            start: { type: 'string', description: 'Start, RFC3339 with an offset (inclusive).' },
            end: { type: 'string', description: 'End, RFC3339 with an offset (exclusive, not in the future, at most 31 days after start).' },
          },
          required: ['device_id', 'device_entity_id', 'start', 'end'],
          additionalProperties: false,
        },
        async execute(_id, params, signal, onUpdate) {
          const input = (params ?? {}) as Record<string, unknown>
          const deviceId = requiredText(input.device_id, 'device_id')
          const entityId = requiredText(input.device_entity_id, 'device_entity_id')
          const start = instant(input.start, 'start')
          const end = instant(input.end, 'end')
          if (end <= start) throw new Error('end must be after start')
          if (end - start > MAX_WINDOW_MS) throw new Error('A dataset covers at most 31 days; load one month at a time')
          // A window still filling up would be stored as complete and stay stale.
          if (end > Date.now()) throw new Error(`end is in the future; it is now ${new Date().toISOString()}`)

          const id = `ds_${createHash('sha256').update(JSON.stringify([deviceId, entityId.toLowerCase(), start, end])).digest('hex').slice(0, 24)}`
          const path = join(directory, `${id}.sqlite`)
          if (loading.has(path)) throw new Error('This dataset is already being loaded; try again shortly')
          loading.add(path)
          let db: DatabaseSync | undefined
          try {
            mkdirSync(directory, { recursive: true, mode: 0o700 })
            sweep(root, loading, limits.maxStoreBytes ?? MAX_STORE_BYTES)
            db = new DatabaseSync(path)
            db.exec(SCHEMA)
            const insert = db.prepare('INSERT INTO samples (ts, num, value) VALUES (?, ?, ?)')
            const advance = db.prepare('UPDATE load_state SET cursor = ?, complete = ? WHERE id = 1')
            const state = db.prepare('SELECT cursor, complete FROM load_state').get() as { cursor: string, complete: number }
            let { cursor } = state
            let complete = state.complete === 1
            let rows = Number((db.prepare('SELECT count(*) AS n FROM samples').get() as { n: number }).n)
            let failure = ''
            const deadline = Date.now() + loadBudgetMs

            while (!complete && !signal?.aborted && Date.now() < deadline) {
              if (rows >= MAX_DATASET_ROWS) {
                failure = `This window holds more than ${MAX_DATASET_ROWS} readings; load a shorter one`
                break
              }
              let chunk: Chunk | undefined
              for (let attempt = 1; !chunk; attempt += 1) {
                try {
                  chunk = parseChunk(await source.fetchChunk({
                    device_id: deviceId,
                    device_entity_id: entityId,
                    start: new Date(start).toISOString(),
                    end: new Date(end).toISOString(),
                    limit: String(chunkRows),
                    ...(cursor ? { cursor } : {}),
                  }), entityId)
                } catch (error) {
                  if (attempt >= CHUNK_ATTEMPTS || signal?.aborted) {
                    failure = error instanceof Error ? error.message : String(error)
                    break
                  }
                  await new Promise((done) => setTimeout(done, retryDelayMs * attempt))
                }
              }
              if (!chunk) break
              // Rows and the cursor after them are one transaction: that is what makes a resume exact.
              db.exec('BEGIN')
              try {
                for (const [micros, value] of chunk.rows) {
                  const number = NUMERIC.test(value) ? Number(value) : null
                  insert.run(Math.floor(micros / 1000), number, number === null ? value : null)
                }
                advance.run(chunk.nextCursor, chunk.complete ? 1 : 0)
                db.exec('COMMIT')
              } catch (error) {
                db.exec('ROLLBACK')
                throw error
              }
              cursor = chunk.nextCursor
              complete = chunk.complete
              rows += chunk.rows.length
              onUpdate?.({ content: [{ type: 'text', text: `${rows} readings loaded` }], details: {} })
            }

            // Nothing was stored and nothing can be continued: that is a failed call, not an empty dataset.
            if (failure && !rows) throw new Error(failure)
            const span = db.prepare('SELECT min(ts) AS first, max(ts) AS last, count(num) AS numeric FROM samples')
              .get() as { first: number | null, last: number | null, numeric: number }
            const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())
            return result({
              dataset_id: id,
              complete,
              rows,
              numeric_rows: span.numeric,
              first_reading: iso(span.first),
              last_reading: iso(span.last),
              ...(complete ? {} : {
                loaded_through: iso(span.last),
                next: failure || 'Call load_dataset again with exactly the same arguments to continue.',
              }),
            })
          } finally {
            db?.close()
            loading.delete(path)
          }
        },
      }

      const query: AgentTool = {
        name: QUERY_DATASET_TOOL,
        label: QUERY_DATASET_TOOL,
        description:
          'Run one read-only SQLite SELECT (or WITH ... SELECT) on datasets made by load_dataset. ' +
          'Each dataset is a table samples(ts, num, value): ts is unix milliseconds UTC, num is the numeric reading, value is the text of a non-numeric reading. ' +
          'With one dataset query `samples`; with several, `d1.samples`, `d2.samples`, ... in the order given. ' +
          "Use strftime('%Y-%m-%d %H:00', ts / 1000, 'unixepoch', '+7 hours') to group by local hour; window functions, percentile(num, 95) and stddev(num) work. " +
          'Readings are recorded values, not evenly spaced, so avg(num) is not weighted by time. ' +
          `Aggregate in SQL and return few rows (default ${DEFAULT_RESULT_ROWS}, at most ${MAX_RESULT_ROWS}); truncated says rows were left out.`,
        parameters: {
          type: 'object',
          properties: {
            dataset_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_QUERY_DATASETS, description: 'Dataset ids from load_dataset.' },
            sql: { type: 'string', description: 'One SELECT or WITH statement.' },
            max_rows: { type: 'integer', minimum: 1, maximum: MAX_RESULT_ROWS },
          },
          required: ['dataset_ids', 'sql'],
          additionalProperties: false,
        },
        async execute(_id, params, signal) {
          const input = (params ?? {}) as { dataset_ids?: unknown, sql?: unknown, max_rows?: unknown }
          const ids = Array.isArray(input.dataset_ids) ? input.dataset_ids.map(String) : []
          if (!ids.length || ids.length > MAX_QUERY_DATASETS) throw new Error(`dataset_ids must hold 1 to ${MAX_QUERY_DATASETS} ids`)
          const sql = requiredText(input.sql, 'sql')
          if (sql.length > MAX_SQL_CHARS) throw new Error(`sql is longer than ${MAX_SQL_CHARS} characters`)
          // ATTACH and PRAGMA are statements of their own, so this keeps SQL inside the files it was given.
          if (!/^(select|with)\b/i.test(sql)) throw new Error('Only one SELECT or WITH statement is allowed')
          const incomplete: string[] = []
          const paths = ids.map((id) => {
            const resolved = resolveDatasetFile(root, source, id)
            if (resolved.incomplete) incomplete.push(resolved.id)
            return resolved.path
          })
          const release = holdDatasets(paths)
          const requested = Number(input.max_rows)
          const maxRows = Number.isInteger(requested) && requested > 0 ? Math.min(requested, MAX_RESULT_ROWS) : DEFAULT_RESULT_ROWS
          let answer: { rows: unknown[], truncated: boolean }
          try {
            answer = await runQuery({ paths, sql, maxRows, maxChars: MAX_RESULT_CHARS }, limits.queryTimeoutMs ?? QUERY_TIMEOUT_MS, signal)
          } finally {
            release()
          }
          return result({
            ...(incomplete.length ? { warning: 'These datasets are not fully loaded, so this answer covers only part of their period', incomplete } : {}),
            truncated: answer.truncated,
            rows: answer.rows,
          })
        },
      }

      return [load, query]
    },
  }
}
