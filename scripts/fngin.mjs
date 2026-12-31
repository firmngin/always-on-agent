#!/usr/bin/env node
// fngin CLI: dispatch only. Everything else lives in scripts/cli/*.mjs.
// Exit code 42 tells the sh launcher to exec the foreground agent.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { cmdDoctor } from './cli/doctor.mjs'
import { cmdEnv, cmdLogin, cmdLogout, cmdStatus, cmdToken, cmdWorkspace } from './cli/account.mjs'
import { cmdUpdate } from './cli/update.mjs'
import {
  agentPid,
  managedRestart,
  managedStart,
  serviceInstall,
  serviceInstalled,
  serviceStatus,
  serviceTemplate,
  serviceUninstall,
  stopAgent,
} from './cli/service.mjs'
import {
  consoleUrl,
  paths,
  platform,
  probeHealth,
  setupIncomplete,
  versionLabel,
} from './cli/runtime.mjs'
import { closeMatch, commandHelp, dim, fail, helpText, out, withSpinner } from './cli/ui.mjs'

export const FOREGROUND_EXIT = 42

const COMMANDS = [
  'login', 'logout', 'update', 'trigger', 'start', 'stop', 'restart', 'logs',
  'status', 'doctor', 'open', 'token', 'env', 'workspace', 'service', 'version', 'help',
]

function foregroundOrError() {
  if (setupIncomplete()) {
    fail('setup is incomplete', 'run `fngin login` first')
    return 1
  }
  return FOREGROUND_EXIT
}

async function runningState(port) {
  const health = await probeHealth(port)
  const pid = agentPid()
  if (health.state === 'ours') return { running: true, health, pid }
  if (pid !== null) return { running: true, health, pid }
  return { running: false, health, pid }
}

async function cmdTrigger() {
  const p = paths()
  const state = await runningState(p.port)
  if (state.running) {
    fail(
      `the agent is already running at ${consoleUrl(p.port)}${state.pid ? ` (pid ${state.pid})` : ''}`,
      '`fngin restart` to apply changes, `fngin stop` to stop it, `fngin logs` to watch it',
    )
    return 1
  }
  if (state.health.state === 'foreign') {
    fail(state.health.detail, `change PORT in ${p.envFile} or stop the other application`)
    return 1
  }
  return foregroundOrError()
}

async function cmdBare() {
  const p = paths()
  const state = await runningState(p.port)
  if (state.running) return cmdStatus([])
  if (state.health.state === 'foreign') {
    fail(state.health.detail, `change PORT in ${p.envFile} or stop the other application`)
    return 1
  }
  return foregroundOrError()
}

async function cmdStart() {
  const p = paths()
  if (serviceInstalled()) {
    if (setupIncomplete()) return foregroundOrError()
    return managedStart({ port: p.port })
  }
  const state = await runningState(p.port)
  if (state.running) {
    if (state.health.state === 'ours') out(`agent is already running at ${consoleUrl(p.port)}`)
    else out(`agent is already running (pid ${state.pid})`)
    return 0
  }
  if (state.health.state === 'foreign') {
    fail(state.health.detail, `change PORT in ${p.envFile} or stop the other application`)
    return 1
  }
  return foregroundOrError()
}

async function cmdStop() {
  return withSpinner('Stopping agent', () => stopAgent({ port: paths().port }))
}

async function cmdRestart() {
  return withSpinner('Restarting agent', () => managedRestart({ port: paths().port }))
}

