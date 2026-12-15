#!/usr/bin/env node
// Build the pinned BYOC Worker release artifact that firmnginbe uploads.
//
// Firmngin never builds the Worker at deploy time and never fetches a script
// from a URL. The release workflow runs this on every merge to main and attaches
// the two files to a GitHub Release; a backend host then downloads that release
// (scripts/sync-always-on-worker-release.sh in firmnginbe) into its artifact
// directory. This script writes:
//
//   <out>/index.js       the module bundle wrangler will upload
//   <out>/release.json   manifest: source commit, sha256, runtime config
//
// The two files are the whole contract. Read
// docs/architecture/always-on-cloudflare-oauth-deploy.md before changing the
// manifest shape: the Go loader (services/cloudflare/artifact.go) rejects
// unknown fields on purpose.
//
// Usage:
//   node scripts/build-release.mjs --out /tmp/release
//
// Optional:
//   --release <label>   defaults to the source commit's short sha
//   --skip-install      reuse an existing node_modules (CI with a warm cache)

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const TRUSTED_SOURCE_REPO = 'https://github.com/firmngin/always-on-agent'
// The repository's name before the rename. GitHub redirects it, so a checkout
// cloned under the old name is still this repository.
const LEGACY_SOURCE_REPO = 'https://github.com/firmngin/cloudflare-always-on-agent'
// The npm workspace root: one lockfile, one node_modules, one git history. The
// Worker itself lives in packages/worker-cf; the dependency tree does not.
const REPO_ROOT = resolve(import.meta.dirname, '..')

function fail(message) {
  console.error(`build-release: ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const args = { source: '', out: '', release: '', skipInstall: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--source') args.source = argv[++i] || ''
    else if (arg === '--out') args.out = argv[++i] || ''
    else if (arg === '--release') args.release = argv[++i] || ''
    else if (arg === '--skip-install') args.skipInstall = true
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: build-release.mjs --out <dir> [--source <repo>] [--release <label>] [--skip-install]')
      process.exit(0)
    } else fail(`unknown argument ${arg}`)
  }
  // --source defaults to the Worker package inside this script's repository, which
  // is the canonical checkout in CI and the usual case locally. Only the Worker's
  // own files (wrangler.toml, package.json) are read from there.
  if (!args.source) args.source = resolve(import.meta.dirname, '..', 'packages', 'worker-cf')
  if (!args.out) fail('--out is required (the artifact directory to write)')
  return args
}

function git(source, ...gitArgs) {
  return execFileSync('git', ['-C', source, ...gitArgs], { encoding: 'utf8' }).trim()
}

// Normalize a git remote URL to the canonical https form so an ssh or scp-style
// checkout of the trusted repository is accepted and anything else is not.
function normalizeRepoUrl(raw) {
  let value = String(raw || '').trim().toLowerCase()
  value = value.replace(/^git\+/, '')
  const scp = value.match(/^[a-z0-9._-]+@([^:]+):(.+)$/)
  if (scp) value = `https://${scp[1]}/${scp[2]}`
  value = value.replace(/^ssh:\/\/(?:git@)?/, 'https://')
  value = value.replace(/^https:\/\/(?:[^@/]+@)?/, 'https://')
  value = value.replace(/\/+$/, '').replace(/\.git$/, '')
  return value
}

const TRUSTED_SOURCE_REPOS_NORMALIZED = new Set([TRUSTED_SOURCE_REPO, LEGACY_SOURCE_REPO].map(normalizeRepoUrl))

// Minimal, explicit extraction of the pinned values from wrangler.toml. It is
// deliberately strict: a missing or unparsable key stops the build instead of
// producing an artifact whose runtime config silently defaults.
// Literal patterns only: this file is also a security-review surface, and a
// dynamic RegExp built from a "key" argument reads like injectable code even when
// every call site passes a constant.
const TOML_COMPATIBILITY_DATE = /^\s*compatibility_date\s*=\s*"([^"]*)"/m
const TOML_COMPATIBILITY_FLAGS = /^\s*compatibility_flags\s*=\s*\[([^\]]*)\]/m

function tomlString(toml) {
  const match = toml.match(TOML_COMPATIBILITY_DATE)
  if (!match) fail('wrangler.toml is missing compatibility_date')
  return match[1]
}

