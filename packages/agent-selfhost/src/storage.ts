/**
 * `ctx.storage` over one SQLite file: one Durable Object's durable key/value half.
 *
 * The Worker's object (`src/durable/agent.ts`) uses exactly these members of
 * `ctx.storage`:
 *
 *   storage.get<T>(key)                 wake gate, pending report, steer inbox
 *                                       (agent.ts:187, :508-509)
 *   storage.put<T>(key, value)          (agent.ts:192-199, :487-488, :554)
 *   storage.delete(key) -> existed?     (through the txn, tool-journal.ts:546-547)
 *   storage.list<T>({ prefix })         part of the platform surface
 *   storage.transaction(fn)             every mutating path in agent.ts (:154-406)
 *
 * A value is a JSON text in `object_storage`, scoped by the object's own name
 * (`durableObjectName()`, agent.ts:120 — `w:<workspace>:a:<agent>`), so objects
 * sharing one file never share a key space. Nothing is cached in memory.
 *
 * Two properties the Worker relies on, and how they are reproduced here:
 *
 *  - **One execution per object.** Cloudflare runs one Durable Object execution
 *    at a time. Every call on this object therefore takes the object's own
 *    in-process mutex: two async callers — a wake racing a steer — queue, they do
 *    not interleave. Reads are serialized with writes for the same reason.
 *  - **Read-decide-write is atomic.** `transaction(fn)` is one
 *    `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`. A `transaction()` started from inside
 *    one joins it — one BEGIN for the outermost closure, so a rollback undoes
 *    both writes and a nested read sees the outer write.
 *
 * `shortcut:` one instance per object name, as the namespace caches objects, and its
 * own file: a second instance — or a chat-storage statement on the same connection —
 * would land inside an open transaction (or begin a second one, which SQLite refuses:
 * "cannot start a transaction within a transaction"). Upgrade to a per-object
 * connection pool if the storage ever has to share one connection across objects.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { busyExplanation, isBusyError, withWriteTransaction, type D1DatabaseLike } from './sqlite.ts'

/** The transaction handle a Durable Object hands a `transaction` closure. */
export interface StorageTxn {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
}

/** `ctx.storage` as far as this Worker uses it. `list` answers the platform's Map. */
export interface ObjectStorage extends StorageTxn {
  list<T>(options?: { prefix?: string }): Promise<Map<string, T>>
  transaction<T>(fn: (txn: StorageTxn) => Promise<T>): Promise<T>
}

const TABLE = 'object_storage'

const DDL = `CREATE TABLE IF NOT EXISTS ${TABLE} (
  object_name TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (object_name, key)
) WITHOUT ROWID`

const SELECT_ONE = `SELECT value FROM ${TABLE} WHERE object_name = ?1 AND key = ?2`
const UPSERT = `INSERT INTO ${TABLE} (object_name, key, value) VALUES (?1, ?2, ?3) ON CONFLICT (object_name, key) DO UPDATE SET value = excluded.value`
const DELETE_ONE = `DELETE FROM ${TABLE} WHERE object_name = ?1 AND key = ?2`
// `substr`, not LIKE: journal keys are full of `_`, which LIKE would read as a
// wildcard, and an empty prefix has to match every key of the object. `length` is
// what makes the prefix a string comparison rather than a character count.
const LIST = `SELECT key, value FROM ${TABLE} WHERE object_name = ?1 AND substr(key, 1, length(?2)) = ?2 ORDER BY key`

/**
 * The transaction the current async call is inside. It is what tells a nested
 * `transaction()` (join it) from a concurrent one (queue behind it): a queued
 * caller runs in its own async context, so it sees nothing here.
 */
const ACTIVE = new AsyncLocalStorage<{ storage: SqliteObjectStorage, txn: StorageTxn }>()

/**
 * The JSON text for one stored value, or a refusal.
 *
 * A Durable Object stores structured-clone values and this stores JSON, so the two
 * differ exactly where JSON loses something: a `Date` would read back as a string,
 * `NaN` as `null`, a function as nothing at all. Each of those is refused instead
 * of being silently stored as a different value. A property holding `undefined` is
 * the one exception — JSON drops the key, reading it back gives `undefined` either
 * way, and the Worker's own journal records rely on it (`request_id?: string`,
 * tool-journal.ts:299).
 */
function serialize(key: string, value: unknown): string {
  try {
    assertJsonValue(value, new Set())
  } catch (error) {
    if (error instanceof UnsupportedValue) {
      throw new Error(`storage: cannot store ${JSON.stringify(key)}: ${error.message}`)
    }
    throw error
  }
  return JSON.stringify(value)
}

class UnsupportedValue extends Error {}

