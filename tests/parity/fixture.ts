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
import { normalize, toJsonl, toTraceLines, type RawRecord, type TraceLine } from './trace.ts'

export const REPO_ROOT = join(import.meta.dirname, '..', '..')
export const WORKER_ENTRY = join(REPO_ROOT, 'packages', 'worker-cf', 'src', 'index.ts')
export const PARITY_ROOT = join(REPO_ROOT, 'tests', 'parity')
export const SCENARIO_DIR = join(PARITY_ROOT, 'scenarios')
export const OUT_DIR = join(PARITY_ROOT, 'out')

export const ORIGINS = {
  api: 'https://api.test.local',
  mcp: 'https://mcp.test.local/mcp',
  model: 'https://provider.test.local/api/v1',
  traces: 'https://collector.test.local',
}
export const WORKER_ORIGIN = 'https://worker.test.local'
export const WORKER_NAME = 'parity-worker'
export const WORKER_TOKEN = 'fng_aow_mock_workspace_token'
/** Fixed so the mock's answers never depend on the scenario's clock. */
export const DEPLOYMENT_ID = '0df766cb-ad1f-4422-b6ba-937ba706b87c'

/** One declared mock reply. Kinds are served in declaration order, per kind. */
export interface ScenarioReply {
  step: 'claim' | 'model' | 'mcp_tools' | 'tool' | 'paid_tool' | 'delegate' | 'events' | 'finalize'
  claim?: Record<string, unknown>
  text?: string
  tool_calls?: Array<{ id: string, name: string, args?: Record<string, unknown> }>
  steer?: { client_message_id: string, content: string }
  tools?: Array<Record<string, unknown>>
  result?: string
  /** An image content block in the MCP tool's result; `mime_type` defaults to image/png. */
  image?: { base64: string, mime_type?: string }
  error?: string
  answer?: string
  /** Legacy scenario hint; the events mock counts accepted seqs like the backend. */
  accepted?: number
  cancel?: boolean
  status?: string
}

/** One more wake, dispatched together with `wake` (a concurrent turn on its own agent). */
export interface ScenarioTurn {
  event_id: string
  agent_id: string
  run_id: string
  message_id: number
  /** Defaults to `wake`'s. */
  workspace_id?: string
  conversation_id?: string
  lane?: string
}

/** One file seeded into the conversation's chat storage before the wake. */
export interface ScenarioFile {
  /** The uuid the claim's attachment names (`file:<id>` in chat storage). */
  id: string
  /** base64 for binary bytes (an image), utf8 (default) for text files. */
  encoding?: 'base64' | 'utf8'
  content: string
}

export interface Scenario {
  name: string
  /** What this scenario is proving, in one line. */
  intent: string
  /** Files written to CHAT_FILES under the wake's conversation prefix before the turn. */
  files?: ScenarioFile[]
  /** Extra env bindings both hosts receive (e.g. OTEL_EXPORTER_OTLP_ENDPOINT). */
  env?: Record<string, string>
  /** Text the mocked OpenRouter Responses API returns for the web tools' nested call. */
  web_response?: string
  /**
   * The schedules the backend says this agent wants, as `/v1/schedules` reports
   * them. The runtime arms them through its own Durable Object before the turn —
   * a `run_at_in_ms: 200` entry is translated to a real instant by the harness, so
   * the occurrence fires during the run instead of hours later.
   */
  schedules?: Array<Record<string, unknown>>
  /** Concurrent turns on other agents. Each is a full wake of its own. */
  turns?: ScenarioTurn[]
  /**
   * Additional wakes dispatched in order after the primary wake(s) finish. An
   * approved re-dispatch of a parked run re-uses the same event_id/run_id, so
   * the harness must wait for the park to settle before sending it.
   */
  resumes?: ScenarioTurn[]
  /**
   * The requests must match; the order *between* independent turns may differ.
   * Set for a scenario whose point is that two things ran at the same time: a
   * byte-identical line order would be a property of the scheduler, not of the
   * behaviour under test.
   */
  unordered?: boolean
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
  /** What the real inbox answered to a steer posted after the turn's last loop boundary. */
  steerRefusals: Array<{ accepted: boolean, error?: string }>
  /**
   * Every event the runtime reported, in emission order, independent of how the
   * flush timer cut them into POSTs.
   */
  eventLog: string[]
  /**
   * The raw records behind the trace. Diagnostics only: nothing compares them.
   */
  rawRecords?: RawRecord[]
  /** The runtime's captured console output, for diagnosing a broken scenario. */
  logs: Array<{ level: string, args: unknown[] }>
  /**
   * Every event the runtime batched to the backend, sorted, as `type:content`.
   * Which events were grouped into which POST is a flush-timing decision that
   * changes when two model streams run at once; the events themselves are the
   * claim, so a concurrency scenario compares this instead of the batches.
   */
  events: string[]
  dispose: () => Promise<void>
}

