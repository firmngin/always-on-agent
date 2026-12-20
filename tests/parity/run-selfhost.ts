/**
 * The other half of the parity diff: the same scenario, run against the real
 * self-host runtime instead of Miniflare.
 *
 * The Worker is not reimplemented and not stubbed. `packages/agent-selfhost`
 * boots its own storage bindings (SQLite for `CHAT_DB`, a directory for
 * `CHAT_FILES`) and the agent objects over `durable/object-core.ts`, and the
 * Worker entrypoint imported below is the same `packages/worker-cf/src/index.ts`
 * the Cloudflare bundle is built from. Only the outbound seam differs: on Node
 * the mock in `isolation.mjs` is installed on this process's `globalThis.fetch`,
 * with the same scenario script and the same origins.
 *
 * The inbound `POST /v1/wake` goes over `node:http`, never through the mocked
 * `fetch`: the request that starts the turn is not part of the trace on either
 * side, and it must not be recorded as one. It is signed by `signedWake()` — the
 * same body and the same headers the Miniflare half sends.
 *
 * Each run writes `out/selfhost-<scenario>.jsonl`, the trace lines `trace.ts`
 * normalises, so the artifact a reviewer reads is the one the test compared.
 *
 *   node --experimental-transform-types \
 *     --import ./packages/worker-cf/tests/support/register-ts.mjs \
 *     tests/parity/run-selfhost.ts plain-turn
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createConnector } from '../../packages/agent-selfhost/src/connector.ts'
import { loadConfig } from '../../packages/agent-selfhost/src/env.ts'
import { createFilesBucket } from '../../packages/agent-selfhost/src/files.ts'
import { createObjectNamespace } from '../../packages/agent-selfhost/src/namespace.ts'
import { createServer } from '../../packages/agent-selfhost/src/server.ts'
import { openDatabase } from '../../packages/agent-selfhost/src/sqlite.ts'
import { startFakeBackend, type FakeBackend } from '../../packages/agent-selfhost/tests/support/fake-backend.ts'
import worker from '../../packages/worker-cf/src/index.ts'
import {
  ORIGINS,
  OUT_DIR,
  WORKER_ORIGIN,
  WORKER_TOKEN,
  eventDigest,
  eventLog,
  loadScenario,
  resolvedSchedules,
  scenarioFiles,
  signedSchedulesPush,
  signedTurnWake,
  signedWake,
  type ParityRun,
  type Scenario,
} from './fixture.ts'
import { configure, installParityRuntime, rawRecords, steerDeliveries, steerRefusals, uninstallParityRuntime } from './isolation.mjs'
import { toJsonl, toTraceLines } from './trace.ts'

/**
 * Everything a deployed Worker carries, on both sides — the same names, the same
 * values, so a trace difference can only come from behaviour. `PROVIDER_MODEL_API_KEY`
 * rather than the legacy `MODEL_API_KEY`: `loadConfig` keeps the preferred name,
 * and `resolveModelApiKey()` resolves both to one value, so one name for both
 * halves is what makes the provider request comparable at all. `SUBREQUEST_BUDGET`
 * is deliberately absent from both: the self-host config forwards no such var.
 */
const PARITY_ENV = {
  WORKER_TOKEN,
  PROVIDER_MODEL_API_KEY: 'sk-test-key-never-leaked',
  URL_SERVICES: ORIGINS.api,
  WORKER_BASE_URL: WORKER_ORIGIN,
  MODEL_MAX_TOKENS: '512',
  MAX_STEPS: '8',
}

/** The logs the self-host side captured, in the same shape `ParityRun.logs` has. */
function captureConsole(logs: ParityRun['logs']): () => void {
  const saved = { log: console.log, warn: console.warn, error: console.error }
  for (const level of ['log', 'warn', 'error'] as const) {
    console[level] = (...args: unknown[]) => {
      logs.push({ level, args })
    }
  }
  return () => {
    console.log = saved.log
    console.warn = saved.warn
    console.error = saved.error
  }
}

/** One signed wake over `node:http`, so the mocked `fetch` never sees it. */
function dispatchWake(url: string, body: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const call = httpRequest({
      host: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'POST',
      headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (response.statusCode === 200) {
          resolve(text)
          return
        }
        reject(new Error(`wake was refused (${response.statusCode}): ${text}`))
      })
    })
    call.on('error', reject)
    call.end(body)
  })
}

