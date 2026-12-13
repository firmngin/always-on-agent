/**
 * Boots the REAL Worker — entrypoint, Durable Object, journal, steer inbox and
 * pi engine included — under Miniflare, with only its outbound `fetch` mocked.
 *
 * The module set handed to workerd is built here, in memory:
 *
 *   index.mjs      `entry.mjs`, the wrapper (mock seam + /__parity control)
 *   worker.mjs     the esbuild bundle of `packages/worker-cf/src/index.ts`
 *   isolation.mjs  `isolation.mjs`, the mock backend/model/MCP
 *
 * `worker.mjs` is bundled the way `wrangler deploy --dry-run` would: the same
 * entry point, `es2024`, and wrangler's `workerd,worker,browser` conditions.
 * `cloudflare:workers` and `node:*` stay external because the runtime provides
 * them — that is what `nodejs_compat` means.
 *
 * Nothing in this file is deployed, and no test here replaces the Worker.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Log, LogLevel, Miniflare } from 'miniflare'
import { build } from 'esbuild'

import { deriveWakeSigningKey, wakeCanonical } from '../../packages/worker-cf/src/runtime/wake-auth.ts'
import { toJsonl, toTraceLines, type RawRecord, type TraceLine } from './trace.ts'

export const REPO_ROOT = join(import.meta.dirname, '..', '..')
export const WORKER_ENTRY = join(REPO_ROOT, 'packages', 'worker-cf', 'src', 'index.ts')
export const PARITY_ROOT = join(REPO_ROOT, 'tests', 'parity')
export const SCENARIO_DIR = join(PARITY_ROOT, 'scenarios')
export const OUT_DIR = join(PARITY_ROOT, 'out')

export const ORIGINS = {
  api: 'https://api.test.local',
  mcp: 'https://mcp.test.local/mcp',
  model: 'https://provider.test.local/api/v1',
}
export const WORKER_ORIGIN = 'https://worker.test.local'
export const WORKER_NAME = 'parity-worker'
export const WORKER_TOKEN = 'fng_aow_mock_workspace_token'
/** Fixed so the mock's answers never depend on the scenario's clock. */
export const DEPLOYMENT_ID = '0df766cb-ad1f-4422-b6ba-937ba706b87c'

/** One declared mock reply. Kinds are served in declaration order, per kind. */
export interface ScenarioReply {
  step: 'claim' | 'model' | 'mcp_tools' | 'tool' | 'paid_tool' | 'events' | 'finalize'
  claim?: Record<string, unknown>
  text?: string
  tool_calls?: Array<{ id: string, name: string, args?: Record<string, unknown> }>
  steer?: { client_message_id: string, content: string }
  tools?: Array<Record<string, unknown>>
  result?: string
  error?: string
  answer?: string
  accepted?: number
  cancel?: boolean
  status?: string
}

export interface Scenario {
  name: string
  /** What this scenario is proving, in one line. */
  intent: string
  wake: {
    event_id: string
    workspace_id: string
    agent_id: string
    run_id: string
    conversation_id: string
    message_id: number
    lane: string
  }
  replies: ScenarioReply[]
}

export interface ParityRun {
  scenario: Scenario
  lines: TraceLine[]
  jsonl: string
  /** The wake's streamed response body: the runtime's own account of the turn. */
  stream: string
  /** Model requests that read an accepted steer, by trace `seq`. */
  steerDeliveries: number[]
  /** The runtime's captured console output, for diagnosing a broken scenario. */
  logs: Array<{ level: string, args: unknown[] }>
  dispose: () => Promise<void>
}

export function loadScenario(name: string): Scenario {
  const path = join(SCENARIO_DIR, `${name}.json`)
  return JSON.parse(readFileSync(path, 'utf8')) as Scenario
}

/** Bundled once per process: esbuild takes ~200ms and the source cannot change mid-run. */
let bundled: Promise<string> | null = null
function workerSource(): Promise<string> {
  bundled ??= build({
    entryPoints: [WORKER_ENTRY],
    absWorkingDir: REPO_ROOT,
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2024',
    supported: { 'import-source': true, using: true },
    loader: { '.js': 'jsx', '.mjs': 'jsx', '.cjs': 'jsx' },
    conditions: ['workerd', 'worker', 'browser'],
    external: ['cloudflare:workers', 'node:*'],
    logLevel: 'silent',
  }).then((result) => result.outputFiles[0].text)
  return bundled
}

async function modules(): Promise<Record<string, { type: 'esm', contents: string }>> {
  return {
    'index.mjs': { type: 'esm', contents: readFileSync(join(PARITY_ROOT, 'entry.mjs'), 'utf8') },
    'isolation.mjs': { type: 'esm', contents: readFileSync(join(PARITY_ROOT, 'isolation.mjs'), 'utf8') },
    'worker.mjs': { type: 'esm', contents: await workerSource() },
  }
}

