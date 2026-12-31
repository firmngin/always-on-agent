/**
 * Entrypoint: `node --experimental-transform-types --import ./src/register-node-loader.mjs src/main.ts`
 *
 * Boots the unchanged Worker source (imported, never copied) on Node 22:
 * configuration from the environment, one instance lock per data directory,
 * SQLite for `CHAT_DB`, a directory for `CHAT_FILES`, and node:http for
 * `worker.fetch`. SIGTERM/SIGINT stop accepting, drain `ctx.waitUntil` work and
 * open responses for up to 30s, then exit 0.
 */

import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { networkInterfaces } from 'node:os'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { openAnalytics, type AnalyticsStore } from './analytics.ts'
import { createChannelRuntime } from './channel/index.ts'
import { createLocalFileTools } from './channel/files-tools.ts'
import { createQuickJSCodemodeHost } from './codemode.ts'
import { createDatasetHost } from './datasets.ts'
import { createPythonHost } from './python.ts'
import { importWorkspace } from './channel/import.ts'
import { createConnector } from './connector.ts'
import { createCreditsSource } from './credits.ts'
import { loadConfig } from './env.ts'
import { createObjectNamespace } from './namespace.ts'
import { createFilesBucket } from './files.ts'
import { acquireLock, LockHeldError } from './lock.ts'
import { createServer, toRequest, writeResponse } from './server.ts'
import { openDatabase } from './sqlite.ts'
import { createUi } from './ui.ts'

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

// The self-host entrypoint preloads register-node-loader.mjs so Node resolves
// the Worker bundle's extensionless relative imports and its Cloudflare stub.
const worker = (await import('../../worker-cf/src/index.ts')).default

function log(line: string): void {
  if (line === 'runtime connected to backend (outbound)'
    || line.startsWith('runtime connection closed, reconnecting in ')) return
  if (line.startsWith('runtime paired over the socket')) {
    console.log('Firmngin connected')
    return
  }
  if (line === 'runtime connection to backend dropped') {
    console.log('Firmngin connection lost; reconnecting')
    return
  }
  console.log(line)
}

function localChatUrls(port: number): string[] {
  const addresses = Object.values(networkInterfaces()).flatMap((interfaces) =>
    (interfaces ?? [])
      .filter((address) => !address.internal && address.family === 'IPv4' && isPrivateLanIPv4(address.address))
      .map((address) => address.address))
  return [...new Set(addresses)].map((address) => `http://${address}:${port}/chats`)
}

function isPrivateLanIPv4(address: string): boolean {
  const octets = address.split('.').map(Number)
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false
  const [first, second] = octets
  return first === 10
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
}

function localSecret(dataDir: string, name: string, configured?: string) {
  if (configured) return configured
  const path = join(dataDir, name)
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
  const secret = readFileSync(path, 'utf8').trim()
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid local credential file: ' + name)
  return secret
}

