import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'

const REPO = resolve(import.meta.dirname, '..', '..', '..')
const HEARTBEAT = `setInterval(() => {}, 60_000)\n`

let home = ''
let launcher = ''
let installDir = ''
let dataDir = ''
let envFile = ''
let port = 19000 + Math.floor(Math.random() * 1000)

interface RunResult {
  status: number | null
  stdout: string
  stderr: string
}

function run(args: string[], env: Record<string, string> = {}, options: { timeout?: number } = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(launcher, args, {
      env: { ...process.env, PATH: process.env.PATH, HOME: home, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    const timer = setTimeout(() => { child.kill('SIGKILL') }, options.timeout ?? 30_000)
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (status) => { clearTimeout(timer); resolvePromise({ status, stdout, stderr }) })
  })
}

function setEnv(updates: Record<string, string>) {
  const lines = readFileSync(envFile, 'utf8').split('\n')
  const seen = new Set()
  const out = lines.map((line) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)
    if (!m || !(m[1] in updates)) return line
    seen.add(m[1])
    return `${m[1]}=${updates[m[1]]}`
  })
  for (const [k, v] of Object.entries(updates)) if (!seen.has(k)) out.push(`${k}=${v}`)
  writeFileSync(envFile, out.join('\n'), { mode: 0o600 })
}

function nextPort() {
  port += 1
  return port
}

interface PortListener {
  port: number
  close(): Promise<void>
}

function listen(server: ReturnType<typeof createServer>): Promise<PortListener> {
  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const bound = typeof address === 'object' && address ? address.port : 0
      resolvePromise({
        port: bound,
        close: () => new Promise<void>((r) => server.close(() => r())),
      })
    })
  })
}

function fakeHealth(version = 'firmngin-data-agent-worker/2.8.0'): Promise<PortListener> {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, version }))
      return
    }
    res.writeHead(404).end()
  })
  return listen(server)
}

function foreignServer(): Promise<PortListener> {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<h1>not our agent</h1>')
  })
  return listen(server)
}

before(() => {
  home = mkdtempSync(join(tmpdir(), 'fngin cli test-'))
  launcher = join(home, '.local', 'bin', 'fngin')
  installDir = join(home, '.local', 'share', 'always-on-agent')
  dataDir = join(home, '.always-on-agent', 'data')
  envFile = join(home, '.always-on-agent', '.env')
  const result = spawnSync('sh', [
    join(REPO, 'scripts', 'install.sh'),
    '--from', REPO,
    '--no-deps',
    '--install-dir', installDir,
    '--data-dir', dataDir,
    '--bin-dir', join(home, '.local', 'bin'),
    '--port', String(port),
  ], {
    env: {
      ...process.env,
      HOME: home,
      ALWAYS_ON_UI_ARCHIVE_URL: 'file:///nonexistent/ui.tar.gz',
    },
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /Next steps:/)
  setEnv({ PROVIDER_MODEL_API_KEY: "'sk-test-key'" })
})

after(() => {
  rmSync(home, { recursive: true, force: true })
})

test('install works in a HOME with a space and records the commit', async () => {
  assert.match(home, / /)
  assert.match(readFileSync(join(installDir, 'installed-commit'), 'utf8'), /^[0-9a-f]{7,}/)
  const version = await run(['version'])
  assert.equal(version.status, 0, version.stderr)
  assert.match(version.stdout, /^fngin 2\.8\.0 \([0-9a-f]{7,}\)/)
})

test('bare fngin against a healthy agent prints status and exits 0', async () => {
  const health = await fakeHealth()
  try {
    setEnv({ PORT: String(health.port) })
    const result = await run([])
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stderr + result.stdout, /already in use/)
    assert.match(result.stdout, /^server=running/m)
  } finally {
    await health.close()
  }
})

test('trigger exits 1 with a friendly message when the agent is running', async () => {
  const health = await fakeHealth()
  try {
    setEnv({ PORT: String(health.port) })
    const result = await run(['trigger'])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /error: .*already running/)
    assert.match(result.stderr, /hint: .*fngin restart/)
  } finally {
    await health.close()
  }
})

test('a foreign app on the port is reported as foreign, not ours', async () => {
  const foreign = await foreignServer()
  try {
    setEnv({ PORT: String(foreign.port) })
    const result = await run(['trigger'])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /error: port \d+ answered .*(different application|non-JSON)/)
    const status = await run(['status'])
    assert.match(status.stdout, /server=port \d+ is in use by another application/)
  } finally {
    await foreign.close()
  }
})

