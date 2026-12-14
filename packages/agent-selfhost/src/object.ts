/**
 * One agent object on Node — the Node HALF of the object the Worker runs as a
 * Durable Object.
 *
 * `packages/worker-cf/src/durable/agent.ts` is the Cloudflare half (a
 * `DurableObject`, the SDK `Scheduler`, `Lifecycle`, `ctx.storage`). This is the
 * other half over the same core, `durable/object-core.ts`, so both runtimes take
 * the same decisions: the wake gate, the steer inbox, the run journal fence, the
 * schedule sync and the `enqueueDueRun` callback are the core's code, never a
 * re-implementation here.
 *
 * What this file supplies is exactly what the DO class supplies there:
 *   - `storage.ts` (one object's key/value scope over SQLite) for `ctx.storage`,
 *   - `schedules.ts` for the SDK `Scheduler`,
 *   - the backend call an enqueue makes, with this deployment's `URL_BACKEND`
 *     and `WORKER_TOKEN` — the `runtimeFetch` the Worker uses, so the URL and
 *     the `Bearer` header are built by the same function,
 *   - the clock.
 *
 * `enqueueDueRun` — including writing `last_wake_at` right after the backend
 * call (was `durable/agent.ts:549`) — is the core's, because it is a decision,
 * not platform plumbing.
 *
 * `shortcut:` the self-hosted schedule table is one per database
 * (`cf_agents_schedules`, no object column) where a Durable Object's storage is
 * its own. So each object is given a VIEW of that table filtered to its own
 * rows, and the namespace runs ONE loop over it (see namespace.ts). Upgrade to
 * a per-object table when a second connection has to write those rows.
 */

import {
  WorkspaceAgentObject,
  durableObjectName,
  type ObjectSchedule,
  type ObjectScheduler,
  type WorkspaceAgentObjectHost,
} from '../../worker-cf/src/durable/object-core.ts'
import { resolveBackendUrl, runtimeFetch } from '../../worker-cf/src/runtime/endpoints.ts'
import type { Scheduler } from './schedules.ts'
import type { ObjectStorage } from './storage.ts'

export interface NodeObjectOptions {
  /** The object's own name: `w:<workspace_id>:a:<agent_id>`. */
  name: string
  /** This object's key/value scope, opened by the namespace. */
  storage: ObjectStorage
  /** The process-wide schedule table; this object sees only its own rows. */
  scheduler: Scheduler
  /** The Worker's backend env (`URL_BACKEND`, `ENVIRONMENT`, `WORKER_TOKEN`). */
  env: NodeBackendEnv
}

/**
 * The Worker's backend env as a process environment carries it: every name
 * optional, because an unset variable is absent rather than an empty string.
 */
export interface NodeBackendEnv {
  URL_BACKEND?: string
  URL_BACKEND_DEV?: string
  ENVIRONMENT?: string
  WORKER_TOKEN?: string
  [name: string]: string | undefined
}

/** The object, ready to serve the core's methods. */
export function createObject(options: NodeObjectOptions): WorkspaceAgentObject {
  const host: WorkspaceAgentObjectHost = {
    storage: options.storage,
    scheduler: objectSchedules(options.scheduler, options.name),
    // `schedules.ts` arms its own loop; the DO reaches the same place through
    // `lifecycle.start()`. Both are idempotent.
    start: () => options.scheduler.start(),
    name: () => options.name,
    fetchJson: backendFetch(options.env),
    now: () => Date.now(),
  }
  return new WorkspaceAgentObject(host)
}

/** The backend call the schedule callback makes, with URL + credential applied. */
function backendFetch(env: NodeBackendEnv): WorkspaceAgentObjectHost['fetchJson'] {
  return async (method, path, body) => {
    // The Worker's own resolver, given the three names it reads off the binding.
    const apiUrl = resolveBackendUrl({
      URL_BACKEND: env.URL_BACKEND ?? '',
      URL_BACKEND_DEV: env.URL_BACKEND_DEV,
      ENVIRONMENT: env.ENVIRONMENT,
    })
    const token = String(env.WORKER_TOKEN || '')
    // No URL or no token: nothing to send, and the core writes no wake stamp for
    // a call that was never made — the DO answers `null` for the same reason.
    if (!apiUrl || !token) return null
    return await runtimeFetch(apiUrl, token, path, { method, body: JSON.stringify(body) })
  }
}

/**
 * One object's view of the shared schedule table: rows whose payload names this
 * workspace and agent are this object's; everything else belongs to a sibling
 * and must never be listed (it would be cancelled by a sync) or cancelled.
 */
function objectSchedules(scheduler: Scheduler, name: string): ObjectScheduler {
  const mine = (schedule: ObjectSchedule): boolean => {
    const payload = (schedule.payload || {}) as Record<string, unknown>
    return durableObjectName(String(payload.workspace_id || ''), String(payload.agent_id || '')) === name
  }
  return {
    async list() {
      return (await scheduler.list()).filter(mine)
    },
    set(when, callback, payload, options) {
      return scheduler.set(when, callback, payload, options)
    },
    every(intervalSeconds, callback, payload, options) {
      return scheduler.every(intervalSeconds, callback, payload, options)
    },
    async cancel(id) {
      const row = (await scheduler.list()).find((schedule) => schedule.id === String(id))
      // A row of another object is not ours to cancel: the answer the DO's own
      // scheduler gives for an id it does not own.
      return row !== undefined && mine(row) ? await scheduler.cancel(id) : false
    },
  }
}
