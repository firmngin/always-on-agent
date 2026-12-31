/**
 * Process environment -> the Worker's `env` binding.
 *
 * The Worker reads its configuration from bindings (src/index.ts `interface Env`);
 * here they come from `process.env`, so `applyEnv()` sees the same shape it sees
 * on Cloudflare. Only the vars a self-hosted operator is expected to set are
 * forwarded; every other Worker knob (`ENVIRONMENT`, the
 * compaction and lane limits, …) keeps its built-in default.
 *
 * Both modes require a model provider key. Workspace mode also requires a
 * worker token and uses an outbound connection by default.
 */

import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { UNLIMITED_SUBREQUEST_BUDGET } from '../../worker-cf/src/runtime/subrequest-budget.ts'
import { APP_VERSION } from '../../worker-cf/src/runtime/version.ts'
import { resolveWakeCallbackUrl } from '../../worker-cf/src/runtime/wake-route.ts'
import { DEFAULT_BUSY_TIMEOUT_MS } from './sqlite.ts'

export const DEFAULT_DATA_DIR = './data'
export const DEFAULT_PORT = 8787
export const DEFAULT_LOCAL_FIRST_RUN_CONCURRENCY = 4
export const MIN_LOCAL_FIRST_RUN_CONCURRENCY = 1
export const MAX_LOCAL_FIRST_RUN_CONCURRENCY = 64
export const DEFAULT_BIND_HOST = '127.0.0.1'
export const DEFAULT_DASHBOARD_URL = 'https://firmngin.dev'

export const DEFAULT_ANALYTICS_SAMPLE_INTERVAL_MS = 30_000
export const MIN_ANALYTICS_SAMPLE_INTERVAL_MS = 5_000
export const MAX_ANALYTICS_SAMPLE_INTERVAL_MS = 3_600_000
export const DEFAULT_ANALYTICS_RETENTION_DAYS = 90
export const MIN_ANALYTICS_RETENTION_DAYS = 1
export const MAX_ANALYTICS_RETENTION_DAYS = 3_650
export const DEFAULT_ANALYTICS_MAX_BYTES = 104_857_600
export const MIN_ANALYTICS_MAX_BYTES = 1_048_576
export const MAX_ANALYTICS_MAX_BYTES = 10_737_418_240

export type EnvSource = Record<string, string | undefined>

export interface UiConfig {
  /** Bundled chat UI enabled (UI_ENABLED is not "false"). */
  enabled: boolean
  /** Built SPA directory: UI_DIR, or ./ui next to the running entry module. */
  dir: string
  /** Firmngin dashboard origin for the "Sign in with Firmngin" flow. */
  dashboardUrl: string
  /** Optional region label exposed to the UI through /ui/config. */
  regionCode: string | null
  /** Backend base the /api/v1 proxy and the login broker call. */
  servicesUrl: string
}

	export interface SelfHostConfig {
  /** Absolute data directory: the SQLite file, the files tree and the lock live here. */
  dataDir: string
  port: number
  /** Listen address: this machine only, or every IPv4 interface (`BIND_HOST=0.0.0.0`). */
  bindHost: '127.0.0.1' | '0.0.0.0'
  /** Application version and optional build commit shown by health, /ui/config and the analytics page. */
  version: { version: string; build: string }
  /** Local analytics store settings; none of these reach the Worker env. */
  analytics: {
    enabled: boolean
    sampleIntervalMs: number
    retentionDays: number
    maxBytes: number
  }
  /**
   * How long SQLite waits for the single writer before answering SQLITE_BUSY.
   * SQLite allows one writer per file, so two objects writing at the same moment
   * queue here rather than failing; raise it on a busy host, and see the
   * escalation trigger in docs/self-host.md before reaching for one DB per agent.
   */
  sqliteBusyTimeoutMs: number
  /** Binding-shaped env for the Worker, without the three storage bindings. */
  env: Record<string, string>
  /** The bundled chat UI's own settings; none of these reach the Worker env. */
  ui: UiConfig
  /**
   * Outbound transport (`src/connector.ts`). Set when no inbound wake URL was
   * configured: the process dials the backend instead of being called by it, so
   * `WORKER_BASE_URL`, a public host, a tunnel and a published port all become
   * unnecessary. Null in inbound mode, which keeps working unchanged.
   */
  connector: { apiUrl: string } | null
  standalone: boolean
  localApiToken?: string
  localApprovalToken?: string
  /** Local MCP endpoint credential (standalone mode only). */
  mcpToken?: string
  business?: { origin: string; token: string }
  integration?: { origin: string; token: string; approvalToken: string }
  /** Optional directory for sandboxed local file tools (`list_files`, `read_file`, `write_file`). */
  filesDir?: string
  filesEnabled: boolean
  /** Answer /api/v1/always-on/* from local SQLite instead of the cloud. Requires LOCAL_CHAT_ENABLED. */
  localFirst: boolean
  /** The local channel runtime is enabled (LOCAL_CHAT_ENABLED is not 0/false). */
  localChatEnabled: boolean
  /** Parallel executing runs across different conversations (LOCAL_FIRST_RUN_CONCURRENCY, 1..64). */
  localFirstRunConcurrency: number
}

