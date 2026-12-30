// Account and .env handling: login, logout, token fallback, status panel.

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { createPalette, dim, fail, header, out, rows } from './ui.mjs'
import { consoleUrl, installedVersion, modelKeySet, paths, probeHealth, setupIncomplete, versionLabel } from './runtime.mjs'
import { agentPid, serviceActive, serviceInstalled } from './service.mjs'

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

/** Update .env atomically, preserving comments; null removes (sets empty). */
export function updateEnv(file, updates) {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : []
  const remaining = new Map(Object.entries(updates))
  const result = lines.map((line) => {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)
    if (!match || !remaining.has(match[1])) return line
    const value = remaining.get(match[1])
    remaining.delete(match[1])
    return value === null ? `${match[1]}=` : `${match[1]}=${value}`
  })
  while (result.length && result[result.length - 1] === '') result.pop()
  for (const [key, value] of remaining) {
    result.push(value === null ? `${key}=` : `${key}=${value}`)
  }
  const tmp = join(dirname(file), `.env.${process.pid}.tmp`)
  writeFileSync(tmp, `${result.join('\n')}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, file)
}

/**
 * One reader for the whole command: a second readline interface on stdin would
 * lose the lines the first one had already buffered from a pipe.
 */
function openPrompts() {
  const input = createInterface({ input: process.stdin, terminal: false })
  const lines = input[Symbol.asyncIterator]()
  const next = async () => (await lines.next()).value ?? ''
  const echo = (mode) => spawnSync('stty', [mode], { stdio: 'inherit' })
  return {
    line(question) {
      process.stderr.write(question)
      return next()
    },
    async secret(question) {
      process.stderr.write(question)
      if (!process.stdin.isTTY) return next()
      const interrupted = () => { echo('echo'); process.exit(130) }
      process.once('SIGINT', interrupted)
      echo('-echo')
      try {
        return await next()
      } finally {
        process.off('SIGINT', interrupted)
        echo('echo')
        process.stderr.write('\n')
      }
    },
    close: () => input.close(),
  }
}

function readStdin() {
  return readFileSync(0, 'utf8').trim()
}

export async function cmdLogin(args) {
  const p = paths()
  let firmnginOnly = false
  let providerArg = ''
  let apiKeyStdin = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--firmngin') firmnginOnly = true
    else if (arg === '--provider') { providerArg = args[++i] ?? '' }
    else if (arg === '--api-key-stdin') apiKeyStdin = true
    else {
      fail(`unknown login option: ${arg}`, 'run `fngin login --help`')
      return 1
    }
  }
  if (!firmnginOnly && !apiKeyStdin) {
    const result = spawnSync(process.execPath, [join(p.installDir, 'scripts', 'login.mjs'), p.envFile, 'https://firmngin.dev'], {
      stdio: 'inherit',
      env: process.env,
    })
    return result.status ?? 1
  }
  if (apiKeyStdin) {
    const key = readStdin()
    if (!key) {
      fail('empty API key on stdin')
      return 1
    }
    const provider = providerArg || process.env.MODEL_PROVIDER || 'openrouter'
    updateEnv(p.envFile, {
      MODEL_PROVIDER: shQuote(provider),
      PROVIDER_MODEL_API_KEY: shQuote(key),
    })
    out(`saved ${provider} credentials to ${p.envFile}`)
    return 0
  }
  const prompts = openPrompts()
  try {
    const currentOrigin = process.env.FIRMNGIN_INTEGRATION_ORIGIN || 'https://api.firmngin.dev'
    const origin = await prompts.line(`Firmngin API origin [${currentOrigin}]: `) || currentOrigin
    const wsToken = await prompts.secret('Firmngin workspace API token (hidden, optional): ')
    const bizToken = await prompts.secret('Firmngin business:read token (hidden, optional): ')
    const updates = { FIRMNGIN_INTEGRATION_ORIGIN: shQuote(origin) }
    if (wsToken) updates.FIRMNGIN_WORKSPACE_API_TOKEN = shQuote(wsToken)
    if (bizToken) updates.FIRMNGIN_BUSINESS_TOKEN = shQuote(bizToken)
    updateEnv(p.envFile, updates)
    out(`saved Firmngin integration settings to ${p.envFile}`)
  } finally {
    prompts.close()
  }
  return 0
}

export function cmdLogout(args) {
  const p = paths()
  let firmnginOnly = false
  for (const arg of args) {
    if (arg === '--firmngin') firmnginOnly = true
    else {
      fail(`unknown logout option: ${arg}`, 'run `fngin logout --help`')
      return 1
    }
  }
  if (firmnginOnly) {
    updateEnv(p.envFile, {
      FIRMNGIN_WORKSPACE_API_TOKEN: null,
      FIRMNGIN_BUSINESS_TOKEN: null,
    })
    out('cleared Firmngin integration tokens (local chats, workspace files, and provider key kept)')
  } else {
    updateEnv(p.envFile, {
      SELFHOST_MODE: 'standalone',
      WORKER_TOKEN: null,
      PROVIDER_MODEL_API_KEY: null,
      MODEL_API_KEY: null,
      FIRMNGIN_WORKSPACE_API_TOKEN: null,
      FIRMNGIN_BUSINESS_TOKEN: null,
    })
    out('logged out locally (cleared provider and Worker credentials; local chats and workspace files kept)')
  }
  return 0
}

export function cmdToken(args) {
  const p = paths()
  const approval = args.includes('--approval')
  for (const arg of args) {
    if (arg !== '--approval') {
      fail(`unknown token option: ${arg}`, 'run `fngin token --help`')
      return 1
    }
  }
  const envValue = approval
    ? String(process.env.LOCAL_APPROVAL_TOKEN || '').trim()
    : String(process.env.LOCAL_API_TOKEN || '').trim()
  if (envValue) {
    process.stdout.write(`${envValue}\n`)
    return 0
  }
  const file = join(p.dataDir, approval ? 'local-approval.token' : 'local-api.token')
  try {
    const value = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
    if (value) {
      process.stdout.write(`${value}\n`)
      return 0
    }
  } catch {
    // fall through to the error
  }
  fail(
    `${approval ? 'LOCAL_APPROVAL_TOKEN' : 'LOCAL_API_TOKEN'} is not set in ${p.envFile} and ${file} does not exist`,
    `run \`fngin login\`, or start the agent once to generate ${file}`,
  )
  return 1
}

