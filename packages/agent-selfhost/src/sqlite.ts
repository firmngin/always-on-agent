/**
 * The D1 surface this Worker actually uses, over `node:sqlite`.
 *
 * The Worker talks to D1 through `src/runtime/chat-storage.ts`,
 * `src/runtime/compaction.ts` and `src/runtime/recall.ts`, and only through
 * these members:
 *
 *   db.prepare(sql)                      every statement (chat-storage.ts:46+)
 *   .bind(...values)                     chainable, immutable (chat-storage.ts:51)
 *   .all<T>() -> { results }             reads (chat-storage.ts:76, recall.ts:171)
 *   .first()                             no Worker caller today; part of the surface
 *   .run() -> { meta: { changes } }      one write (compaction.ts:646)
 *   db.batch(statements) -> results[]    atomic group, one entry per statement
 *                                        (chat-storage.ts:46 / :105 / :181,
 *                                         compaction.ts:613)
 *   result[i].meta.changes               nonce replay + compaction guards
 *                                        (chat-storage.ts:58, compaction.ts:620)
 *
 * Two deliberate differences from node:sqlite's own API:
 *
 *  - **Numbered placeholders are rewritten.** The Worker's SQL uses SQLite's
 *    `?1..?N` form (`SUMMARY_SCOPE`, `SUMMARY_TOUCH_SQL`, whose first placeholder
 *    is `?4`, and the recall queries). node:sqlite binds *anonymous* parameters
 *    only: it counts `?NNN` as a named parameter and fails with "column index
 *    out of range". The rewrite keeps the Worker's SQL verbatim and passes the
 *    bound values in the statement's textual placeholder order instead.
 *  - **Booleans become 0/1.** node:sqlite refuses a JS boolean binding
 *    ("Provided value cannot be bound to SQLite parameter"); D1 stores it.
 *
 * Everything is sync underneath but async-shaped, because the Worker awaits
 * every call (`await db.batch([...])`, `await statement.all()`).
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'

/** The only values a statement may bind (D1's set, minus Dates/arrays). */
export type BoundValue = string | number | bigint | boolean | null | Uint8Array

/** What node:sqlite accepts once the allowlist has mapped a BoundValue. */
type SqlParameter = null | number | bigint | string | Uint8Array

export interface D1Meta {
  changes: number
  last_row_id: number
  changed_db: true
  duration: number
}

export interface D1Result<Row = Record<string, unknown>> {
  results: Row[]
  success: true
  meta: D1Meta
}

export interface D1StatementLike {
  bind(...values: BoundValue[]): D1StatementLike
  all<Row = Record<string, unknown>>(): Promise<D1Result<Row>>
  first<Row = Record<string, unknown>>(column?: string): Promise<Row | null>
  run(): Promise<D1Result<never>>
}

export interface D1DatabaseLike {
  prepare(sql: string): D1StatementLike
  batch(statements: D1StatementLike[]): Promise<D1Result[]>
  close(): void
}

export const DEFAULT_BUSY_TIMEOUT_MS = 5000

/**
 * `node:sqlite` is synchronous, so a `BEGIN IMMEDIATE` that waits for the writer
 * blocks the event loop - nothing in this process can run the COMMIT that would
 * release it. Two handles to one file therefore stall instead of queueing, and
 * `busy_timeout` only ever helps when another PROCESS (a `sqlite3 .backup`, a CLI)
 * holds the lock. The runtime opens one connection and shares it; that is the rule,
 * and docs/self-host.md states it.
 */

/**
 * SQLite answers SQLITE_BUSY (5) when another connection holds the write lock past
 * `busy_timeout`, and SQLITE_LOCKED (6) for a conflict inside one connection.
 * Recognising it is what turns "some write failed" into a number an operator can
 * act on: the escalation trigger for splitting the database lives in docs/self-host.md.
 */
export function isBusyError(error: unknown): boolean {
  const candidate = error as { errcode?: number, message?: string } | null
  if (candidate?.errcode === 5 || candidate?.errcode === 6) return true
  return /SQLITE_BUSY|SQLITE_LOCKED|database (?:table )?is locked/i.test(candidate?.message ?? '')
}

/** The one sentence an operator needs when the single writer is the bottleneck. */
export function busyExplanation(waitedMs?: number): string {
  const waited = waitedMs === undefined ? '' : ` after ${waitedMs}ms`
  return `sqlite: database is locked${waited} (one writer per file; raise SQLITE_BUSY_TIMEOUT_MS or see the escalation trigger in docs/self-host.md)`
}

/** The connection whose write transaction the current async call is inside. */
const WRITE_TXN = new AsyncLocalStorage<D1DatabaseLike>()
/** One chain per connection: the next writer starts when the previous settles. */
const writeChains = new WeakMap<D1DatabaseLike, Promise<void>>()