export class BootError extends Error {
  readonly code = 'EBOOT'
}

/** The Worker's own wake URL rules: a bare https origin, or the legacy full callback. */
function validatedWakeEnv(source: EnvSource): Record<string, string> {
  const baseUrl = string(source, 'WORKER_BASE_URL')
  const callbackUrl = string(source, 'WAKE_CALLBACK_URL')
  if (!baseUrl && !callbackUrl) return {}
  const resolved = resolveWakeCallbackUrl({ baseUrl, callbackUrl })
  if (!resolved.url) {
    throw new BootError(
      'WORKER_BASE_URL must be this service\'s public https origin (or WAKE_CALLBACK_URL must be https://<host>/v1/wake)',
    )
  }
  return { ...(baseUrl ? { WORKER_BASE_URL: baseUrl } : {}), ...(callbackUrl ? { WAKE_CALLBACK_URL: callbackUrl } : {}) }
}

function string(source: EnvSource, name: string): string {
  return String(source[name] ?? '').trim()
}

function optional(source: EnvSource, name: string): Record<string, string> {
  const value = string(source, name)
  return value ? { [name]: value } : {}
}

function boundedInteger(source: EnvSource, name: string, fallback: number, min: number, max: number): number {
  const raw = string(source, name)
  if (!raw) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BootError(`${name} must be an integer between ${min} and ${max}, got ${JSON.stringify(raw)}`)
  }
  return value
}

function validatedDashboardUrl(source: EnvSource): string {
  const raw = string(source, 'DASHBOARD_URL')
  if (!raw) return DEFAULT_DASHBOARD_URL
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('not http(s)')
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '' || parsed.username || parsed.password) {
      throw new Error('not an origin')
    }
    return parsed.origin
  } catch {
    throw new BootError(`DASHBOARD_URL must be an HTTP or HTTPS origin, got ${JSON.stringify(raw)}`)
  }
}