function tomlStringArray(toml) {
  const match = toml.match(TOML_COMPATIBILITY_FLAGS)
  if (!match) fail('wrangler.toml is missing compatibility_flags')
  return match[1]
    .split(',')
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

function tomlVars(toml) {
  const section = toml.match(/^\[vars\]([\s\S]*?)(?=^\[|^\[\[|$(?![\s\S]))/m)
  if (!section) return {}
  const vars = {}
  for (const line of section[1].split('\n')) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"([^"]*)"\s*$/)
    if (match) vars[match[1]] = match[2]
  }
  return vars
}

function tomlCronTriggers(toml) {
  const section = toml.match(/^\[triggers\][ \t]*(?:#[^\r\n]*)?\r?\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m)
  if (!section) return []
  const crons = section[1].match(/^\s*crons\s*=\s*(\[[^\]]*\])/m)
  if (!crons) fail('wrangler.toml declares [triggers] without a parseable crons array')
  const values = JSON.parse(crons[1].replace(/,\s*\]$/, ']'))
  if (!values.every((entry) => typeof entry === 'string' && entry.trim())) fail('wrangler.toml crons must contain non-empty strings')
  return values
}

function tomlDurableObjects(toml) {
  const blocks = toml.split('[[durable_objects.bindings]]').slice(1)
  if (blocks.length === 0) fail('wrangler.toml has no [[durable_objects.bindings]]')
  return blocks.map((block) => {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)
    const className = block.match(/^\s*class_name\s*=\s*"([^"]+)"/m)
    if (!name || !className) fail('a [[durable_objects.bindings]] entry is missing name or class_name')
    return { name: name[1], class_name: className[1] }
  })
}

function tomlMigrations(toml) {
  const blocks = toml.split('[[migrations]]').slice(1)
  if (blocks.length === 0) fail('wrangler.toml has no [[migrations]]')
  return blocks.map((block) => {
    const tag = block.match(/^\s*tag\s*=\s*"([^"]+)"/m)
    if (!tag) fail('a [[migrations]] entry is missing tag')
    const sqlite = block.match(/^\s*new_sqlite_classes\s*=\s*\[([^\]]*)\]/m)
    const classes = block.match(/^\s*new_classes\s*=\s*\[([^\]]*)\]/m)
    const parseClasses = (raw) => raw[1].split(',').map((entry) => entry.trim().replace(/^"|"$/g, '')).filter(Boolean)
    const migration = { tag: tag[1] }
    if (sqlite) migration.new_sqlite_classes = parseClasses(sqlite)
    if (classes) migration.new_classes = parseClasses(classes)
    return migration
  })
}

const args = parseArgs(process.argv.slice(2))
const source = resolve(args.source)
const out = resolve(args.out)
if (!existsSync(join(source, 'wrangler.toml'))) fail(`${source} has no wrangler.toml; is it the canonical Worker checkout?`)

// The manifest claims source_repo = the canonical repository, so the checkout
// has to prove it is that repository. A hardcoded label over an arbitrary
// checkout would let any fork publish a release under the trusted name.
const origin = (() => {
  try {
    return git(REPO_ROOT, 'config', '--get', 'remote.origin.url')
  } catch {
    fail(`${source} has no origin remote; a release must come from a ${TRUSTED_SOURCE_REPO} checkout`)
  }
})()
if (!TRUSTED_SOURCE_REPOS_NORMALIZED.has(normalizeRepoUrl(origin))) {
  fail(`origin is ${origin}, not ${TRUSTED_SOURCE_REPO}; refusing to label this artifact as a canonical release`)
}

// A dirty checkout makes source_commit a lie, so refuse it.
const dirty = git(REPO_ROOT, 'status', '--porcelain')
if (dirty) fail('the source checkout has uncommitted changes; commit or stash before building a release artifact')

const sourceCommit = git(REPO_ROOT, 'rev-parse', 'HEAD')
// The commit must be published: an uncommitted-to-any-remote commit cannot be
// reviewed against the canonical repository by anyone who reads the manifest.
const remoteRefs = git(REPO_ROOT, 'branch', '-r', '--contains', sourceCommit, '--format=%(refname:short)')
if (!remoteRefs) {
  fail(`HEAD ${sourceCommit} is not on any remote-tracking branch; fetch ${TRUSTED_SOURCE_REPO} before building`)
}