/**
 * Every event the runtime reported, in the order it emitted them and whatever
 * batches they were cut into. This is the event claim a scenario compares: which
 * POST a batch of events travelled in is decided by the flush timer
 * (`EVENT_FLUSH_INTERVAL_MS`), a property of the machine, not of the runtime.
 */
export function eventLog(records: RawRecord[]): string[] {
  const log: string[] = []
  for (const record of records) {
    if (!record.url.includes('/events')) continue
    try {
      const parsed = JSON.parse(record.body) as { events?: Array<{ type?: string, content?: string }> }
      // A measured duration is a property of this run, like every other volatile
      // number the trace placeholders: what the event says is the claim.
      for (const event of parsed.events || []) log.push(`${event.type}:${normalize(String(event.content ?? ''))}`)
    } catch {
      // A body that is not an event batch is not this log's business.
    }
  }
  return log
}

/** Every event the runtime reported, in no particular batch grouping. */
export function eventDigest(records: RawRecord[]): string[] {
  const digest: string[] = []
  for (const record of records) {
    if (!record.url.includes('/events')) continue
    try {
      const parsed = JSON.parse(record.body) as { events?: Array<{ type?: string, content?: string }> }
      for (const event of parsed.events || []) digest.push(`${event.type}:${normalize(String(event.content ?? ''))}`)
    } catch {
      // A body that is not an event batch is not this digest's business.
    }
  }
  return digest.sort()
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
    PARITY_SCENARIO: text(JSON.stringify({ ...scenario, schedules: resolvedSchedules(scenario) })),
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
    ...Object.fromEntries(Object.entries(scenario.env || {}).map(([key, value]) => [key, text(String(value))])),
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
  return await signRequest('/v1/wake', body, scenario.wake.workspace_id, nonce)
}

/** Resolves a scenario's declared files into chat-storage keys and bytes. */
export function scenarioFiles(scenario: Scenario): Array<{ key: string, bytes: Uint8Array }> {
  const { workspace_id, agent_id, conversation_id } = scenario.wake
  return (scenario.files || []).map((file) => ({
    key: `chat/${workspace_id}/${agent_id}/${conversation_id}/file:${file.id}`,
    bytes: file.encoding === 'base64'
      ? new Uint8Array(Buffer.from(file.content, 'base64'))
      : new TextEncoder().encode(file.content),
  }))
}

/** One more wake for an extra turn (a second agent), signed the same way. */
export async function signedTurnWake(scenario: Scenario, turn: ScenarioTurn, nonce: string): Promise<{ body: string, headers: Record<string, string> }> {
  const body = JSON.stringify({
    event_id: turn.event_id,
    deployment_id: DEPLOYMENT_ID,
    workspace_id: turn.workspace_id || scenario.wake.workspace_id,
    agent_id: turn.agent_id,
    run_id: turn.run_id,
    message_id: turn.message_id,
    lane: turn.lane || scenario.wake.lane,
  })
  return await signRequest('/v1/wake', body, turn.workspace_id || scenario.wake.workspace_id, nonce)
}

/**
 * The schedule push, signed for its own path: the backend's own canonical string
 * binds the path, so a wake signature cannot be replayed here (and vice versa).
 */
export async function signedSchedulesPush(scenario: Scenario): Promise<{ body: string, headers: Record<string, string> }> {
  const body = JSON.stringify({
    agents: [{
      id: scenario.wake.agent_id,
      workspace_id: scenario.wake.workspace_id,
      config_revision: 1,
    }],
  })
  return await signRequest('/v1/schedules', body, scenario.wake.workspace_id, 'parity-schedules-nonce-1')
}

/** A signed request for any of the runtime's own signed routes. */
export async function signRequest(
  path: string,
  body: string,
  workspaceId: string,
  nonce: string,
): Promise<{ body: string, headers: Record<string, string> }> {
  const key = await deriveWakeSigningKey(WORKER_TOKEN)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const bodyHash = await sha256Hex(body)
  const canonical = wakeCanonical('POST', path, timestamp, nonce, bodyHash, DEPLOYMENT_ID, workspaceId)
  const signature = await hmacHex(key, canonical)
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'X-Firmngin-Timestamp': timestamp,
      'X-Firmngin-Nonce': nonce,
      'X-Firmngin-Deployment-ID': DEPLOYMENT_ID,
      'X-Firmngin-Workspace-ID': workspaceId,
      'X-Firmngin-Body-SHA256': bodyHash,
      'X-Firmngin-Signature': `v1=${signature}`,
    },
  }
}

/**
 * The schedules a scenario wants, with `run_at_in_ms` resolved against this
 * half's clock: a scenario file is static, an occurrence is not. A fired-once
 * schedule only has to land inside the self-hosted catch-up window, which is why
 * the harness arms it a few hundred milliseconds from now and then waits for the
 * enqueue to appear in the trace.
 */