/**
 * Runs one scenario end to end against the self-host runtime, on a fresh data
 * directory, and returns the trace the self-host wrote. Disposing restores the
 * process: the listening socket, the schedule loop, the database, the mocked
 * `fetch` and the console are all put back.
 */
export interface SelfHostRunOptions {
  /**
   * inbound (default): the signed wake is POSTed to the local bridge, the way the
   * backend calls a published URL. outbound: the runtime dials a fake backend and
   * the same signed wake arrives as frames on that socket. Both must produce the
   * same trace, which is what proves the transport is transparent.
   */
  transport?: 'inbound' | 'outbound'
}

export async function runSelfHostScenario(scenario: Scenario, options: SelfHostRunOptions = {}): Promise<ParityRun> {
  const transport = options.transport ?? 'inbound'
  // The mock seam is this process's `globalThis.fetch`, and its script is cached
  // until it is uninstalled: two overlapping runs would silently feed one
  // scenario's replies to the other. The Worker half gets a fresh isolate per
  // run; here the caller gets told instead.
  if (globalThis.__parityInstalled) {
    throw new Error('run-selfhost: a self-host run is still installed; dispose() it before starting the next one')
  }
  const dataDir = mkdtempSync(join(tmpdir(), 'parity-selfhost-'))
  const logs: ParityRun['logs'] = []
  // Boot first, then take over the outbound seam: nothing the runtime opens here
  // (config, SQLite, the files tree, the objects) makes a request, so a boot
  // failure can throw without leaving a patched `fetch` or console behind.
  // No WORKER_BASE_URL means outbound mode: loadConfig then derives the connector
  // and marks the Worker's wake gate configured from the socket.
  const config = loadConfig({
    ...PARITY_ENV,
    ...(scenario.env || {}),
    ...(transport === 'outbound' ? { WORKER_BASE_URL: '' } : {}),
    DATA_DIR: dataDir,
  })
  const db = openDatabase(join(dataDir, 'chat.sqlite'))
  const files = createFilesBucket(dataDir)
  // Seed the scenario's chat-storage files before any wake, exactly as the
  // Miniflare half seeds its R2 bucket.
  for (const file of scenarioFiles(scenario)) await files.put(file.key, file.bytes)
  // The Worker's own object core, over this data directory (namespace.ts).
  const namespace = createObjectNamespace({ db, env: config.env })
  // The mock's script, handed over the way entry.mjs hands it over in the
  // isolate: the scenario, the origins, and the namespace a mid-turn steer is
  // accepted into.
  configure({
    // The scenario's `run_at_in_ms` resolved against this run's clock, the same
    // way the isolate resolves it against its own.
    PARITY_SCENARIO: JSON.stringify({ ...scenario, schedules: resolvedSchedules(scenario) }),
    PARITY_ORIGINS: JSON.stringify(ORIGINS),
    WORKSPACE_AGENT: namespace,
  })
  const workerEnv = { ...config.env, CHAT_DB: db, CHAT_FILES: files, WORKSPACE_AGENT: namespace }
  const logLine = (line: string) => logs.push({ level: 'log', args: [line] })
  const server = createServer({ worker, env: workerEnv, log: logLine })
  // The outbound half is one socket from this process to the fake backend: the
  // same `worker.fetch` entrypoint answers the frames the backend sends.
  const outbound: FakeBackend | null = transport === 'outbound' ? await startFakeBackend() : null
  const connector = outbound
    ? createConnector({
      apiUrl: outbound.url,
      workerToken: WORKER_TOKEN,
      env: workerEnv,
      worker,
      log: logLine,
    })
    : null
  // In place before the Worker's first request: on Node the mock is only a
  // replacement of `globalThis.fetch`, so every call the imported entrypoint
  // makes lands in it.
  installParityRuntime()
  const releaseConsole = captureConsole(logs)
  let disposing: Promise<void> | null = null
  const dispose = () => {
    disposing ??= (async () => {
      await connector?.stop()
      await outbound?.close()
      await server.shutdown(2_000)
      await namespace.shutdown()
      db.close()
      uninstallParityRuntime()
      releaseConsole()
      rmSync(dataDir, { recursive: true, force: true })
    })()
    return disposing
  }
  try {
    // Armed schedules must fire without an inbound request, exactly as main.ts
    // starts them; nothing is due in these scenarios, so nothing is traced.
    await namespace.start()
    const port = await server.listen(0, '127.0.0.1')
    const base = `http://127.0.0.1:${port}`
    connector?.start()
    if (outbound) await outbound.waitForRuntime()
    // One call, whichever transport: a signed request in, everything the runtime
    // streamed back out.
    const deliver = (path: string, body: string, headers: Record<string, string>) =>
      outbound
        ? outbound.request(path, body, headers).then((response) => response.body)
        : dispatchWake(`${base}${path}`, body, headers)
    if (scenario.schedules?.length) {
      // The backend's own push, signed for its own path, so the object arms the
      // schedules over the route production uses.
      const push = await signedSchedulesPush(scenario)
      await deliver('/v1/schedules', push.body, push.headers)
      // A due occurrence fires from the process's own loop, so this waits for the
      // enqueue in the trace rather than for a fixed delay.
      const deadline = Date.now() + 20_000
      while (!rawRecords().some((record) => record.url.includes('/scheduled-runs'))) {
        if (Date.now() > deadline) throw new Error('parity: the scheduled occurrence never fired')
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    const wakes = [await signedWake(scenario, 'parity-wake-nonce-0001')]
    for (const [index, turn] of (scenario.turns || []).entries()) {
      wakes.push(await signedTurnWake(scenario, turn, `parity-wake-nonce-00${index + 2}`))
    }
    // Every wake at once: the point of a multi-turn scenario is that they overlap.
    const bodies = await Promise.all(
      wakes.map((wake) => deliver('/v1/wake', wake.body, wake.headers)),
    )
    // Sequentially after the first wake(s): an approved re-dispatch of a parked
    // run must only arrive once the park has been recorded.
    for (const [index, resume] of (scenario.resumes || []).entries()) {
      const wake = await signedTurnWake(scenario, resume, `parity-resume-nonce-${index + 1}`)
      bodies.push(await deliver('/v1/wake', wake.body, wake.headers))
    }
    const stream = bodies.join('')
    const lines = toTraceLines(rawRecords())
    const jsonl = toJsonl(lines)
    mkdirSync(OUT_DIR, { recursive: true })
    const artifact = join(OUT_DIR, transport === 'outbound'
      ? `selfhost-outbound-${scenario.name}.jsonl`
      : `selfhost-${scenario.name}.jsonl`)
    writeFileSync(artifact, jsonl, 'utf8')
    const run: ParityRun = {
      scenario,
      lines,
      jsonl,
      stream,
      steerDeliveries: steerDeliveries(),
      steerRefusals: steerRefusals(),
      logs,
      events: eventDigest(rawRecords()),
      eventLog: eventLog(rawRecords()),
      dispose,
    }
    releaseConsole()
    return run
  } catch (error) {
    await dispose()
    throw error
  }
}

// `import.meta.main` would be shorter but needs a newer Node than this repo's
// `engines` floor, where it would make the CLI a silent no-op instead.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const scenarios = process.argv.slice(2)
  if (scenarios.length === 0) {
    console.error('usage: run-selfhost.ts <scenario> [scenario…]  (names under tests/parity/scenarios)')
    process.exit(2)
  }
  let failed = false
  for (const raw of scenarios) {
    // `outbound:plain-turn` runs the same scenario over the socket, so the CLI can
    // compare the two envelopes by hand as well as in the test.
    const outbound = raw.startsWith('outbound:')
    const name = outbound ? raw.slice('outbound:'.length) : raw
    const scenario = loadScenario(name)
    const run = await runSelfHostScenario(scenario, { transport: outbound ? 'outbound' : 'inbound' })
    // The same rule the Worker half holds to: a run whose turn did not complete
    // is a broken scenario, not evidence, so it exits non-zero.
    const completed = run.stream.includes('"type":"complete"')
    if (!completed) {
      failed = true
      for (const entry of run.logs) console.error(`  ${entry.level}: ${entry.args.map(describe).join(' ')}`)
    }
    const artifact = join(OUT_DIR, `${outbound ? 'selfhost-outbound' : 'selfhost'}-${scenario.name}.jsonl`)
    console.log(`${outbound ? 'outbound ' : ''}${scenario.name}: ${run.lines.length} requests → ${artifact}${completed ? '' : ' (turn did not complete)'}`)
    await run.dispose()
  }
  process.exit(failed ? 1 : 0)
}

function describe(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}