const release = args.release || sourceCommit.slice(0, 12)
const toml = readFileSync(join(source, 'wrangler.toml'), 'utf8')
const hasChatDB = /^\[\[d1_databases\]\][^[]*?^\s*binding\s*=\s*"CHAT_DB"/m.test(toml)
const hasChatFiles = /^\[\[r2_buckets\]\][^[]*?^\s*binding\s*=\s*"CHAT_FILES"/m.test(toml)
if (!hasChatDB || !hasChatFiles) fail('wrangler.toml must declare CHAT_DB (D1) and CHAT_FILES (R2)')
const workerPackage = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
const modelKeyBinding = workerPackage.cloudflare?.bindings?.PROVIDER_MODEL_API_KEY
  ? 'PROVIDER_MODEL_API_KEY'
  : 'MODEL_API_KEY'
const cronTriggers = tomlCronTriggers(toml)

// Dependencies must resolve from the lockfile only: npm ci installs exactly what
// package-lock.json pins and fails when the two disagree. --ignore-scripts keeps
// dependency postinstall hooks out of the release build.
if (!existsSync(join(REPO_ROOT, 'package-lock.json'))) fail('package-lock.json is missing at the workspace root; a release must pin its dependency tree')
if (!args.skipInstall) {
  // The lockfile is npm 11's. npm 10 — the npm bundled with Node 22 — refuses it with
  // "Missing: @emnapi/runtime from lock file", which reads like a broken lockfile and
  // sends the operator to the wrong file. Fail with the real reason instead.
  const npmMajor = Number(execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim().split('.')[0])
  if (!Number.isFinite(npmMajor)) fail('npm is not on PATH; a release installs its dependency tree with npm ci')
  if (npmMajor < 11) fail(`npm ${npmMajor}.x cannot install this lockfile; use the npm pinned in package.json packageManager`)
  console.log('installing locked dependencies...')
  // Installed at the workspace root: npm workspaces keep one lockfile there, and a
  // package directory has neither package-lock.json nor its own node_modules.
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: REPO_ROOT, stdio: 'inherit' })
}

// Run the locally installed wrangler. `npx` would silently download a different
// (unpinned) wrangler from the registry, which makes the bundle unreviewable.
const wranglerBin = join(REPO_ROOT, 'node_modules', '.bin', 'wrangler')
if (!existsSync(wranglerBin)) {
  fail(`${wranglerBin} is missing; run without --skip-install so the locked wrangler is installed`)
}

// --dry-run --outdir is Cloudflare's documented way to get the exact bundle that
// `wrangler deploy` would upload:
// https://developers.cloudflare.com/workers/wrangler/commands/general/#deploy
const bundleDir = mkdtempSync(join(tmpdir(), 'always-on-worker-'))
try {
  console.log('bundling with wrangler --dry-run --outdir...')
  execFileSync(wranglerBin, ['deploy', '--dry-run', '--outdir', bundleDir], { cwd: source, stdio: 'inherit' })

  const mainModule = 'index.js'
  const bundled = join(bundleDir, mainModule)
  if (!existsSync(bundled)) fail(`wrangler did not emit ${mainModule}; adjust main_module in this script and in the Go loader`)

  const module = readFileSync(bundled)
  if (module.length === 0) fail('wrangler emitted an empty bundle')
  const sha256 = createHash('sha256').update(module).digest('hex')

  const observability = /\[observability\]([\s\S]*?)(?=^\[|$(?![\s\S]))/m.test(toml)
    && /^\s*enabled\s*=\s*true/m.test(toml.match(/\[observability\]([\s\S]*?)(?=^\[|$(?![\s\S]))/m)[1])

  const manifest = {
    release,
    source_repo: TRUSTED_SOURCE_REPO,
    source_commit: sourceCommit,
    built_at: new Date().toISOString(),
    main_module: mainModule,
    module_sha256: sha256,
    compatibility_date: tomlString(toml),
    compatibility_flags: tomlStringArray(toml),
    observability: Boolean(observability),
    durable_objects: tomlDurableObjects(toml),
    migrations: tomlMigrations(toml),
    static_vars: tomlVars(toml),
    model_key_binding: modelKeyBinding,
    chat_storage: true,
    cron_triggers: cronTriggers,
  }

  mkdirSync(out, { recursive: true })
  copyFileSync(bundled, join(out, mainModule))
  writeFileSync(join(out, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  console.log(`wrote ${join(out, mainModule)} and release.json (release ${release}, sha256 ${sha256.slice(0, 12)}…)`)
} finally {
  rmSync(bundleDir, { recursive: true, force: true })
}
