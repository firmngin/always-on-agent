/**
 * The object namespace on Node: `name -> one object`, and the input gate.
 *
 * On Cloudflare the platform does three things this file does:
 *   - `getByName(name)` / `get(id)` answer a stub for that object, creating the
 *     object on first use and never a second one. `stub.id.name` is the name, and
 *     every public method of the object is callable on it,
 *   - calls into one object are serialized: a Durable Object runs one input at a
 *     time, in arrival order. That is what makes two racing wakes see one
 *     decision — the run journal's claim and the wake gate both depend on it,
 *     `storage.ts` alone would only serialize each storage transaction,
 *   - calls into DIFFERENT objects may interleave, because they share nothing.
 *
 * The objects themselves are the same class the Worker's Durable Object delegates
 * to (`worker-cf/src/durable/object-core.ts`), wired on Node by `object.ts`.
 *
 * One deliberate addition: the process owns ONE schedule loop, not one per
 * object. `schedules.ts` keeps a single `cf_agents_schedules` table per
 * database, so a loop per object would race over the same rows; instead the
 * loop's `enqueueDueRun` callback routes a due row to the object its payload
 * names, creating it if this process has not seen it yet. That object's core
 * then makes the call (and writes `last_wake_at`) exactly as it would on
 * Cloudflare.
 */

import {
  WorkspaceAgentObject,
  durableObjectName,
  type DueRunPayload,
  type ObjectSchedule,
} from '../../worker-cf/src/durable/object-core.ts'
import { createObject, type NodeBackendEnv } from './object.ts'
import { DEFAULT_RETRY, Scheduler } from './schedules.ts'
import type { D1DatabaseLike } from './sqlite.ts'
import { openObjectStorage } from './storage.ts'

export interface ObjectNamespaceOptions {
  /** The database the objects' storage and the schedule table live in. */
  db: D1DatabaseLike
  /** The Worker's backend env: `URL_BACKEND`, `ENVIRONMENT`, `WORKER_TOKEN`. */
  env: NodeBackendEnv
}

/** A Durable Object id as this namespace hands it out: the name it addresses. */
export interface ObjectId {
  readonly name: string
  toString(): string
}

/** One object's stub: its id plus every RPC method the object exposes. */
export type ObjectStub = { readonly id: ObjectId } & {
  [method: string]: (...args: any[]) => Promise<any>
}

export interface ObjectNamespace {
  getByName(name: string): ObjectStub
  get(id: ObjectId | string): ObjectStub
  /** Boot: arm the schedule loop, so armed work fires without an inbound request. */
  start(): Promise<void>
  /** Drain the loop (process shutdown); the rows are untouched. */
  shutdown(): Promise<void>
}

/**
 * The core's method names, read off its prototype so a method added there is
 * reachable on this stub without a second list to keep in step. `enqueueDueRun`
 * is the scheduler's callback and `owns`/`identity` are internals: none of the
 * three is RPC on Cloudflare either.
 */
const INTERNAL = new Set(['constructor', 'enqueueDueRun', 'rearmOccurrence', 'armNextCronOccurrence', 'identity', 'owns'])
const METHODS = Object.getOwnPropertyNames(WorkspaceAgentObject.prototype)
  .filter((name) => !INTERNAL.has(name))

/** The canonical object name (`durableObjectName`); anything else has no owner. */
const NAMED = /^w:[^:]+:a:[^:]+$/

/**
 * One object's input gate: calls run in arrival order, one at a time. `#tail`
 * never rejects, so a failed call cannot strand the queue behind it.
 */
class InputGate {
  #tail: Promise<void> = Promise.resolve()

  run<T>(call: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(call)
    this.#tail = result.then(() => {}, () => {})
    return result
  }
}

/** What this process holds for one name: its stub and its input gate. */
interface NameState {
  stub: ObjectStub
  gate: InputGate
}

class SqliteObjectNamespace implements ObjectNamespace {
  readonly #db: D1DatabaseLike
  readonly #env: NodeBackendEnv
  readonly #scheduler: Scheduler
  readonly #names = new Map<string, NameState>()
  readonly #opening = new Map<string, Promise<WorkspaceAgentObject>>()