export function loadConfig(source: EnvSource = process.env): SelfHostConfig {
  const missing: string[] = []
  const mode = string(source, 'SELFHOST_MODE') || 'workspace'
  if (mode !== 'workspace' && mode !== 'standalone') {
    throw new BootError('SELFHOST_MODE must be workspace or standalone')
  }
  const standalone = mode === 'standalone'
  const localApiToken = string(source, 'LOCAL_API_TOKEN')
  if (localApiToken && !/^[\x21-\x7e]{32,256}$/.test(localApiToken)) {
    throw new BootError('LOCAL_API_TOKEN must contain 32 to 256 printable ASCII characters without spaces')
  }
  const integrationToken = standalone ? string(source, 'FIRMNGIN_WORKSPACE_API_TOKEN') : ''
  const businessToken = standalone ? string(source, 'FIRMNGIN_BUSINESS_TOKEN') : ''
  const approvalToken = string(source, 'LOCAL_APPROVAL_TOKEN')
  if (approvalToken && (!/^[\x21-\x7e]{32,256}$/.test(approvalToken) || approvalToken === localApiToken || approvalToken === integrationToken)) {
    throw new BootError('LOCAL_APPROVAL_TOKEN must be distinct and contain 32 to 256 printable ASCII characters without spaces')
  }
  // The local MCP endpoint works in both modes: it runs turns locally through
  // the channel intake and never calls the Firmngin backend.
  const mcpToken = string(source, 'MCP_TOKEN')
  if (mcpToken && (!/^[\x21-\x7e]{32,256}$/.test(mcpToken) || mcpToken === localApiToken || mcpToken === approvalToken || mcpToken === integrationToken)) {
    throw new BootError('MCP_TOKEN must be distinct and contain 32 to 256 printable ASCII characters without spaces')
  }
  let integration: SelfHostConfig['integration']
  let business: SelfHostConfig['business']
  if (integrationToken || businessToken) {
    if (!localApiToken) throw new BootError('Firmngin integration requires LOCAL_API_TOKEN')
    if (businessToken && (businessToken === localApiToken || businessToken === approvalToken)) {
      throw new BootError('Business credentials must be distinct from local API and approval tokens')
    }
    if (integrationToken && !approvalToken) {
      throw new BootError('Firmngin integration requires a separate LOCAL_APPROVAL_TOKEN (32 to 256 printable ASCII characters without spaces)')
    }
    const raw = string(source, 'FIRMNGIN_INTEGRATION_ORIGIN')
    try {
      const url = new URL(raw)
      if (url.protocol !== 'https:' || url.origin !== raw.replace(/\/$/, '')) throw new Error('invalid origin')
      if (integrationToken) integration = { origin: url.origin, token: integrationToken, approvalToken }
      if (businessToken) business = { origin: url.origin, token: businessToken }
    } catch {
      throw new BootError('FIRMNGIN_INTEGRATION_ORIGIN must be an HTTPS origin')
    }
  }
  const workerToken = string(source, 'WORKER_TOKEN')
  if (workerToken && [localApiToken, approvalToken].includes(workerToken)) throw new BootError('Use distinct local and worker credentials')
  if (!standalone && !workerToken) missing.push('WORKER_TOKEN')
  // PROVIDER_MODEL_API_KEY is the deployment's name for it; MODEL_API_KEY is the
  // legacy fallback the Worker itself still resolves (src/pi/stream-fn.ts).
  const modelApiKey = string(source, 'PROVIDER_MODEL_API_KEY') || string(source, 'MODEL_API_KEY')
  if (!modelApiKey) missing.push('PROVIDER_MODEL_API_KEY (or MODEL_API_KEY)')
  // The user-facing name is URL_SERVICES; the Worker's own binding keeps its
  // historical key (env.URL_BACKEND below) because that is the Cloudflare
  // deploy contract.
  const defaultUrlServices = 'https://api.firmngin.dev'
  const urlServices = standalone ? '' : string(source, 'URL_SERVICES') || defaultUrlServices
  if (missing.length) throw new BootError(`missing required environment: ${missing.join(', ')}`)
  const wakeEnv = standalone ? {} : validatedWakeEnv(source)
  const outbound = !standalone && !wakeEnv.WORKER_BASE_URL && !wakeEnv.WAKE_CALLBACK_URL

  if (!standalone) {
    try {
      const parsed = new URL(urlServices)
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('not http(s)')
    } catch {
      throw new BootError('URL_SERVICES must be an HTTP or HTTPS URL')
    }
  }

  const rawPort = string(source, 'PORT')
  const port = rawPort ? Number(rawPort) : DEFAULT_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BootError(`PORT must be a TCP port between 1 and 65535, got ${JSON.stringify(rawPort)}`)
  }
  // Only these two: the health check, the registration check and the CLI all
  // reach the process over 127.0.0.1, which a single-interface bind would refuse.
  const bindHost = string(source, 'BIND_HOST') || DEFAULT_BIND_HOST
  if (bindHost !== '127.0.0.1' && bindHost !== '0.0.0.0') {
    throw new BootError(`BIND_HOST must be 127.0.0.1 (this machine only) or 0.0.0.0 (every interface), got ${JSON.stringify(bindHost)}`)
  }

	  const rawBusyTimeout = string(source, 'SQLITE_BUSY_TIMEOUT_MS')
  const sqliteBusyTimeoutMs = rawBusyTimeout ? Number(rawBusyTimeout) : DEFAULT_BUSY_TIMEOUT_MS
  if (!Number.isInteger(sqliteBusyTimeoutMs) || sqliteBusyTimeoutMs < 0 || sqliteBusyTimeoutMs > 60_000) {
    throw new BootError(`SQLITE_BUSY_TIMEOUT_MS must be between 0 and 60000, got ${JSON.stringify(rawBusyTimeout)}`)
  }

  const servicesUrl = urlServices.replace(/\/+$/, '')
  const rawUiDir = string(source, 'UI_DIR')
  const uiDir = rawUiDir
    ? resolve(rawUiDir)
    : resolve(dirname(fileURLToPath(import.meta.url)), 'ui')
  const uiEnabled = string(source, 'UI_ENABLED').toLowerCase() !== 'false'
  const dashboardUrl = standalone ? '' : validatedDashboardUrl(source)
  const regionCode = string(source, 'REGION_CODE') || null
  const build = string(source, 'APP_BUILD')
  const analytics = {
    enabled: string(source, 'ANALYTICS_ENABLED').toLowerCase() !== 'false',
    sampleIntervalMs: boundedInteger(source, 'ANALYTICS_SAMPLE_INTERVAL_MS', DEFAULT_ANALYTICS_SAMPLE_INTERVAL_MS, MIN_ANALYTICS_SAMPLE_INTERVAL_MS, MAX_ANALYTICS_SAMPLE_INTERVAL_MS),
    retentionDays: boundedInteger(source, 'ANALYTICS_RETENTION_DAYS', DEFAULT_ANALYTICS_RETENTION_DAYS, MIN_ANALYTICS_RETENTION_DAYS, MAX_ANALYTICS_RETENTION_DAYS),
    maxBytes: boundedInteger(source, 'ANALYTICS_MAX_BYTES', DEFAULT_ANALYTICS_MAX_BYTES, MIN_ANALYTICS_MAX_BYTES, MAX_ANALYTICS_MAX_BYTES),
  }

  const dataDir = resolve(string(source, 'DATA_DIR') || DEFAULT_DATA_DIR)
  const rawFilesEnabled = string(source, 'AGENT_FILES_ENABLED').toLowerCase()
  const filesEnabled = rawFilesEnabled
    ? rawFilesEnabled === 'true' || rawFilesEnabled === '1'
    : true
  const rawFilesDir = string(source, 'AGENT_FILES_DIR')
  const filesDir = filesEnabled ? (rawFilesDir ? resolve(rawFilesDir) : resolve(dataDir, 'workspace')) : undefined
  const localChatEnabled = !['false', '0'].includes(string(source, 'LOCAL_CHAT_ENABLED').toLowerCase())
  const localFirst = string(source, 'LOCAL_FIRST').toLowerCase() === '1' || string(source, 'LOCAL_FIRST').toLowerCase() === 'true'
  if (localFirst && !localChatEnabled) {
    throw new BootError('LOCAL_FIRST=1 requires the local channel runtime: unset LOCAL_CHAT_ENABLED or set it to 1')
  }
  const localFirstRunConcurrency = boundedInteger(source, 'LOCAL_FIRST_RUN_CONCURRENCY', DEFAULT_LOCAL_FIRST_RUN_CONCURRENCY, MIN_LOCAL_FIRST_RUN_CONCURRENCY, MAX_LOCAL_FIRST_RUN_CONCURRENCY)

  return {
    localFirst,
    localChatEnabled,
    localFirstRunConcurrency,
    standalone,
    ...(localApiToken ? { localApiToken } : {}),
    ...(approvalToken ? { localApprovalToken: approvalToken } : {}),
    ...(mcpToken ? { mcpToken } : {}),
    ...(integration ? { integration } : {}),
    ...(business ? { business } : {}),
    ...(filesDir ? { filesDir } : {}),
    filesEnabled,
    dataDir,
    port,
    bindHost,
    version: { version: APP_VERSION, build },
    analytics,
    sqliteBusyTimeoutMs,
    // The chat UI settings stay in the process; none of them are Worker env.
    ui: {
      enabled: uiEnabled,
      dir: uiDir,
      dashboardUrl,
      regionCode,
      servicesUrl,
    },
    // The socket is the transport when no inbound URL was given, so the Worker's
    // own wake gate must treat that as configured (see index.ts:isWakeConfigured).
    ...(outbound ? { connector: { apiUrl: urlServices } } : { connector: null }),
    env: {
      PROVIDER_MODEL_API_KEY: modelApiKey,
      WORKER_TOKEN: standalone ? '' : workerToken,
      URL_BACKEND: urlServices,
      ...(outbound ? { WAKE_OUTBOUND: '1' } : {}),
      ...wakeEnv,
      ...(build ? { BUILD_SHA: build } : {}),
      ...optional(source, 'MODEL_PROVIDER'),
      ...optional(source, 'MODEL_BASE_URL'),
      ...optional(source, 'IMAGE_MODEL'),
      ...optional(source, 'MODEL_MAX_TOKENS'),
      ...optional(source, 'MAX_STEPS'),
      ...optional(source, 'LOG_LEVEL'),
      // Direct chat-app adapters (src/channel/): the bot token enables the
      // Discord adapter; the channel allowlist is optional.
      ...optional(source, 'DISCORD_BOT_TOKEN'),
      ...optional(source, 'DISCORD_CHANNEL_IDS'),
      // Optional OTLP/HTTP tracing (disabled unless the endpoint is a valid https URL).
      ...optional(source, 'OTEL_EXPORTER_OTLP_ENDPOINT'),
      ...optional(source, 'OTEL_SERVICE_NAME'),
      // Everything else the Worker reads from `env`, because a self-hosted
      // deployment must be able to set the same knobs a wrangler.toml sets:
      // the context ceiling, the lane capacities, the environment switch and
      // the subrequest budget.
      ...optional(source, 'TOOL_CONCURRENCY'),
      ...optional(source, 'STEERING_MODE'),
      ...optional(source, 'FOLLOWUP_MODE'),
      ...optional(source, 'CONTEXT_MAX_TOKENS'),
      ...optional(source, 'CODE_MODE_ENABLED'),
      ...optional(source, 'ENVIRONMENT'),
      ...optional(source, 'MAX_INTERACTIVE_TURNS'),
      ...optional(source, 'MAX_BACKGROUND_TURNS'),
      // No platform subrequest cap exists here, so the runtime is uncapped by
      // default: inheriting the Worker's Free floor of 50 cut self-hosted turns
      // short. Set SUBREQUEST_BUDGET to a number to impose one.
      SUBREQUEST_BUDGET: string(source, 'SUBREQUEST_BUDGET') || UNLIMITED_SUBREQUEST_BUDGET,
      ...(!standalone && string(source, 'ENVIRONMENT').toLowerCase() === 'development'
        ? optional(source, 'URL_BACKEND_DEV')
        : {}),
    },
  }
}
