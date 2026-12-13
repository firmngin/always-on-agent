/**
 * Minimal stand-in for the `cloudflare:workers` runtime module, so the Worker
 * sources (and the `agents` package they import) load outside Cloudflare. Only
 * names imported at module scope are needed: the self-hosted runtime never
 * constructs a Durable Object (see the WORKSPACE_AGENT stub in src/env.ts).
 *
 * Mirrors `packages/worker-cf/tests/support/cloudflare-workers-stub.mjs`; this
 * copy lives in `src/` because the booted process needs it too.
 */
export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
  }
}

export class RpcTarget {}

export class WorkerEntrypoint {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
  }
}

export class WorkflowEntrypoint {}

export const exports = {}
