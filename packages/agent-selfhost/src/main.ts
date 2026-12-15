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
import { createConnector } from './connector.ts'
import { loadConfig } from './env.ts'
import { createObjectNamespace } from './namespace.ts'
import { createFilesBucket } from './files.ts'
import { acquireLock } from './lock.ts'
import { createServer } from './server.ts'
import { openDatabase } from './sqlite.ts'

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
const worker = (await import('../../worker-cf/src/index.ts')).default

function log(line: string): void {
  // One line per event, no request bodies, no bound SQL, no credentials.
  console.log(`self-host: ${line}`)
}

async function main(): Promise<void> {
  const config = loadConfig()
  const lock = acquireLock(config.dataDir)
  let database: ReturnType<typeof openDatabase> | null = null
  try {
    database = openDatabase(join(config.dataDir, 'chat.sqlite'), { busyTimeoutMs: config.sqliteBusyTimeoutMs })
    const files = createFilesBucket(config.dataDir)
    // The agent objects over the Worker's shared core (`namespace.ts` / `object.ts`).
    const namespace = createObjectNamespace({ db: database, env: config.env })
    const workerEnv = {
      ...config.env,
      CHAT_DB: database,
      CHAT_FILES: files,
      WORKSPACE_AGENT: namespace,
    }
    const server = createServer({ worker, env: workerEnv, log })

    // Outbound transport: the same `fetch` handler, reached over one socket this
    // process opens. No public URL, no tunnel, no published port.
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
    await namespace.start()
    // The server binds 0.0.0.0 in both modes: inside a container the published
    // port forwards to the container's eth0, and a loopback-only bind makes that
    // port answer nothing from the host (the exact "localhost:8787 is down"
    // confusion). The signed routes stay signature-protected, and the landing
    // page plus health JSON are public documents by design.
    const port = await server.listen(config.port, '0.0.0.0')
    connector?.start()
    log(`listening on 0.0.0.0:${port} data=${config.dataDir} transport=${connector ? 'outbound' : 'inbound'}`)

    // Use the same throttled registration as a health check, even without
    // Docker. Retry after DNS/TLS startup and transient service outages.
    const registerRuntime = async () => {
      try {
        const health = await fetch(`http://127.0.0.1:${port}/`, {
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        })
        await health.body?.cancel()
      } catch (error) {
        log(`registration check failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    void registerRuntime()
    const registrationTimer = setInterval(registerRuntime, 65_000)
    registrationTimer.unref()

    let stopping = false
    const stop = (signal: string) => {
      if (stopping) return
      stopping = true
      clearInterval(registrationTimer)
      log(`${signal} received: draining (up to 30s)`)
      void server
        .shutdown()
        .catch((error) => log(`shutdown failed: ${error instanceof Error ? error.message : String(error)}`))
        .then(async () => {
          await connector?.stop()
          await namespace.shutdown()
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
