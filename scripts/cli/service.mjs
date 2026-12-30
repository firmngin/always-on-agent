// Background service management: launchd (macOS) and systemd --user (Linux).
// Graceful SIGTERM only, up to 45s (the agent drains for 30s), never SIGKILL.

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { dim, fail, out } from './ui.mjs'
import {
  consoleUrl,
  isOurProcess,
  paths,
  platform,
  probeHealth,
  readVerifiedPid,
  setupIncomplete,
  sleep,
  terminatePid,
  waitForExit,
} from './runtime.mjs'

export const LABEL = 'dev.firmngin.fngin'
export const SYSTEMD_UNIT = 'fngin.service'
export const STOP_TIMEOUT_MS = 45_000

function run(cmd, args) {
  return spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

function nodeBinDir() {
  return dirname(process.execPath)
}

function servicePath() {
  const dir = nodeBinDir()
  return [dir, '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    .filter((entry, index, all) => all.indexOf(entry) === index)
    .join(':')
}

function xml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function shDouble(value) {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export function plistPath() {
  return join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
}

export function unitPath() {
  return join(homedir(), '.config', 'systemd', 'user', SYSTEMD_UNIT)
}

export function templatePath() {
  return platform() === 'darwin' ? plistPath() : unitPath()
}

/** What `fngin service` prints: the unit file plus where to put it. */
export function serviceTemplate() {
  const note = platform() === 'darwin'
    ? `<!-- Save to ~/Library/LaunchAgents/${LABEL}.plist, or run: fngin service install -->`
    : `# Save to ~/.config/systemd/user/${SYSTEMD_UNIT}, or run: fngin service install`
  return `${unitFile()}\n${note}`
}

function unitFile() {
  const p = paths()
  const launcher = p.launcher
  const appHome = p.appHome
  const pathValue = servicePath()
  if (platform() === 'darwin') {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(LABEL)}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(launcher)}</string><string>trigger</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ExitTimeOut</key><integer>45</integer>
  <key>WorkingDirectory</key><string>${xml(appHome)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${xml(pathValue)}</string>
    <key>HOME</key><string>${xml(homedir())}</string>
  </dict>
  <key>StandardOutPath</key><string>${xml(join(appHome, 'agent.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(appHome, 'agent.err.log'))}</string>
</dict></plist>`
  }
  const nodeBin = process.execPath
  return `[Unit]
Description=Always-On Agent (standalone)
After=network.target

[Service]
Type=simple
ExecStart=${shDouble(launcher)} trigger
Restart=on-failure
RestartSec=5
TimeoutStopSec=45
Environment="PATH=${pathValue}"
Environment="HOME=${homedir()}"
Environment="NODE_BIN=${nodeBin}"
WorkingDirectory=${appHome}

[Install]
WantedBy=default.target`
}

export function serviceInstalled() {
  return existsSync(templatePath())
}

function launchdLoaded() {
  return run('launchctl', ['print', `gui/${process.getuid()}/${LABEL}`]).status === 0
}

function systemdActive() {
  const r = run('systemctl', ['--user', 'is-active', SYSTEMD_UNIT])
  return r.status === 0 && String(r.stdout).trim() === 'active'
}

export function serviceActive() {
  return platform() === 'darwin' ? launchdLoaded() : systemdActive()
}

const target = () => `gui/${process.getuid()}/${LABEL}`
const detail = (result) => String(result.stderr || result.stdout || '').trim()

/** The service manager's own pid: agents older than agent.pid still have one. */
function servicePid() {
  const text = platform() === 'darwin'
    ? String(run('launchctl', ['print', target()]).stdout).match(/^\s*pid = (\d+)/m)?.[1]
    : String(run('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', SYSTEMD_UNIT]).stdout).trim()
  const pid = Number(text)
  return Number.isInteger(pid) && pid > 0 && isOurProcess(pid) ? pid : null
}

/** The running agent, from the pid file or, failing that, the service manager. */
export function agentPid() {
  return readVerifiedPid(paths().dataDir) ?? (serviceInstalled() ? servicePid() : null)
}

/**
 * SIGTERM first and wait for the drain, then unload. A bare `bootout` would let
 * launchd SIGKILL after the plist's ExitTimeOut, which is 5s in older files.
 */
async function stopService(timeoutMs) {
  const pid = agentPid()
  if (platform() === 'darwin') {
    if (pid !== null) {
      run('launchctl', ['kill', 'SIGTERM', target()])
      if (!await waitForExit(pid, timeoutMs)) return stillDraining(pid, timeoutMs)
    }
    run('launchctl', ['bootout', target()])
    // bootout can return before the job is gone, and bootstrap fails until it is.
    for (let i = 0; i < 50 && launchdLoaded(); i += 1) await sleep(200)
    return true
  }
  const result = run('systemctl', ['--user', 'stop', SYSTEMD_UNIT])
  if (result.status !== 0) {
    fail(`could not stop ${SYSTEMD_UNIT}`, detail(result))
    return false
  }
  return pid === null || await waitForExit(pid, timeoutMs) || stillDraining(pid, timeoutMs)
}

function stillDraining(pid, timeoutMs) {
  fail(`the agent (pid ${pid}) did not exit within ${Math.round(timeoutMs / 1000)}s`,
    'it may still be finishing a task; check `fngin logs` and try again')
  return false
}

/** Load and start the unit. Returns '' or what the service manager said. */
function launch() {
  const result = platform() === 'darwin'
    ? launchdLoaded()
      ? run('launchctl', ['kickstart', target()])
      : run('launchctl', ['bootstrap', `gui/${process.getuid()}`, templatePath()])
    : run('systemctl', ['--user', 'start', SYSTEMD_UNIT])
  return result.status === 0 ? '' : detail(result) || `exit ${result.status}`
}

/**
 * Wait for a healthy agent other than `oldPid`. The launch error is reported only
 * when nothing came up: KeepAlive may relaunch the job before we ask for it.
 */
async function awaitAgent(port, { oldPid = null, launchError = '', timeoutMs, done }) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const health = await probeHealth(port)
    if (health.state === 'ours') {
      const pid = agentPid()
      if (pid !== null && pid !== oldPid) {
        out(`${done} at ${consoleUrl(port)}`)
        return true
      }
    }
    if (health.state === 'foreign') {
      fail(health.detail, `change PORT in ${paths().envFile} or stop the other application`)
      return false
    }
    await sleep(250)
  }
  fail(`the agent is not healthy on port ${port}`, launchError || 'run `fngin logs` to see why')
  return false
}

export async function serviceInstall({ force = false } = {}) {
  const { port } = paths()
  // KeepAlive would restart a refused start every few seconds, for ever.
  if (setupIncomplete()) {
    fail('setup is incomplete', 'run `fngin login` first')
    return 1
  }
  const file = templatePath()
  const content = `${unitFile()}\n`
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : null
  if (existing !== null && existing !== content && !force) {
    fail(`a different service file already exists at ${file}`, 're-run with --force to overwrite it')
    return 1
  }
  const active = serviceActive()
  if (!active && (agentPid() !== null || (await probeHealth(port)).state === 'ours')) {
    fail('the agent is already running outside the service', 'run `fngin stop` first')
    return 1
  }
  if (existing === content && active) {
    out(`service is already installed at ${file}`)
    return 0
  }
  if (active && !await stopService(STOP_TIMEOUT_MS)) return 1
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, { mode: 0o644 })
  chmodSync(file, 0o644)
  if (platform() !== 'darwin') {
    run('systemctl', ['--user', 'daemon-reload'])
    const enabled = run('systemctl', ['--user', 'enable', SYSTEMD_UNIT])
    if (enabled.status !== 0) {
      fail(`could not enable ${SYSTEMD_UNIT}`, detail(enabled))
      return 1
    }
  }
  out(`installed ${file}`)
  const launchError = launch()
  return await awaitAgent(port, { launchError, timeoutMs: STOP_TIMEOUT_MS, done: 'agent is running' }) ? 0 : 1
}

export async function serviceUninstall() {
  const file = templatePath()
  if (!existsSync(file)) {
    out(`service is not installed (${file} does not exist)`)
    return 0
  }
  if (serviceActive() && !await stopService(STOP_TIMEOUT_MS)) return 1
  if (platform() !== 'darwin') run('systemctl', ['--user', 'disable', SYSTEMD_UNIT])
  rmSync(file, { force: true })
  if (platform() !== 'darwin') run('systemctl', ['--user', 'daemon-reload'])
  out(`removed ${file}`)
  return 0
}

export function serviceStatus() {
  const installed = serviceInstalled()
  out(`file=${templatePath()}`)
  out(`installed=${installed ? 'yes' : 'no'}`)
  out(`active=${installed && serviceActive() ? 'yes' : 'no'}`)
  return 0
}

/** Start the installed service. Returns the exit code. */
export async function managedStart({ port, timeoutMs = STOP_TIMEOUT_MS } = {}) {
  const health = await probeHealth(port)
  if (health.state === 'ours' || agentPid() !== null) {
    out(`agent is already running at ${consoleUrl(port)}`)
    return 0
  }
  if (health.state === 'foreign') {
    fail(health.detail, `change PORT in ${paths().envFile} or stop the other application`)
    return 1
  }
  const launchError = launch()
  return await awaitAgent(port, { launchError, timeoutMs, done: 'agent is running' }) ? 0 : 1
}

/** Stop the service, or a verified manual process. Returns the exit code. */
export async function stopAgent({ port, timeoutMs = STOP_TIMEOUT_MS } = {}) {
  if (serviceInstalled() && serviceActive()) {
    if (!await stopService(timeoutMs)) return 1
    out('agent stopped')
    return 0
  }
  const pid = agentPid()
  if (pid === null) {
    if ((await probeHealth(port)).state === 'ours') {
      fail('the agent is running, but its process could not be identified', 'stop it where it was started (Ctrl+C, or docker compose stop)')
      return 1
    }
    out('agent is not running')
    return 0
  }
  if (!await terminatePid(pid, timeoutMs)) {
    stillDraining(pid, timeoutMs)
    return 1
  }
  out(`agent stopped (pid ${pid})`)
  return 0
}

export async function managedRestart({ port, timeoutMs = STOP_TIMEOUT_MS } = {}) {
  const oldPid = agentPid()
  if (!serviceInstalled()) {
    if (oldPid === null) {
      fail('agent is not running', 'start it with `fngin start`')
      return 1
    }
    const code = await stopAgent({ port, timeoutMs })
    if (code === 0) out(dim('it was running in a terminal, so start it again with `fngin start`'))
    return code
  }
  if (oldPid !== null) {
    // launchd relaunches the job itself, so it must not be unloaded here.
    if (platform() === 'darwin' && launchdLoaded() && servicePid() === oldPid) {
      run('launchctl', ['kill', 'SIGTERM', target()])
      if (!await waitForExit(oldPid, timeoutMs)) {
        stillDraining(oldPid, timeoutMs)
        return 1
      }
    } else if (await stopAgent({ port, timeoutMs }) !== 0) return 1
  }
  const launchError = launch()
  return await awaitAgent(port, { oldPid, launchError, timeoutMs, done: 'agent restarted' }) ? 0 : 1
}
