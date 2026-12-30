// fngin update: run the installer, then restart the managed service and verify.

import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPalette, err, fail, out, withSpinner } from './ui.mjs'
import { installedCommit, installedVersion, paths, versionLabel } from './runtime.mjs'
import { agentPid, managedRestart, serviceActive, serviceInstalled } from './service.mjs'

async function fetchInstaller(p, ref) {
  const scratch = mkdtempSync(join(tmpdir(), 'fngin-installer-'))
  const target = join(scratch, 'install.sh')
  const looksLikeShell = (file) => existsSync(file) && readFileSync(file, 'utf8').startsWith('#!/bin/sh')
  const tryCurl = (url) => new Promise((resolve) => {
    const child = spawn('curl', ['-fsSL', url, '-o', target], { stdio: 'ignore' })
    child.on('error', () => resolve(false))
    child.on('close', (code) => resolve(code === 0 && looksLikeShell(target)))
  })
  const rawUrl = `https://raw.githubusercontent.com/firmngin/always-on-agent/${ref}/scripts/install.sh`
  const domainUrl = 'https://firmngin.dev/aoa/install.sh'
  const localCopy = join(p.installDir, 'scripts', 'install.sh')
  if (p.installUrl && await tryCurl(p.installUrl)) return { scratch, file: target }
  if (await tryCurl(rawUrl)) return { scratch, file: target }
  if (p.installUrl !== domainUrl && await tryCurl(domainUrl)) return { scratch, file: target }
  if (existsSync(localCopy)) {
    copyFileSync(localCopy, target)
    return { scratch, file: target }
  }
  rmSync(scratch, { recursive: true, force: true })
  return { scratch: null, file: null }
}

export async function cmdUpdate(args) {
  const p = paths()
  let fromDir = ''
  let ref = p.gitRef
  let repo = p.repoUrl
  let noDeps = false
  let noRestart = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--from') fromDir = args[++i] ?? ''
    else if (arg === '--ref') ref = args[++i] ?? ref
    else if (arg === '--repo') repo = args[++i] ?? repo
    else if (arg === '--no-deps') noDeps = true
    else if (arg === '--no-restart') noRestart = true
    else {
      fail(`unknown update option: ${arg}`, 'run `fngin update --help`')
      return 1
    }
  }

  const beforeLabel = versionLabel(p.installDir)
  const beforeVersion = installedVersion(p.installDir)
  const beforeCommit = installedCommit(p.installDir)

  // The new process runs the installer and keeps old in-memory code afterwards:
  // nothing here lazily imports a project file that the install replaces.
  const installerArgs = [
    '--install-dir', p.installDir,
    '--data-dir', p.dataDir,
    '--bin-dir', p.binDir,
    '--port', String(p.port),
    '--repo', repo,
    '--ref', ref,
    ...(noDeps ? ['--no-deps'] : []),
  ]
  let installer
  let scratch = null
  if (fromDir) {
    const file = join(fromDir, 'scripts', 'install.sh')
    if (!existsSync(file)) {
      fail(`missing installer at ${file}`)
      return 1
    }
    installer = file
    installerArgs.unshift('--from', fromDir)
  } else {
    const fetched = await withSpinner('Checking for updates', () => fetchInstaller(p, ref))
    scratch = fetched.scratch
    if (!fetched.file) {
      fail(`could not fetch installer for ref ${ref}`, 'check your network or pass --from <dir>')
      return 1
    }
    installer = fetched.file
  }

  const result = spawnSync('sh', [installer, ...installerArgs], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, FNGIN_UPDATE: '1' } })
  if (scratch) rmSync(scratch, { recursive: true, force: true })
  if (result.status !== 0) {
    fail('update failed', 'fix the error above and run `fngin update` again')
    return result.status ?? 1
  }

  const afterVersion = installedVersion(p.installDir)
  const afterCommit = installedCommit(p.installDir)
  const afterLabel = versionLabel(p.installDir)
  const palette = createPalette()
  if (beforeVersion === afterVersion && beforeCommit === afterCommit) {
    out('Already up to date')
  } else {
    out(`${palette.green('Updated')} ${beforeLabel || 'unknown'} → ${afterLabel}`)
  }

  if (noRestart) return 0

  const managedRunning = serviceInstalled() && serviceActive()
  if (managedRunning) {
    const code = await withSpinner('Restarting agent', () => managedRestart({ port: p.port }))
    if (code !== 0) {
      fail('update installed, but the restart failed', 'run `fngin restart` and check `fngin logs`')
      return 1
    }
    return 0
  }
  const pid = agentPid()
  if (pid !== null) {
    err(`${palette.yellow('!')} the update is installed, but the foreground agent (pid ${pid}) runs the old code`)
    err(`  stop it with \`fngin stop\`, then start it with \`fngin start\``)
    return 0
  }
  if (serviceInstalled()) {
    out('service is installed but not running; start it with `fngin start`')
  }
  return 0
}