async function main(): Promise<void> {
  const config = loadConfig()
  const lock = acquireLock(config.dataDir)
  const pidFile = join(config.dataDir, 'agent.pid')
  const removePidFile = () => {
    try {
      if (readFileSync(pidFile, 'utf8').trim() === String(process.pid)) rmSync(pidFile, { force: true })
    } catch {
      // A missing pid file is already the wanted state.
    }
  }
  let database: ReturnType<typeof openDatabase> | null = null
  let analytics: AnalyticsStore | null = null
  try {
    writeFileSync(pidFile, `${process.pid}\n`)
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
      // The sandbox is always available here; whether a turn offers `codemode`
      // is the agent's own `code_mode_enabled` switch.
      CODE_MODE_HOST: createQuickJSCodemodeHost(),
      DATASET_HOST: createDatasetHost(join(config.dataDir, 'datasets')),
      // No Pyodide assets (not fetched on this host) logs one line and offers no tool.
      PYTHON_HOST: createPythonHost(join(config.dataDir, 'datasets')),
      ...(config.filesDir ? { LOCAL_FILE_TOOLS: createLocalFileTools(config.filesDir) } : {}),
      ...(analytics ? { ANALYTICS: analytics.observer } : {}),
    }
    const localEnabled = config.localChatEnabled
    const localFirst = config.localFirst
    if (localEnabled && config.filesDir) {
      const root = existsSync(config.filesDir) ? realpathSync(config.filesDir) : resolve(config.filesDir)
      const path = relative(root, realpathSync(config.dataDir))
      if (path !== '..' && !path.startsWith('../')) throw new Error('AGENT_FILES_DIR must not expose DATA_DIR')
    }
    const localApiToken = localEnabled ? localSecret(config.dataDir, 'local-api.token', config.localApiToken) : undefined
    const approval = localEnabled ? localSecret(config.dataDir, 'local-approval.token', config.localApprovalToken) : undefined
    if (approval && approval === localApiToken) throw new Error('Local approval requires a separate credential')
    const channelRuntime = createChannelRuntime({
      dataDir: config.dataDir, env: workerEnv, log, localApiToken, workspaceMode: !config.standalone,
      integration: config.integration,
      business: config.business,
      localApprovalToken: approval,
      mcpToken: config.mcpToken,
      filesDir: config.filesDir,
      localFirst,
      runConcurrency: config.localFirstRunConcurrency,
      servicesUrl: config.ui.servicesUrl,
    })
    const dashboard = channelRuntime?.dashboard
    const localDashboard = dashboard
      ? async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
        const controller = new AbortController()
        response.on('close', () => {
          if (!response.writableEnded) controller.abort(new Error('client disconnected'))
        })
        const bridged = toRequest(request, controller.signal)
        const result = await dashboard.handle(bridged)
        if (!result) return false
        await writeResponse(result, response)
        return true
      }
      : undefined
    const ui = config.standalone ? null : createUi({
      enabled: config.ui.enabled,
      localChatEnabled: Boolean(localApiToken),
      localFirst,
      localDashboard: localFirst ? localDashboard : undefined,
      dir: config.ui.dir,
      dashboardUrl: config.ui.dashboardUrl,
      regionCode: config.ui.regionCode,
      servicesUrl: config.ui.servicesUrl,
      workerToken: String(config.env.WORKER_TOKEN || ''),
      version: config.version.version,
      build: config.version.build,
      analytics,
      credits,
      mcpEnabled: Boolean(config.mcpToken),
      log,
    })
    const server = createServer({
      worker: {
        async fetch(request, _env, ctx) {
          const path = new URL(request.url).pathname
          if (localApiToken && path === '/' && request.method === 'GET' && request.headers.get('accept')?.includes('text/html')) {
            return new Response(null, { status: 302, headers: { location: '/local/chats', 'cache-control': 'no-store' } })
          }
          const local = channelRuntime?.fetch?.(request)
          if (local) {
            ctx.waitUntil(local)
            const response = await local
            if (response) return response
          }
          if (path.startsWith('/local/')) return new Response(null, { status: 404 })
          // SAFETY: workerEnv is config.env (already the Worker's string
          // variables) plus the storage bindings and host tools.
          return worker.fetch(
            request,
            workerEnv as Parameters<typeof worker.fetch>[1],
            ctx as Parameters<typeof worker.fetch>[2],
          )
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
        onReady: (frame) => { void channelRuntime?.workspaceIdentity?.learn(frame.workspace_id) },
      })
      : null

    // Armed schedules must fire without an inbound request (a Durable Object's
    // alarm does this on Cloudflare).
    if (!config.standalone) await namespace.start()
    // Loopback unless BIND_HOST says otherwise. The image sets 0.0.0.0: inside a
    // container the published port forwards to eth0, so a loopback bind would
    // answer nothing from the host.
    await channelRuntime?.start()
    const port = await server.listen(config.port, config.bindHost)
    connector?.start()
    analytics?.start()
    log(`Agent is running (v${config.version.version})`)
    if (localApiToken) log(`Local chat: http://localhost:${port}/local/chats`)
    if (ui) {
      log(`Listening on http://localhost:${port}/chats`)
      if (config.bindHost === '0.0.0.0') for (const url of localChatUrls(port)) log(`LAN: ${url}`)
    }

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
    const stop = () => {
      if (stopping) return
      stopping = true
      clearInterval(registrationTimer)
      log('Stopping agent...')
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
          removePidFile()
          lock.release()
          process.exit(0)
        })
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    // The listening socket keeps the process alive; shuts down through a signal.
    return await new Promise<void>(() => {})
  } catch (error) {
    analytics?.close()
    database?.close()
    removePidFile()
    lock.release()
    throw error
  }
}

try {
  await main()
} catch (error) {
  // Boot failures are one line naming what is wrong (see env.ts).
  const code = (error as NodeJS.ErrnoException)?.code
  if (error instanceof LockHeldError) {
    console.error(`fngin: ${error.message}`)
  } else if (code === 'EADDRINUSE') {
    console.error(`fngin: port ${(error as { port?: number }).port} is already in use; set PORT in .env to a free port, or stop the other process`)
  } else {
    console.error(`fngin: ${error instanceof Error ? error.message : String(error)}`)
  }
  process.exit(1)
}
