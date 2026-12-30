// fngin doctor: check the installation, configuration and port.
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createPalette, out, rows } from './ui.mjs'
import {
  envFileMode,
  modelKeySet,
  paths,
  probeHealth,
  versionLabel,
} from './runtime.mjs'
import { agentPid, serviceActive, serviceInstalled } from './service.mjs'

function needNodeVersion() {
  return process.versions.node
}

export async function cmdDoctor() {
  const p = paths()
  const checks = []
  const nodeVersion = needNodeVersion()
  const [major, minor] = nodeVersion.split('.').map(Number)
  const nodeOk = major > 22 || (major === 22 && minor >= 13)
  checks.push({
    label: 'Node.js',
    value: nodeOk ? `v${nodeVersion}` : `v${nodeVersion} is older than 22.13`,
    mark: nodeOk ? 'ok' : 'fail',
    fix: nodeOk ? '' : 'install Node.js >= 22.13',
  })

  const mainFile = join(p.installDir, 'packages', 'agent-selfhost', 'src', 'main.ts')
  const loaderFile = join(p.installDir, 'packages', 'agent-selfhost', 'src', 'register-node-loader.mjs')
  const installOk = existsSync(mainFile) && existsSync(loaderFile)
  checks.push({
    label: 'Install files',
    value: installOk ? p.installDir : `${p.installDir} is incomplete`,
    mark: installOk ? 'ok' : 'fail',
    fix: installOk ? '' : 'run `fngin update` (or re-run the installer)',
  })

  const envExists = existsSync(p.envFile)
  checks.push({
    label: '.env',
    value: envExists ? p.envFile : `${p.envFile} is missing`,
    mark: envExists ? 'ok' : 'fail',
    fix: envExists ? '' : 'run `fngin login`, or re-run the installer',
  })

  const mode = envFileMode(p.envFile)
  const modeOk = mode === 0o600 || mode === 0o400
  checks.push({
    label: '.env mode',
    value: mode === null ? 'missing' : `0${mode.toString(8)}${modeOk ? '' : ' (should be 0600)'}`,
    mark: mode === null ? 'fail' : modeOk ? 'ok' : 'warn',
    fix: mode === null ? 'create .env first' : modeOk ? '' : `chmod 600 ${p.envFile}`,
  })

  const keyOk = modelKeySet()
  const provider = String(process.env.MODEL_PROVIDER || 'openrouter')
  checks.push({
    label: 'Provider key',
    value: keyOk ? `${provider} key is set` : `PROVIDER_MODEL_API_KEY is missing (${provider})`,
    mark: keyOk ? 'ok' : 'fail',
    fix: keyOk ? '' : 'run `fngin login`',
  })

  let writable = false
  try {
    if (existsSync(p.dataDir)) {
      accessSync(p.dataDir, constants.W_OK)
      writable = statSync(p.dataDir).isDirectory()
    }
  } catch {
    writable = false
  }
  checks.push({
    label: 'Data directory',
    value: writable ? `${p.dataDir} is writable` : `${p.dataDir} is not writable`,
    mark: writable ? 'ok' : 'fail',
    fix: writable ? '' : `check permissions on ${p.dataDir} and its parent`,
  })

  const health = await probeHealth(p.port)
  const pid = agentPid()
  let portValue
  let portMark
  let portFix = ''
  if (health.state === 'ours') {
    portValue = `port ${p.port} is our agent (v${health.version})`
    portMark = 'ok'
  } else if (health.state === 'foreign') {
    portValue = `port ${p.port} is used by another application`
    portMark = 'fail'
    portFix = `change PORT in ${p.envFile} or stop the other application`
  } else if (pid !== null) {
    portValue = `agent pid ${pid} is running but port ${p.port} is not healthy yet`
    portMark = 'warn'
    portFix = 'run `fngin logs` to see the startup error'
  } else {
    portValue = `port ${p.port} is free`
    portMark = 'ok'
  }
  checks.push({ label: 'Port', value: portValue, mark: portMark, fix: portFix })

  const installed = serviceInstalled()
  const active = installed && serviceActive()
  checks.push({
    label: 'Service',
    value: !installed ? 'not installed' : active ? 'installed and active' : 'installed, stopped',
    mark: !installed ? 'warn' : active ? 'ok' : 'warn',
    fix: !installed ? 'run `fngin service install` to keep it running in the background' : active ? '' : 'run `fngin start`',
  })

  if (process.stdout.isTTY) {
    const palette = createPalette()
    out(`${palette.bold('fngin')} ${palette.accent(versionLabel(p.installDir))}`)
    out('')
    rows(checks.map((c) => ({ label: c.label, value: c.value, mark: c.mark })))
    const fixes = checks.filter((c) => c.mark !== 'ok' && c.fix)
    if (fixes.length) {
      out('')
      for (const item of fixes) out(`${palette.yellow('hint:')} ${item.label}: ${item.fix}`)
    }
  } else {
    for (const check of checks) {
      const glyph = check.mark === 'ok' ? 'ok' : check.mark === 'warn' ? 'warn' : 'fail'
      process.stdout.write(`${glyph} ${check.label}: ${check.value}\n`)
      if (check.mark !== 'ok' && check.fix) process.stdout.write(`  hint: ${check.fix}\n`)
    }
  }
  return checks.some((c) => c.mark === 'fail') ? 1 : 0
}