/** The env the Worker gets: real bindings, mock origins, and the scenario script. */
function workerEnv(scenario: Scenario, origins: Record<string, string>): Record<string, any> {
  const text = (value: string) => ({ type: 'text', value })
  return {
    CHAT_DB: { type: 'd1', id: 'chat-db' },
    CHAT_FILES: { type: 'r2', name: 'chat-files' },
    WORKSPACE_AGENT: { type: 'durable-object', worker: WORKER_NAME, exportName: 'WorkspaceAgent' },
    PARITY_SCENARIO: text(JSON.stringify(scenario)),
    PARITY_ORIGINS: text(JSON.stringify(origins)),
    // Runtime config a deployed Worker carries, with the mock origins in place.
    URL_BACKEND: text(origins.api),
    WORKER_TOKEN: text(WORKER_TOKEN),
    WORKER_BASE_URL: text(WORKER_ORIGIN),
    // The preferred key name, because that is the one a deploy writes and the one
    // `loadConfig` on the self-host side keeps; `MODEL_API_KEY` is the legacy
    // fallback and configuring one side with each name would compare two configs.
    PROVIDER_MODEL_API_KEY: text('sk-test-key-never-leaked'),
    MODEL_MAX_TOKENS: text('512'),
    MAX_STEPS: text('8'),
    // No SUBREQUEST_BUDGET: the self-host config forwards no such var, so a raised
    // isolate limit would be a difference this harness created rather than found.
    // Both sides run on the built-in default (50).
  }
}

/**
 * A signed wake, exactly as the backend sends it. The timestamp is real because
 * the Worker enforces a 300s replay window; the wake body is fixed by the
 * scenario, and the inbound request is not part of the trace, so nothing
 * volatile reaches the JSONL from here.
 */
export async function signedWake(scenario: Scenario, nonce: string): Promise<{ body: string, headers: Record<string, string> }> {
  const body = JSON.stringify({
    event_id: scenario.wake.event_id,
    deployment_id: DEPLOYMENT_ID,
    workspace_id: scenario.wake.workspace_id,
    agent_id: scenario.wake.agent_id,
    run_id: scenario.wake.run_id,
    message_id: scenario.wake.message_id,
    lane: scenario.wake.lane,
  })
  const key = await deriveWakeSigningKey(WORKER_TOKEN)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const bodyHash = await sha256Hex(body)
  const canonical = wakeCanonical('POST', '/v1/wake', timestamp, nonce, bodyHash, DEPLOYMENT_ID, scenario.wake.workspace_id)
  const signature = await hmacHex(key, canonical)
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'X-Firmngin-Timestamp': timestamp,
      'X-Firmngin-Nonce': nonce,
      'X-Firmngin-Deployment-ID': DEPLOYMENT_ID,
      'X-Firmngin-Workspace-ID': scenario.wake.workspace_id,
      'X-Firmngin-Body-SHA256': bodyHash,
      'X-Firmngin-Signature': `v1=${signature}`,
    },
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return hex(new Uint8Array(digest))
}

async function hmacHex(key: string, message: string): Promise<string> {
  const imported = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const mac = await crypto.subtle.sign('HMAC', imported, new TextEncoder().encode(message))
  return hex(new Uint8Array(mac))
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Runs one scenario end to end against the Miniflare-hosted Worker and returns
 * the trace it produced. Every call gets a fresh Miniflare, so the Durable
 * Object's storage starts empty and two runs cannot leak state into each other.
 */
export async function runScenario(scenario: Scenario): Promise<ParityRun> {
  const mf = new Miniflare({
    // The Worker's structured logs are its own business; a harness that printed
    // them would bury the trace a reviewer came to read.
    log: new Log(LogLevel.ERROR),
    workers: [{
      config: {
        name: WORKER_NAME,
        compatibilityDate: '2026-11-15',
        compatibilityFlags: ['nodejs_compat'],
        manifest: {
          mainModule: 'index.mjs',
          modules: await modules(),
        },
        env: workerEnv(scenario, ORIGINS),
        exports: { WorkspaceAgent: { type: 'durable-object', storage: 'sqlite' } },
      },
    }],
  })
  try {
    const wake = await signedWake(scenario, 'parity-wake-nonce-0001')
    const response = await mf.dispatchFetch(`${WORKER_ORIGIN}/v1/wake`, {
      method: 'POST',
      body: wake.body,
      headers: wake.headers,
    })
    const stream = await response.text()
    if (response.status !== 200) throw new Error(`wake was refused (${response.status}): ${stream}`)
    const traced = await mf.dispatchFetch(`${WORKER_ORIGIN}/__parity/trace`)
    const { records, steer_deliveries: steerDeliveries, logs } = await traced.json() as {
      records: RawRecord[]
      steer_deliveries: number[]
      logs: ParityRun['logs']
    }
    const lines = toTraceLines(records)
    return { scenario, lines, jsonl: toJsonl(lines), stream, steerDeliveries, logs, dispose: () => mf.dispose() }
  } catch (error) {
    await mf.dispose()
    throw error
  }
}