export function resolvedSchedules(scenario: Scenario, now = Date.now()): Array<Record<string, unknown>> {
  return (scenario.schedules || []).map((schedule) => {
    const { run_at_in_ms: runAtIn, ...rest } = schedule as Record<string, unknown> & { run_at_in_ms?: number }
    if (typeof runAtIn !== 'number') return rest
    return { ...rest, run_at_ms: now + runAtIn }
  })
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
 * Polls the isolate's own control route until the trace shows what the scenario
 * waits for, or the deadline passes. Polling the trace (not a timer) is what makes
 * an alarm-driven fire observable without guessing how long an alarm takes.
 */
async function waitForTrace(
  mf: Miniflare,
  predicate: (records: RawRecord[]) => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const traced = await mf.dispatchFetch(`${WORKER_ORIGIN}/__parity/trace`)
    const { records } = await traced.json() as { records: RawRecord[] }
    if (predicate(records)) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`parity: the scenario waited ${timeoutMs}ms for a request that never arrived`)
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
    // Seed the scenario's chat-storage files before any wake: an attachment is
    // read from CHAT_FILES under the conversation prefix the claim names.
    if (scenario.files?.length) {
      const bucket = await mf.getR2Bucket('CHAT_FILES')
      for (const file of scenarioFiles(scenario)) await bucket.put(file.key, file.bytes)
    }
    if (scenario.schedules?.length) {
      // The backend's own push: the object fetches the desired schedules and arms
      // them, exactly as it does in production.
      const push = await signedSchedulesPush(scenario)
      const accepted = await mf.dispatchFetch(`${WORKER_ORIGIN}/v1/schedules`, {
        method: 'POST',
        body: push.body,
        headers: push.headers,
      })
      const answer = await accepted.text()
      if (accepted.status !== 200) throw new Error(`schedule push was refused (${accepted.status}): ${answer}`)
      // A due occurrence fires from the Durable Object's own alarm, so this waits
      // for the enqueue to appear rather than for a fixed delay.
      await waitForTrace(mf, (records) => records.some((record) => record.url.includes('/scheduled-runs')), 20_000)
    }
    const wakes = [await signedWake(scenario, 'parity-wake-nonce-0001')]
    for (const [index, turn] of (scenario.turns || []).entries()) {
      wakes.push(await signedTurnWake(scenario, turn, `parity-wake-nonce-00${index + 2}`))
    }
    // Dispatched together: a scenario with several turns is about them running at
    // the same time, and `unordered` is what makes their trace comparable.
    const responses = await Promise.all(wakes.map((wake) => mf.dispatchFetch(`${WORKER_ORIGIN}/v1/wake`, {
      method: 'POST',
      body: wake.body,
      headers: wake.headers,
    })))
    const bodies = await Promise.all(responses.map(async (response, index) => {
      const text = await response.text()
      if (response.status !== 200) throw new Error(`wake ${index + 1} was refused (${response.status}): ${text}`)
      return text
    }))
    // Sequentially after the first wake(s): an approved re-dispatch of a parked
    // run must only arrive once the park has been recorded.
    for (const [index, resume] of (scenario.resumes || []).entries()) {
      const wake = await signedTurnWake(scenario, resume, `parity-resume-nonce-${index + 1}`)
      const response = await mf.dispatchFetch(`${WORKER_ORIGIN}/v1/wake`, {
        method: 'POST',
        body: wake.body,
        headers: wake.headers,
      })
      const text = await response.text()
      if (response.status !== 200) throw new Error(`resume ${index + 1} was refused (${response.status}): ${text}`)
      bodies.push(text)
    }
    const stream = bodies.join('')
    const traced = await mf.dispatchFetch(`${WORKER_ORIGIN}/__parity/trace`)
    const { records, steer_deliveries: steerDeliveries, steer_refusals: steerRefusals, logs } = await traced.json() as {
      records: RawRecord[]
      steer_deliveries: number[]
      steer_refusals: ParityRun['steerRefusals']
      logs: ParityRun['logs']
    }
    const lines = toTraceLines(records)
    return {
      scenario,
      lines,
      jsonl: toJsonl(lines),
      stream,
      steerDeliveries,
      steerRefusals,
      logs,
      events: eventDigest(records),
      eventLog: eventLog(records),
      rawRecords: records,
      dispose: () => mf.dispose(),
    }
  } catch (error) {
    // What the isolate already did is what explains a refused wake; a bare
    // "wake was refused" is the harness's own worse-than-useless error without it.
    let evidence = ''
    try {
      const traced = await mf.dispatchFetch(`${WORKER_ORIGIN}/__parity/trace`)
      const { records, logs } = await traced.json() as { records: RawRecord[], logs: ParityRun['logs'] }
      const calls = records.map((record) => `${record.method} ${record.url}`)
      evidence = `\ntrace: ${JSON.stringify(calls, null, 1)}\nlogs: ${JSON.stringify(logs.slice(0, 12), null, 1)}`
    } catch {
      // The isolate is gone: nothing to add.
    }
    await mf.dispose()
    throw new Error(`${error instanceof Error ? error.message : String(error)}${evidence}`)
  }
}