/** True for every value JSON carries unchanged: null, booleans, finite numbers, strings, plain trees. */
function assertJsonValue(value: unknown, path: Set<object>): void {
  if (value === null) return
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return
    case 'number':
      if (!Number.isFinite(value)) throw new UnsupportedValue(`a non-finite number (${String(value)}) reads back as null`)
      return
    case 'object':
      break
    default:
      // undefined, function, symbol, bigint: JSON rewrites or drops each of them.
      throw new UnsupportedValue(`${typeof value} has no JSON form`)
  }
  const node = value as object
  if (path.has(node)) throw new UnsupportedValue('a cyclic reference has no JSON form')
  const prototype = Object.getPrototypeOf(node)
  if (!Array.isArray(node) && prototype !== Object.prototype && prototype !== null) {
    const name = node.constructor?.name || 'a non-plain'
    throw new UnsupportedValue(`${name} object reads back as a plain object`)
  }
  path.add(node)
  if (Array.isArray(node)) {
    for (const item of node) {
      // A hole or an undefined item would read back as null, which is a different value.
      if (item === undefined) throw new UnsupportedValue('an array item of undefined reads back as null')
      assertJsonValue(item, path)
    }
  } else {
    for (const item of Object.values(node)) {
      if (item === undefined) continue
      assertJsonValue(item, path)
    }
  }
  path.delete(node)
}

/** The `transaction(fn)` handle. Its operations are only valid while the closure runs. */
class SqliteTxn implements StorageTxn {
  constructor(private readonly store: SqliteObjectStorage) {}

  get<T>(key: string): Promise<T | undefined> {
    return this.store.read<T>(key)
  }

  put<T>(key: string, value: T): Promise<void> {
    return this.store.write(key, value)
  }

  delete(key: string): Promise<boolean> {
    return this.store.remove(key)
  }
}

class SqliteObjectStorage implements ObjectStorage {
  readonly #db: D1DatabaseLike
  readonly #name: string
  /** Tail of the mutex chain: the next caller starts when the previous one settles. */
  #tail: Promise<void> = Promise.resolve()

  constructor(db: D1DatabaseLike, name: string) {
    this.#db = db
    this.#name = name
  }

  get<T>(key: string): Promise<T | undefined> {
    return this.transaction((txn) => txn.get<T>(key))
  }

  put<T>(key: string, value: T): Promise<void> {
    return this.transaction((txn) => txn.put(key, value))
  }

  delete(key: string): Promise<boolean> {
    return this.transaction((txn) => txn.delete(key))
  }

  list<T>(options: { prefix?: string } = {}): Promise<Map<string, T>> {
    const prefix = String(options.prefix ?? '')
    return this.transaction(async () => {
      const { results } = await this.#db.prepare(LIST).bind(this.#name, prefix).all<{ key: string, value: string }>()
      return new Map(results.map((row) => [row.key, JSON.parse(row.value) as T]))
    })
  }

  transaction<T>(fn: (txn: StorageTxn) => Promise<T>): Promise<T> {
    const enclosing = ACTIVE.getStore()
    // Joining: this closure is already inside this object's transaction, so its work
    // is part of it. A concurrent caller has no context here and queues below.
    if (enclosing?.storage === this) return fn(enclosing.txn)
    // `#tail` never rejects, so a failed transaction cannot strand the queue.
    const result = this.#tail.then(() => this.#begin(fn))
    this.#tail = result.then(() => {}, () => {})
    return result
  }

  /** Reads as the open transaction sees it: a write earlier in the closure is already there. */
  async read<T>(key: string): Promise<T | undefined> {
    const row = await this.#db.prepare(SELECT_ONE).bind(this.#name, key).first<{ value: string }>()
    return row ? JSON.parse(row.value) as T : undefined
  }

  /** `undefined` deletes, exactly as Durable Object storage does; `null` is a stored value. */
  async write<T>(key: string, value: T): Promise<void> {
    if (value === undefined) {
      await this.remove(key)
      return
    }
    const text = serialize(key, value)
    await this.#db.prepare(UPSERT).bind(this.#name, key, text).run()
  }

  async remove(key: string): Promise<boolean> {
    const { meta } = await this.#db.prepare(DELETE_ONE).bind(this.#name, key).run()
    return meta.changes > 0
  }

  async #begin<T>(fn: (txn: StorageTxn) => Promise<T>): Promise<T> {
    const txn = new SqliteTxn(this)
    // The connection is shared by every object in this process, so the write
    // queue is the connection's: another object's `BEGIN` during this one is
    // SQLite's "cannot start a transaction within a transaction".
    return await withWriteTransaction(this.#db, async () => {
      try {
        await this.#db.prepare('BEGIN IMMEDIATE').run()
      } catch (error) {
        // Every object shares one file, so a contended lock surfaces here first.
        // Naming it beats a bare "database is locked" from three layers down.
        throw isBusyError(error) ? new Error(busyExplanation(), { cause: error }) : error
      }
      try {
        const result = await ACTIVE.run({ storage: this, txn }, () => fn(txn))
        await this.#db.prepare('COMMIT').run()
        return result
      } catch (error) {
        // The caller's error is the one worth reporting, so a rollback that finds no
        // transaction left (SQLite already rolled back) must not mask it.
        await this.#rollback()
        throw error
      }
    })
  }

  async #rollback(): Promise<void> {
    try {
      await this.#db.prepare('ROLLBACK').run()
    } catch {
      // No transaction left to roll back.
    }
  }
}

/**
 * One Durable Object's storage over an already-open database. The object name is
 * this object's whole scope, so two names may share the file.
 */
export async function openObjectStorage(db: D1DatabaseLike, objectName: string): Promise<ObjectStorage> {
  if (typeof objectName !== 'string' || !objectName) {
    throw new Error('storage: an object name is required, and an empty one would share a scope with every other object')
  }
  await db.prepare(DDL).run()
  return new SqliteObjectStorage(db, objectName)
}
