/**
 * Entrypoint: `node --experimental-transform-types packages/agent-selfhost/src/main.ts`
 *
 * Boots the unchanged Worker source (imported, never copied) on Node 22:
 * configuration from the environment, one instance lock per data directory,
 * SQLite for `CHAT_DB`, a directory for `CHAT_FILES`, and node:http for
 * `worker.fetch`. SIGTERM/SIGINT stop accepting, drain `ctx.waitUntil` work and
 * open responses for up to 30s, then exit 0.
 */

import { register } from 'node:module'
import { join } from 'node:path'
import { openAnalytics, type AnalyticsStore } from './analytics.ts'
import { createChannelRuntime } from './channel/index.ts'
import { importWorkspace } from './channel/import.ts'
import { createConnector } from './connector.ts'
import { createCreditsSource } from './credits.ts'
import { loadConfig } from './env.ts'
import { createObjectNamespace } from './namespace.ts'
import { createFilesBucket } from './files.ts'
import { acquireLock } from './lock.ts'
import { createServer } from './server.ts'
import { openDatabase } from './sqlite.ts'
import { createUi } from './ui.ts'

/**
 * The Worker is a bundle: its own imports carry no extension, and `node:test`
 * solves that with `--import ./tests/support/register-ts.mjs`. The booted
 * process has no such flag (and needs none), so the same two rules are
 * registered here — a relative specifier is retried with `.ts`, and the runtime
 * module `cloudflare:workers` resolves to this package's stub — before the
 * Worker module is imported. `register()` only affects imports made after it,
 * which is why the Worker import below is dynamic.
 */
function registerWorkerImportRules(): void {
  const stub = new URL('./cloudflare-workers-stub.mjs', import.meta.url).href
  const source = `
    const STUB = ${JSON.stringify(stub)}
    export async function resolve(specifier, context, next) {
      if (specifier.startsWith('cloudflare:')) return { url: STUB, shortCircuit: true }
      try {
        return await next(specifier, context)
      } catch (error) {
        if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error
        if (!specifier.startsWith('.') && !specifier.startsWith('/')) throw error
        if (/\\.[cm]?[jt]s$/.test(specifier)) throw error
        return next(specifier + '.ts', context)
      }
    }
  `
  register(`data:text/javascript,${encodeURIComponent(source)}`)
}

registerWorkerImportRules()

/** One line per event in container logs: objects are JSON, long lines are cut. */
const MAX_LOG_LINE = 4000
function installSingleLineConsole(): void {
  const encode = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (value instanceof Error) return `${value.name}: ${value.message}`
    try {
      return JSON.stringify(value) ?? String(value)
    } catch {
      return String(value)
    }
  }
  for (const level of ['log', 'warn', 'error'] as const) {
    const write = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      const line = args.map(encode).join(' ')
      write(line.length > MAX_LOG_LINE ? `${line.slice(0, MAX_LOG_LINE)}…[truncated]` : line)
    }
  }
}
installSingleLineConsole()

const worker = (await import('../../worker-cf/src/index.ts')).default

function log(line: string): void {
  // One line per event, no request bodies, no bound SQL, no credentials.
  console.log(`self-host: ${line}`)
}