function cmdLogs(args) {
  const p = paths()
  const follow = args.includes('-f')
  let lines = 50
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '-f') continue
    if (arg === '-n') {
      lines = Number(args[++i])
      if (!Number.isInteger(lines) || lines < 0) {
        fail('-n expects a number of lines', 'run `fngin logs --help`')
        return 1
      }
      continue
    }
    fail(`unknown logs option: ${arg}`, 'run `fngin logs --help`')
    return 1
  }
  if (platform() === 'linux') {
    const journalArgs = ['--user', '-u', 'fngin', '-n', String(lines), ...(follow ? ['-f'] : [])]
    const result = spawnSync('journalctl', journalArgs, { stdio: 'inherit' })
    if (result.error) {
      fail('journalctl was not found', 'this Linux system may use a different service manager')
      return 1
    }
    return result.status ?? 1
  }
  const logFile = join(p.appHome, 'agent.log')
  const errFile = join(p.appHome, 'agent.err.log')
  if (follow) {
    if (!existsSync(logFile) && !existsSync(errFile)) {
      fail(`no log files in ${p.appHome}`, 'start the service with `fngin start` first')
      return 1
    }
    const files = [logFile, errFile].filter((file) => existsSync(file))
    const result = spawnSync('tail', ['-n', String(lines), '-f', ...files], { stdio: 'inherit' })
    return result.status ?? 0
  }
  if (!existsSync(logFile) && !existsSync(errFile)) {
    fail(`no log files in ${p.appHome}`, 'start the service with `fngin start` first')
    return 1
  }
  if (existsSync(logFile)) {
    const result = spawnSync('tail', ['-n', String(lines), logFile], { stdio: 'inherit' })
    if (result.status !== 0) return result.status ?? 1
  }
  if (existsSync(errFile)) {
    const result = spawnSync('tail', ['-n', String(lines), errFile], { stdio: 'inherit' })
    if (result.status !== 0) return result.status ?? 1
  }
  return 0
}

async function cmdOpen() {
  const p = paths()
  if ((await probeHealth(p.port)).state !== 'ours') {
    fail(`the agent is not running on port ${p.port}`, 'start it with `fngin start`')
    return 1
  }
  const url = consoleUrl(p.port)
  const opener = platform() === 'darwin' ? 'open' : 'xdg-open'
  spawnSync(opener, [url], { stdio: 'ignore' })
  out(url)
  if (process.stdout.isTTY) out(dim('the console asks for a token: `fngin token`'))
  return 0
}

function cmdVersion() {
  const p = paths()
  out(`fngin ${versionLabel(p.installDir)}`)
  return 0
}

function cmdService(args) {
  const sub = args[0] ?? ''
  const rest = args.slice(1)
  if (sub === '' || sub === '--help' || sub === '-h') {
    if (sub === '') {
      out(serviceTemplate())
      return 0
    }
    out(commandHelp('service'))
    return 0
  }
  if (sub === 'install') {
    const force = rest.includes('--force')
    for (const arg of rest) {
      if (arg !== '--force') {
        fail(`unknown service install option: ${arg}`, 'run `fngin service --help`')
        return 1
      }
    }
    return serviceInstall({ force })
  }
  if (sub === 'uninstall') return serviceUninstall()
  if (sub === 'status') return serviceStatus()
  fail(`unknown service command: ${sub}`, 'run `fngin service --help`')
  return 1
}

function wantsHelp(args) {
  return args.includes('--help') || args.includes('-h')
}

async function main(argv) {
  const [rawCommand, ...args] = argv
  if (rawCommand === undefined) {
    return cmdBare()
  }
  if (rawCommand === 'help') {
    out(args[0] ? commandHelp(args[0]) : helpText())
    return 0
  }
  if (rawCommand === '--help' || rawCommand === '-h') {
    out(helpText())
    return 0
  }
  if (rawCommand === '--version' || rawCommand === '-v' || rawCommand === 'version') {
    return cmdVersion()
  }
  if (!COMMANDS.includes(rawCommand)) {
    const suggestion = closeMatch(rawCommand, COMMANDS)
    fail(`unknown command: ${rawCommand}`, suggestion ? `did you mean \`fngin ${suggestion}\`? run \`fngin help\`` : 'run `fngin help` for the command list')
    return 1
  }
  if (wantsHelp(args) && rawCommand !== 'service') {
    out(commandHelp(rawCommand))
    return 0
  }
  switch (rawCommand) {
    case 'trigger': return cmdTrigger()
    case 'start': return cmdStart()
    case 'stop': return cmdStop()
    case 'restart': return cmdRestart()
    case 'logs': return cmdLogs(args)
    case 'status': return cmdStatus(args)
    case 'doctor': return cmdDoctor()
    case 'open': return cmdOpen()
    case 'login': return cmdLogin(args)
    case 'logout': return cmdLogout(args)
    case 'token': return cmdToken(args)
    case 'env': return cmdEnv()
    case 'workspace': return cmdWorkspace()
    case 'service': return cmdService(args)
    case 'update': return cmdUpdate(args)
    default: {
      fail(`unknown command: ${rawCommand}`, 'run `fngin help`')
      return 1
    }
  }
}

main(process.argv.slice(2))
  .then((code) => {
    process.exit(code)
  })
  .catch((error) => {
    fail(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