/**
 * Runs `run` as the connection's only writer, inside one `BEGIN IMMEDIATE` /
 * `COMMIT` (rolling back on error).
 *
 * One connection means one transaction at a time. An object's own mutex
 * serializes that object's writes, but two agents share this connection, so a
 * second `BEGIN` while the first is open is SQLite's `cannot start a
 * transaction within a transaction` — a failed write on an agent that did
 * nothing wrong, and one that only shows up when two agents work at once.
 * Fairness stays per object (each object's mutex decides who goes next for that
 * object); this only keeps the connection's transaction state consistent.
 *
 * A call already inside this connection's transaction joins it: queueing there
 * would deadlock, because the outer transaction cannot commit until it returns.
 */
export function withWriteTransaction<T>(db: D1DatabaseLike, run: () => Promise<T>): Promise<T> {
  if (WRITE_TXN.getStore() === db) return run()
  const tail = writeChains.get(db) ?? Promise.resolve()
  // The stored tail never rejects: a failed writer must not strand the queue
  // behind it.
  const started = tail.then(() => WRITE_TXN.run(db, async () => {
    await db.prepare('BEGIN IMMEDIATE').run().catch((error) => {
      // Every object shares one file, so a contended lock surfaces here first.
      throw isBusyError(error) ? new Error(busyExplanation(), { cause: error }) : error
    })
    try {
      const result = await run()
      await db.prepare('COMMIT').run()
      return result
    } catch (error) {
      try {
        await db.prepare('ROLLBACK').run()
      } catch {
        // SQLite already rolled back; the caller's error is the one to report.
      }
      throw error
    }
  }))
  writeChains.set(db, started.then(() => {}, () => {}))
  return started
}

/** True when the current async call is inside `db`'s write transaction. */
export function insideWriteTransaction(db: D1DatabaseLike): boolean {
  return WRITE_TXN.getStore() === db
}

/**
 * Maps one bound value through the allowlist. Anything else is a programming
 * error in the caller and must never reach SQLite as a guess.
 */
export function toBoundValue(value: unknown): SqlParameter {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'bigint':
      return value
    case 'number':
      // NaN/Infinity have no SQLite representation and would bind as garbage.
      if (!Number.isFinite(value)) throw new Error(`sqlite: cannot bind non-finite number ${value}`)
      return value
    case 'boolean':
      // node:sqlite rejects booleans; D1 stores them as 0/1.
      return value ? 1 : 0
    case 'object':
      if (value instanceof Uint8Array) return value
      break
  }
  throw new Error(`sqlite: unsupported bound value of type ${Object.prototype.toString.call(value)}`)
}

/** A rewrite result: the anonymous SQL plus each placeholder's original index. */
export interface RewrittenSql {
  sql: string
  /** `order[k]` is the original 1-based parameter index of the k-th `?` in `sql`. */
  order: number[]
}

/**
 * Rewrites SQLite's numbered placeholders (`?1`, `?2`, …) into the anonymous
 * `?` form node:sqlite binds positionally, and records which original index
 * each rewritten placeholder came from. Values are reordered with that map, so
 * `SUMMARY_TOUCH_SQL` (which names `?4` before `?1`) binds correctly.
 *
 * Quoted literals/identifiers and comments are skipped, so a `?` inside them is
 * business as usual. A bare `?` keeps SQLite's own numbering rule: the next
 * index after the largest assigned so far.
 */
export function rewritePlaceholders(sql: string): RewrittenSql {
  const out: string[] = []
  const order: number[] = []
  let next = 1
  let index = 0
  while (index < sql.length) {
    const char = sql[index]
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      out.push(char)
      index += 1
      while (index < sql.length) {
        out.push(sql[index])
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            out.push(sql[index + 1])
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '-' && sql[index + 1] === '-') {
      const end = sql.indexOf('\n', index)
      const stop = end === -1 ? sql.length : end
      out.push(sql.slice(index, stop))
      index = stop
      continue
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      const stop = end === -1 ? sql.length : end + 2
      out.push(sql.slice(index, stop))
      index = stop
      continue
    }
    if (char === '?') {
      let cursor = index + 1
      let digits = ''
      while (cursor < sql.length && sql[cursor] >= '0' && sql[cursor] <= '9') {
        digits += sql[cursor]
        cursor += 1
      }
      const parameter = digits ? Number(digits) : next
      next = parameter + 1
      order.push(parameter)
      out.push('?')
      index = cursor
      continue
    }
    out.push(char)
    index += 1
  }
  return { sql: out.join(''), order }
}

/** `SELECT`/`WITH`/`PRAGMA`/`EXPLAIN` return rows; everything else reports changes. */
function readsRows(sql: string): boolean {
  const head = sql.trimStart().slice(0, 8).toUpperCase()
  return head.startsWith('SELECT') || head.startsWith('WITH') || head.startsWith('PRAGMA') || head.startsWith('EXPLAIN')
}