async function main(): Promise<void> {
  const config = loadConfig()
  const lock = acquireLock(config.dataDir)
  let database: ReturnType<typeof openDatabase> | null = null
  let analytics: AnalyticsStore | null = null
  try {
    database = openDatabase(join(config.dataDir, 'chat.sqlite'), { busyTimeoutMs: config.sqliteBusyTimeoutMs })
    if (config.standalone && process.env.IMPORT_WORKSPACE === '1') {
      if (!config.localApiToken) throw new Error('Workspace migration requires LOCAL_API_TOKEN')
      await importWorkspace(database, config.dataDir, Boolean(config.integration))
    }
    try {
      analytics = openAnalytics({
        dataDir: config.dataDir,
        enabled: config.analytics.enabled,
        sampleIntervalMs: config.analytics.sampleIntervalMs,
        retentionDays: config.analytics.retentionDays,
        maxBytes: config.analytics.maxBytes,
        version: config.version.version,
        build: config.version.build,
        log,
      })
    } catch (error) {
      // Auxiliary telemetry must never keep the agent from starting.
      log(`analytics disabled: ${error instanceof Error ? error.message : String(error)}`)
      analytics = null
    }
    // OpenRouter credit card on the analytics dashboard: the provider key stays
    // in this process and the source is only handed to the UI handler.
    const credits = analytics
      ? createCreditsSource({
        provider: String(config.env.MODEL_PROVIDER || ''),
        apiKey: String(config.env.PROVIDER_MODEL_API_KEY || config.env.MODEL_API_KEY || ''),
        log,
      })
      : null
    const files = createFilesBucket(config.dataDir)
    // The agent objects over the Worker's shared core (`namespace.ts` / `object.ts`).
    const namespace = createObjectNamespace({ db: database, env: config.env })
    const workerEnv = {
      ...config.env,
      CHAT_DB: database,
      CHAT_FILES: files,
      WORKSPACE_AGENT: namespace,
      ...(analytics ? { ANALYTICS: analytics.observer } : {}),
    }
    // Direct chat apps (Discord first): off when DATA_DIR/channel-agents.json
    // is absent; a present but invalid file fails boot like any other bad config.
    const channelRuntime = createChannelRuntime({
      dataDir: config.dataDir, env: workerEnv, log, localApiToken: config.localApiToken,
      integration: config.integration,
      business: config.business,
      localApprovalToken: config.localApprovalToken,
      filesDir: config.filesDir,
    })
    const ui = config.standalone ? null : createUi({
      enabled: config.ui.enabled,
      dir: config.ui.dir,
      dashboardUrl: config.ui.dashboardUrl,
      regionCode: config.ui.regionCode,
      servicesUrl: config.ui.servicesUrl,
      workerToken: String(config.env.WORKER_TOKEN || ''),
      version: config.version.version,
      build: config.version.build,
      analytics,
      credits,
      log,
    })
    const server = createServer({
      worker: {
        async fetch(request, _env, ctx) {
          const local = channelRuntime?.fetch?.(request)
          if (local) {
            ctx.waitUntil(local)
            const response = await local
            if (response) return response
          }
          return worker.fetch(request, workerEnv, ctx as Parameters<typeof worker.fetch>[2])
        },
      },
      env: workerEnv,
      log,
      ui: ui ?? undefined,
    })

    // Outbound transport: the same `fetch` handler, reached over one socket this
    // process opens. No public URL, no tunnel, no inbound wake endpoint.
    const connector = config.connector
      ? createConnector({
        apiUrl: config.connector.apiUrl,
        workerToken: String(config.env.WORKER_TOKEN || ''),
        env: workerEnv,
        worker,
        log,
      })
      : null

    // Armed schedules must fire without an inbound request (a Durable Object's
    // alarm does this on Cloudflare).
    if (!config.standalone) await namespace.start()
    // The server binds 0.0.0.0 in both modes: inside a container the published
    // port forwards to the container's eth0, and a loopback-only bind makes that
    // port answer nothing from the host (the exact "localhost:8787 is down"
    // confusion). The signed routes stay signature-protected, and the landing
    // page plus health JSON are public documents by design.
    await channelRuntime?.start()
    const port = await server.listen(config.port, '0.0.0.0')
    connector?.start()
    analytics?.start()
    log(`Always-On Agent is running... version=${config.version.version}${config.version.build ? ` build=${config.version.build}` : ''}`)
    const transport = config.standalone ? 'standalone' : connector ? 'outbound' : 'inbound'
    log(`listening on 0.0.0.0:${port} data=${config.dataDir} transport=${transport} analytics=${analytics ? 'on' : 'off'}`)
    log(`channels=${channelRuntime ? (channelRuntime.adapters.join(',') || 'no-adapters') : 'off'}`)

    // Use the same throttled registration as a health check, even without
    // Docker. Retry after DNS/TLS startup and transient service outages.
    const registerRuntime = async () => {
      try {
        const health = await fetch(`http://127.0.0.1:${port}/`, {
          headers: { accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        })
        await health.body?.cancel()
      } catch (error) {
        log(`registration check failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    let registrationTimer: ReturnType<typeof setInterval> | undefined
    if (!config.standalone) {
      void registerRuntime()
      registrationTimer = setInterval(registerRuntime, 65_000)
      registrationTimer.unref()
    }

    let stopping = false
    const stop = (signal: string) => {
      if (stopping) return
      stopping = true
      clearInterval(registrationTimer)
      log(`${signal} received: draining (up to 30s)`)
      // Both drains get the same 30s window at once (server tasks/streams and
      // in-flight turns over the socket), so the total stays inside compose's
      // stop_grace_period of 40s.
      void Promise.allSettled([server.shutdown(), connector?.stop(), channelRuntime?.stop()])
        .then(async (results) => {
          const names = ['shutdown', 'connector stop', 'channel stop']
          for (const [index, result] of results.entries()) {
            if (result.status === 'rejected') {
              const what = names[index] || 'shutdown'
              const error = result.reason
              log(`${what} failed: ${error instanceof Error ? error.message : String(error)}`)
            }
          }
          await namespace.shutdown()
          analytics?.close()
          database?.close()
          lock.release()
          process.exit(0)
        })
    }
    process.once('SIGTERM', () => stop('SIGTERM'))
    process.once('SIGINT', () => stop('SIGINT'))
    // The listening socket keeps the process alive; shuts down through a signal.
    return await new Promise<void>(() => {})
  } catch (error) {
    analytics?.close()
    database?.close()
    lock.release()
    throw error
  }
}

try {
  await main()
} catch (error) {
  // Boot failures are one line naming what is wrong (see env.ts).
  console.error(`self-host: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