test('non-TTY status prints key=value lines; --json prints JSON', async () => {
  setEnv({ PORT: String(nextPort()) })
  const plain = await run(['status'])
  assert.equal(plain.status, 0, plain.stderr)
  assert.match(plain.stdout, /^install_dir=/m)
  assert.match(plain.stdout, /^data_dir=/m)
  assert.match(plain.stdout, /^provider=/m)
  assert.match(plain.stdout, /^server=/m)
  const json = await run(['status', '--json'])
  const parsed = JSON.parse(json.stdout)
  assert.equal(parsed.server_state, 'stopped')
})

test('token falls back to DATA_DIR files and exits 1 rather than printing empty', async () => {
  setEnv({ PORT: String(nextPort()), LOCAL_API_TOKEN: '', LOCAL_APPROVAL_TOKEN: '' })
  const missing = await run(['token'])
  assert.equal(missing.status, 1)
  assert.equal(missing.stdout, '')
  assert.match(missing.stderr, /error: LOCAL_API_TOKEN/)
  writeFileSync(join(dataDir, 'local-api.token'), 'fallback-token\n', { mode: 0o600 })
  writeFileSync(join(dataDir, 'local-approval.token'), 'approval-token\n', { mode: 0o600 })
  const token = await run(['token'])
  assert.equal(token.status, 0, token.stderr)
  assert.equal(token.stdout, 'fallback-token\n')
  const approval = await run(['token', '--approval'])
  assert.equal(approval.stdout, 'approval-token\n')
})

