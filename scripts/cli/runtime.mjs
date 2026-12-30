// Runtime inspection: health probe, pid file + ps verification, wait helpers,
// installed version/commit. Pure Node, no dependencies.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const HEALTH_VERSION_PREFIX = 'firmngin-data-agent-worker/'
export const DEFAULT_PORT = 8787

export function paths() {
  const env = process.env
  const installDir = env.INSTALL_DIR || ''
  const dataDir = env.DATA_DIR || ''
  const appHome = env.APP_HOME || (dataDir ? join(dataDir, '..') : '')
  return {
    installDir,
    dataDir,
    appHome,
    envFile: env.ENV_FILE || (appHome ? join(appHome, '.env') : ''),
    binDir: env.BIN_DIR || '',
    workspaceDir: env.WORKSPACE_DIR || (dataDir ? join(dataDir, 'workspace') : ''),
    repoUrl: env.REPO_URL || 'https://github.com/firmngin/always-on-agent.git',
    gitRef: env.GIT_REF || 'main',
    installUrl: env.INSTALL_URL || '',
    port: parsePort(env.PORT),
    launcher: join(env.BIN_DIR || '', 'fngin'),
  }
}

export function parsePort(raw) {
  const value = Number(String(raw ?? '').trim())
  return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : DEFAULT_PORT
}

export function platform() {
  const forced = String(process.env.FNGIN_PLATFORM || '').trim().toLowerCase()
  if (forced === 'darwin' || forced === 'macos' || forced === 'mac') return 'darwin'
  if (forced === 'linux') return 'linux'
  return process.platform === 'darwin' ? 'darwin' : 'linux'
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * GET / with accept: application/json. Returns:
 *   { state: 'ours', version, build, body }
 *   { state: 'foreign', detail }  (something answered, not our agent)
 *   { state: 'down', detail }
 */
export async function probeHealth(port, timeoutMs = 1500) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    let body = null
    try {
      body = JSON.parse(text)
    } catch {
      return { state: 'foreign', detail: `port ${port} answered HTTP ${response.status} with non-JSON content` }
    }
    if (body && body.ok === true && typeof body.version === 'string' && body.version.startsWith(HEALTH_VERSION_PREFIX)) {
      return { state: 'ours', version: body.version.slice(HEALTH_VERSION_PREFIX.length), build: body.build || '', body }
    }
    return { state: 'foreign', detail: `port ${port} answered with a different application's response` }
  } catch (error) {
    const code = error?.cause?.code || error?.code || ''
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return { state: 'down', detail: 'no service is listening' }
    }
    return { state: 'down', detail: error instanceof Error ? error.message : String(error) }
  }
}

/** Reads <DATA_DIR>/agent.pid, verifies via `ps` that it is our main.ts. */
export function readVerifiedPid(dataDir) {
  const raw = readPidFile(dataDir)
  if (raw === null) return null
  return isOurProcess(raw) ? raw : null
}

export function readPidFile(dataDir) {
  if (!dataDir) return null
  const file = join(dataDir, 'agent.pid')
  try {
    if (!existsSync(file)) return null
    const value = Number(readFileSync(file, 'utf8').trim())
    return Number.isInteger(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

export function isOurProcess(pid) {
  let args = ''
  try {
    args = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return false
  }
  if (!args) return false
  return /agent-selfhost[\\/]src[\\/]main\.ts/.test(args)
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid) || !isOurProcess(pid)) return true
    await sleep(200)
  }
  return !pidAlive(pid)
}

/** SIGTERM only; never SIGKILL. Waits up to timeoutMs for the pid to exit. */
export async function terminatePid(pid, timeoutMs) {
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    if (error?.code === 'ESRCH') return true
    throw error
  }
  return waitForExit(pid, timeoutMs)
}

export function installedVersion(installDir) {
  for (const file of [join(installDir, 'package.json'), join(installDir, 'packages', 'agent-selfhost', 'package.json')]) {
    try {
      if (existsSync(file)) {
        const pkg = JSON.parse(readFileSync(file, 'utf8'))
        if (typeof pkg.version === 'string' && pkg.version) return pkg.version
      }
    } catch {
      // keep looking
    }
  }
  return ''
}

export function installedCommit(installDir) {
  try {
    const file = join(installDir, 'installed-commit')
    if (!existsSync(file)) return ''
    return readFileSync(file, 'utf8').trim().split(/\s+/)[0] || ''
  } catch {
    return ''
  }
}

export function envFileMode(envFile) {
  try {
    if (!existsSync(envFile)) return null
    return statSync(envFile).mode & 0o777
  } catch {
    return null
  }
}

export function modelKeySet(env = process.env) {
  return Boolean(String(env.PROVIDER_MODEL_API_KEY || '').trim() || String(env.MODEL_API_KEY || '').trim())
}

export function setupIncomplete(env = process.env) {
  if (!modelKeySet(env)) return true
  if (String(env.SELFHOST_MODE || 'workspace') !== 'standalone' && !String(env.WORKER_TOKEN || '').trim()) return true
  return false
}

export function consoleUrl(port) {
  return `http://localhost:${port}/local/chats`
}

export function versionLabel(installDir) {
  const version = installedVersion(installDir)
  const commit = installedCommit(installDir)
  return commit ? `${version} (${commit})` : version
}
