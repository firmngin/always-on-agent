/**
 * The Worker script Miniflare loads for a parity run.
 *
 * It is a thin wrapper, not a substitute: `./worker.mjs` is the real bundle of
 * `packages/worker-cf/src/index.ts`, `WorkspaceAgent` is the real Durable Object,
 * and every request that is not a `/__parity/*` control route is handed to the
 * real `fetch`. The only addition is the mock seam in `./isolation.mjs`, which
 * replaces `globalThis.fetch` before the Worker's module scope runs so no
 * outbound call can escape the isolate.
 */

import { configure, installParityRuntime, rawRecords, resetRecords, steerDeliveries, steerRefusals } from './isolation.mjs'

// The runtime's own structured logs, captured the way the Worker package's
// harness captures them: they are evidence when a scenario breaks, and noise
// when it does not.
const logs = []
for (const level of ['log', 'warn', 'error']) {
  console[level] = (...args) => { logs.push({ level, args }) }
}

installParityRuntime()

import * as worker from './worker.mjs'

export const WorkspaceAgent = worker.WorkspaceAgent

export default {
  async fetch(request, env, ctx) {
    // Before anything is delegated: the mocks read their script from `env`, and
    // an outbound call made by the real `fetch` below must already be answered.
    configure(env)
    const path = new URL(request.url).pathname
    if (path === '/__parity/trace') {
      return Response.json({
        records: rawRecords(),
        steer_deliveries: steerDeliveries(),
        steer_refusals: steerRefusals(),
        logs,
      })
    }
    if (path === '/__parity/reset') {
      resetRecords()
      logs.length = 0
      return Response.json({ ok: true })
    }
    return worker.default.fetch(request, env, ctx)
  },
}