export function cmdEnv() {
  out(paths().envFile)
  return 0
}

export function cmdWorkspace() {
  const p = paths()
  out(String(process.env.AGENT_FILES_DIR || p.workspaceDir))
  return 0
}

export async function statusData() {
  const p = paths()
  const health = await probeHealth(p.port)
  const pid = agentPid()
  const mode = String(process.env.SELFHOST_MODE || 'workspace')
  const provider = String(process.env.MODEL_PROVIDER || 'openrouter')
  const modelKey = modelKeySet() ? 'set' : 'missing (run "fngin login")'
  const workerToken = mode === 'standalone' ? '' : (String(process.env.WORKER_TOKEN || '').trim() ? 'configured' : 'missing (run "fngin login")')
  let server
  if (health.state === 'ours') server = `running (${consoleUrl(p.port)})`
  else if (health.state === 'foreign') server = `port ${p.port} is in use by another application`
  else server = `stopped (port ${p.port})`
  return {
    install_dir: p.installDir,
    data_dir: process.env.DATA_DIR || p.dataDir,
    workspace_dir: String(process.env.AGENT_FILES_DIR || p.workspaceDir),
    env_file: p.envFile,
    provider,
    model_key: modelKey,
    mode,
    ...(mode === 'standalone' ? {} : { worker_token: workerToken }),
    port: String(p.port),
    pid: pid === null ? '' : String(pid),
    server,
    server_state: health.state === 'ours' ? 'running' : health.state === 'foreign' ? 'foreign' : 'stopped',
    version: installedVersion(p.installDir),
    commit: versionLabel(p.installDir).includes('(') ? versionLabel(p.installDir).match(/\(([^)]+)\)/)?.[1] ?? '' : '',
    service: serviceInstalled() ? (serviceActive() ? 'active' : 'installed') : 'not-installed',
  }
}

export async function cmdStatus(args) {
  const p = paths()
  let asJson = false
  for (const arg of args) {
    if (arg === '--json') asJson = true
    else {
      fail(`unknown status option: ${arg}`, 'run `fngin status --help`')
      return 1
    }
  }
  const data = await statusData()
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    return 0
  }
  if (!process.stdout.isTTY) {
    for (const [key, value] of Object.entries(data)) {
      if (key === 'server_state' || key === 'commit' || key === 'port' || key === 'pid' || key === 'service') continue
      process.stdout.write(`${key}=${value}\n`)
    }
    return 0
  }
  const palette = createPalette()
  header('fngin', versionLabel(p.installDir))
  const serviceLabel = data.service === 'active' ? palette.green('active') : data.service === 'installed' ? 'installed (stopped)' : 'not installed'
  rows([
    { label: 'Install', value: p.installDir },
    { label: 'Data', value: data.data_dir },
    { label: 'Workspace', value: data.workspace_dir },
    { label: 'Env file', value: p.envFile },
    { label: 'Provider', value: data.provider },
    { label: 'Model key', value: data.model_key, mark: modelKeySet() ? 'ok' : 'warn' },
    { label: 'Mode', value: data.mode },
    { label: 'Service', value: serviceLabel },
    {
      label: 'Agent',
      value: data.server,
      mark: data.server_state === 'running' ? 'ok' : data.server_state === 'foreign' ? 'fail' : 'warn',
    },
    ...(data.pid ? [{ label: 'Pid', value: data.pid }] : []),
  ])
  if (setupIncomplete()) {
    out('')
    out(dim('Next: run `fngin login` to finish setup.'))
  } else if (data.server_state === 'running') {
    out('')
    out(dim('`fngin open` console · `fngin logs -f` logs · `fngin restart` · `fngin stop`'))
  }
  return 0
}