test('.env values with spaces, quotes and $ survive sh sourcing', async () => {
  const tricky = `/tmp/agent files/it's$HOME`
  setEnv({ AGENT_FILES_DIR: `'${tricky.replaceAll("'", "'\\''")}'` })
  const result = await run(['workspace'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `${tricky}\n`)
  setEnv({ AGENT_FILES_DIR: `'${tricky.replaceAll("'", "'\\''")}'` })
})

test('unknown command errors on stderr and suggests a close match', async () => {
  const result = await run(['statsu'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /error: unknown command: statsu/)
  assert.match(result.stderr, /did you mean `fngin status`/)
  const unknown = await run(['frobnicate'])
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /error: unknown command: frobnicate/)
  assert.match(unknown.stderr, /hint:/)
})

test('NO_COLOR / non-TTY output has no escapes; FORCE_COLOR adds them', async () => {
  const plain = await run(['help'], { NO_COLOR: '1' })
  assert.equal(plain.status, 0, plain.stderr)
  assert.doesNotMatch(plain.stdout, /\x1b\[/)
  const forced = await run(['help'], { FORCE_COLOR: '1', NO_COLOR: '' })
  assert.match(forced.stdout, /\x1b\[/)
})

test('a stale pid is never signalled', async () => {
  setEnv({ PORT: String(nextPort()) })
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' })
  try {
    writeFileSync(join(dataDir, 'agent.pid'), `${sleeper.pid}\n`)
    const stop = await run(['stop'])
    assert.equal(stop.status, 0, stop.stderr)
    assert.match(stop.stdout, /agent is not running/)
    assert.equal(sleeper.exitCode, null)
    const restart = await run(['restart'])
    assert.equal(restart.status, 1)
    assert.match(restart.stderr, /error: agent is not running/)
    assert.equal(sleeper.exitCode, null)
  } finally {
    sleeper.kill('SIGKILL')
  }
})

for (const platformName of ['darwin', 'linux']) {
  test(`restart drives ${platformName} service stubs, SIGTERM only, and reports a new pid`, async () => {
    const stubBin = join(home, `stub-${platformName}`)
    mkdirSync(stubBin, { recursive: true })
    const logFile = join(home, `stub-${platformName}.log`)
    const livePid = join(home, 'live.pid')
    const fakeMain = join(home, 'fake-agent', 'packages', 'agent-selfhost', 'src', 'main.ts')
    mkdirSync(join(home, 'fake-agent', 'packages', 'agent-selfhost', 'src'), { recursive: true })
    writeFileSync(fakeMain, HEARTBEAT)
    const health = await fakeHealth()
    const p = health.port
    setEnv({ PORT: String(p) })
    if (platformName === 'darwin') {
      const agents = join(home, 'Library', 'LaunchAgents')
      mkdirSync(agents, { recursive: true })
      writeFileSync(join(agents, 'dev.firmngin.fngin.plist'), '<plist/>')
      const stub = `#!/bin/sh
echo "$@" >> "${logFile}"
case "$1" in
  print) echo "	pid = $(cat "${livePid}")"; exit 0 ;;
  kill) kill -TERM "$(cat "${livePid}")"; exit 0 ;;
  kickstart)
    node "${fakeMain}" >/dev/null 2>&1 &
    echo $! | tee "${livePid}" > "\${DATA_DIR}/agent.pid"
    exit 0 ;;
esac
exit 0
`
      writeFileSync(join(stubBin, 'launchctl'), stub)
      chmodSync(join(stubBin, 'launchctl'), 0o755)
    } else {
      const units = join(home, '.config', 'systemd', 'user')
      mkdirSync(units, { recursive: true })
      writeFileSync(join(units, 'fngin.service'), '[Unit]\n')
      const stub = `#!/bin/sh
echo "$@" >> "${logFile}"
case "$*" in
  *is-active*) [ -f "\${DATA_DIR}/agent.pid" ] && printf active && exit 0; exit 3 ;;
  *stop*) [ -f "\${DATA_DIR}/agent.pid" ] && kill -TERM "$(cat "\${DATA_DIR}/agent.pid")"; exit 0 ;;
  *start*)
    node "${fakeMain}" >/dev/null 2>&1 &
    echo $! > "\${DATA_DIR}/agent.pid"
    exit 0 ;;
esac
exit 0
`
      writeFileSync(join(stubBin, 'systemctl'), stub)
      chmodSync(join(stubBin, 'systemctl'), 0o755)
    }
    const old = spawn(process.execPath, [fakeMain], { stdio: 'ignore' })
    writeFileSync(livePid, `${old.pid}\n`)
    // On macOS the old agent predates agent.pid: only launchd knows its pid.
    if (platformName === 'linux') writeFileSync(join(dataDir, 'agent.pid'), `${old.pid}\n`)
    try {
      const result = await run(['restart'], {
        FNGIN_PLATFORM: platformName,
        PATH: `${stubBin}:${process.env.PATH}`,
      }, { timeout: 25_000 })
      assert.equal(result.status, 0, result.stderr + result.stdout)
      assert.match(result.stdout, /agent restarted/)
      const calls = readFileSync(logFile, 'utf8')
      if (platformName === 'darwin') {
        assert.match(calls, /kill SIGTERM gui\/\d+\/dev\.firmngin\.fngin/)
        assert.match(calls, /kickstart gui\/\d+\/dev\.firmngin\.fngin/)
        assert.doesNotMatch(calls, /kickstart -k/)
      } else {
        assert.match(calls, /--user stop fngin\.service/)
        assert.match(calls, /--user start fngin\.service/)
      }
      assert.doesNotMatch(calls, /SIGKILL|-9/)
      const newPid = Number(readFileSync(join(dataDir, 'agent.pid'), 'utf8').trim())
      assert.notEqual(newPid, old.pid)
      assert.equal(spawnSync('ps', ['-p', String(newPid)], { stdio: 'ignore' }).status, 0)
      process.kill(newPid, 'SIGTERM')
    } finally {
      try { old.kill('SIGTERM') } catch { /* already gone */ }
      try {
        const pid = Number(readFileSync(join(dataDir, 'agent.pid'), 'utf8').trim())
        if (pid !== old.pid) try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
      } catch { /* no pid file */ }
      try { rmSync(join(dataDir, 'agent.pid'), { force: true }) } catch { /* gone */ }
      await health.close()
    }
  })
}

test('update --from . --no-deps reports already up to date without next steps', async () => {
  for (const file of [
    join(home, 'Library', 'LaunchAgents', 'dev.firmngin.fngin.plist'),
    join(home, '.config', 'systemd', 'user', 'fngin.service'),
    join(dataDir, 'agent.pid'),
  ]) rmSync(file, { force: true })
  setEnv({ PORT: String(nextPort()) })
  const result = await run(['update', '--from', REPO, '--no-deps'], {}, { timeout: 30_000 })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /Already up to date/)
  assert.doesNotMatch(result.stdout, /Next steps:/)
})