class Statement implements D1StatementLike {
  readonly #rewritten: RewrittenSql
  readonly #values: readonly BoundValue[]
  readonly #query: () => StatementSync

  constructor(rewritten: RewrittenSql, values: readonly BoundValue[], query: () => StatementSync) {
    this.#rewritten = rewritten
    this.#values = values
    this.#query = query
  }

  /** Immutable: every call returns a new statement carrying the full value list. */
  bind(...values: BoundValue[]): D1StatementLike {
    return new Statement(this.#rewritten, values, this.#query)
  }

  async all<Row = Record<string, unknown>>(): Promise<D1Result<Row>> {
    const started = Date.now()
    const rows = this.#query().all(...this.#params()) as Row[]
    return { results: rows.map((row) => ({ ...row })), success: true, meta: { ...this.#meta(0, 0), duration: Date.now() - started } }
  }

  async first<Row = Record<string, unknown>>(column?: string): Promise<Row | null> {
    const rows = (await this.all<Record<string, unknown>>()).results
    const row = rows[0]
    if (!row) return null
    if (column === undefined) return row as Row
    const value = row[column]
    return value === undefined ? null : (value as Row)
  }

  async run(): Promise<D1Result<never>> {
    const started = Date.now()
    const outcome = this.#query().run(...this.#params())
    return { results: [], success: true, meta: { ...this.#meta(Number(outcome.changes), Number(outcome.lastInsertRowid)), duration: Date.now() - started } }
  }

  /** One batch entry: rows for a read, `meta.changes` for a write, exactly as D1 answers. */
  async batchEntry(): Promise<D1Result> {
    return readsRows(this.#rewritten.sql) ? this.all() : this.run()
  }

  #meta(changes: number, lastRowId: number): D1Meta {
    return { changes, last_row_id: lastRowId, changed_db: true, duration: 0 }
  }

  /**
   * Reorders the bound values into the rewritten statement's placeholder order
   * and runs every one through the allowlist. A value count that does not match
   * the statement is refused instead of silently binding NULL (SQLite's default
   * for a missing parameter), which is how D1 behaves too.
   */
  #params(): SqlParameter[] {
    const { order } = this.#rewritten
    const needed = order.length ? Math.max(...order) : 0
    if (this.#values.length !== needed) {
      throw new Error(`sqlite: statement takes ${needed} value(s), got ${this.#values.length}: ${this.#rewritten.sql.trim().slice(0, 80)}`)
    }
    const params: SqlParameter[] = []
    for (const parameter of order) params.push(toBoundValue(this.#values[parameter - 1]))
    return params
  }
}

class Database implements D1DatabaseLike {
  readonly #db: DatabaseSync
  readonly #cache = new Map<string, StatementSync>()
  readonly #busyTimeoutMs: number

  constructor(file: string, busyTimeoutMs: number) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
    this.#busyTimeoutMs = busyTimeoutMs
    this.#db = new DatabaseSync(file)
    // WAL keeps readers from blocking the single writer; busy_timeout is what a
    // second connection (a CLI, a backup) waits instead of failing with SQLITE_BUSY.
    this.#db.exec('PRAGMA journal_mode=WAL')
    this.#db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`)
    this.#db.exec('PRAGMA foreign_keys=ON')
  }

  prepare(sql: string): D1StatementLike {
    if (typeof sql !== 'string' || !sql.trim()) throw new Error('sqlite: prepare needs a SQL string')
    const rewritten = rewritePlaceholders(sql)
    return new Statement(rewritten, [], () => this.#statement(rewritten.sql))
  }

  /** D1's batch is one transaction: a failing statement leaves no partial state. */
  async batch(statements: D1StatementLike[]): Promise<D1Result[]> {
    if (!Array.isArray(statements)) throw new Error('sqlite: batch takes an array of prepared statements')
    // A batch issued from inside this connection's open transaction is part of
    // it: beginning again would fail, and queueing would deadlock.
    return withWriteTransaction(this, async () => {
      const results: D1Result[] = []
      for (const statement of statements) {
        if (!(statement instanceof Statement)) throw new Error('sqlite: batch only accepts statements from this database')
        results.push(await statement.batchEntry())
      }
      return results
    })
  }

  close(): void {
    this.#cache.clear()
    this.#db.close()
  }

  #statement(sql: string): StatementSync {
    const cached = this.#cache.get(sql)
    if (cached) return cached
    const prepared = this.#db.prepare(sql)
    this.#cache.set(sql, prepared)
    return prepared
  }
}

export function openDatabase(file: string, options: { busyTimeoutMs?: number } = {}): D1DatabaseLike {
  return new Database(file, options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS)
}