  constructor(options: ObjectNamespaceOptions) {
    if (!options?.db) throw new Error('object namespace needs a db')
    this.#db = options.db
    this.#env = options.env
    this.#scheduler = new Scheduler({
      db: options.db,
      callbacks: {
        enqueueDueRun: (payload: DueRunPayload, schedule: ObjectSchedule) => this.#fire(payload, schedule),
      },
      retry: DEFAULT_RETRY,
      // An occurrence too stale to run still owes its successor: a schedule
      // authored on the owner's clock is a chain of dated rows, and skipping one
      // link must not end the chain (see object-core.ts `rearmOccurrence`).
      onSkippedOccurrence: (payload, schedule) => this.#rearm(payload, schedule),
    })
  }

  start(): Promise<void> {
    return this.#scheduler.start()
  }

  shutdown(): Promise<void> {
    return this.#scheduler.shutdown()
  }

  getByName(name: string): ObjectStub {
    return this.#state(String(name ?? '')).stub
  }

  /**
   * `get(id)`: the platform's other entry point. This runtime addresses objects
   * by name — the identity every decision reads is the name's — so an id
   * without a name is refused here rather than opening an object that could
   * never serve a call.
   */
  get(id: ObjectId | string): ObjectStub {
    const name = typeof id === 'string' ? id : String(id?.name ?? '')
    if (!name) {
      throw new Error('self-host durable objects are addressed by name; use getByName(name) or an id carrying .name')
    }
    return this.getByName(name)
  }

  /** Route one due row to the object its payload names. */
  async #fire(payload: DueRunPayload, schedule: ObjectSchedule): Promise<void> {
    const name = this.#rowObjectName(payload)
    if (!name) return
    // Through the object's own input gate, like every other call into it: on
    // Cloudflare a fired schedule IS an input to the object (the alarm runs on
    // its strand), so it cannot interleave with a turn's journal transaction.
    // Calling the object directly here skipped that gate — two writers, one of
    // them unqueued, on state that is read-decide-write.
    await this.#state(name).gate.run(async () => {
      const object = await this.#object(name)
      await object.enqueueDueRun(payload, schedule)
    })
  }

  /** A skipped occurrence, re-armed on the object it belongs to. */
  async #rearm(payload: unknown, schedule: ObjectSchedule): Promise<void> {
    const row = (payload || {}) as DueRunPayload
    const name = this.#rowObjectName(row)
    if (!name) return
    await this.#state(name).gate.run(async () => {
      const object = await this.#object(name)
      await object.rearmOccurrence(row, schedule)
    })
  }

  /** The object a due row names, or null when the row has no owner. */
  #rowObjectName(payload: DueRunPayload): string | null {
    const name = durableObjectName(
      String(payload?.workspace_id || ''),
      String(payload?.agent_id || ''),
    )
    if (NAMED.test(name)) return name
    // A row nobody owns (hand-written, or from an older payload): never run it
    // against an object that would refuse every call anyway.
    console.warn(JSON.stringify({ event: 'schedule.unroutable', schedule_id: String(payload?.schedule_id || '') }))
    return null
  }

  #state(name: string): NameState {
    const existing = this.#names.get(name)
    if (existing) return existing
    const gate = new InputGate()
    const state: NameState = { gate, stub: this.#stubFor(name, gate) }
    this.#names.set(name, state)
    return state
  }

  /** The stub: `id.name` plus one gated forwarder per RPC method. */
  #stubFor(name: string, gate: InputGate): ObjectStub {
    const stub = { id: { name, toString: () => name } } as ObjectStub
    for (const method of METHODS) {
      stub[method] = (...args: unknown[]) =>
        gate.run(async () => {
          const object = await this.#object(name)
          // SAFETY: `METHODS` is read off `WorkspaceAgentObject.prototype`, so the
          // member exists on every object and is the method whose arguments the
          // caller passed; only its static type is lost to the dynamic lookup.
          const call = (object as unknown as Record<string, (...called: unknown[]) => Promise<unknown>>)[method]
          // Bound to the object: the core's methods read `this.host`.
          return await call.apply(object, args)
        })
    }
    return stub
  }

  /** Open the object once per name; a failed open is retried by the next call. */
  #object(name: string): Promise<WorkspaceAgentObject> {
    const existing = this.#opening.get(name)
    if (existing) return existing
    const opening = this.#open(name)
    this.#opening.set(name, opening)
    void opening.catch(() => {
      if (this.#opening.get(name) === opening) this.#opening.delete(name)
    })
    return opening
  }

  async #open(name: string): Promise<WorkspaceAgentObject> {
    const storage = await openObjectStorage(this.#db, name)
    return createObject({ name, storage, scheduler: this.#scheduler, env: this.#env })
  }
}

export function createObjectNamespace(options: ObjectNamespaceOptions): ObjectNamespace {
  return new SqliteObjectNamespace(options)
}
