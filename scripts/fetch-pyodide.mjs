#!/usr/bin/env node
// Fetch the pinned Pyodide runtime and the Python libraries run_python may
// import, with every file verified by sha256. Run at build/install time so a
// call never downloads anything (and the container's root filesystem stays
// read-only).
//
// Usage:
//   node scripts/fetch-pyodide.mjs [--out <dir>]
//
// Default output: packages/agent-selfhost/pyodide (gitignored). The runtime
// resolves it beside main.mjs in the Docker image, or under the package in a
// checkout.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Exact version: runtime and wheels must come from the same Pyodide build. */
export const PYODIDE_VERSION = '314.0.8'
const BASE = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`
/** sha256 of the runtime files of that exact build. */
const RUNTIME = {
  'pyodide.mjs': '1bb8cc14f9405aaa7cd4e00c12edd0a8539de9cc026618d6ee5a9663f367dc70',
  'pyodide.asm.mjs': '22514b8be6980e28a02c8b1d6387ce8dfe666fc4edf8d547cff5dce29ff4d972',
  'pyodide.asm.wasm': 'e14d49ceca9b4a0e274ea918f3a898de2d3880b6e5573a6cfe1a2267ecc70329',
  'python_stdlib.zip': '2bd3394a145bfbbe5bbc9d9d6ab9136abbb986c6fef6c142b3a2962227aa5c28',
  'pyodide-lock.json': '5dc2fc119108bc148c7457dc86e7675b5c87e1cafd420b9c34c1eaef7b36c010',
}
/** The libraries the tool promises: their wheels and dependency closure only. */
export const PYTHON_LIBRARIES = ['numpy', 'pandas', 'scipy', 'statsmodels']

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function parseArgs(argv) {
  let out = join(ROOT, 'packages', 'agent-selfhost', 'pyodide')
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out = resolve(argv[++i] || '')
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('usage: fetch-pyodide.mjs [--out <dir>]')
      process.exit(0)
    } else {
      console.error(`fetch-pyodide: unknown argument ${argv[i]}`)
      process.exit(1)
    }
  }
  return { out }
}

async function download(name, expected) {
  const url = BASE + name
  let last
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { redirect: 'follow' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      const actual = sha256(bytes)
      if (actual !== expected) throw new Error(`sha256 mismatch for ${name}: got ${actual}, lock says ${expected}`)
      return bytes
    } catch (error) {
      last = error
      if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt))
    }
  }
  throw new Error(`could not fetch ${url}: ${last instanceof Error ? last.message : String(last)}`)
}

/** Every package a library needs, including the libraries themselves. */
function libraryClosure(lock, names) {
  const needed = new Set()
  const visit = (name) => {
    if (needed.has(name)) return
    const entry = lock.packages?.[name]
    if (!entry) throw new Error(`the lockfile has no package ${name}`)
    needed.add(name)
    for (const dependency of entry.depends || []) visit(dependency)
  }
  for (const name of names) visit(name)
  return needed
}

async function main() {
  const { out } = parseArgs(process.argv.slice(2))
  mkdirSync(out, { recursive: true })
  // Runtime files: each verified against the pinned hashes.
  for (const [name, expected] of Object.entries(RUNTIME)) {
    const target = join(out, name)
    if (existsSync(target) && sha256(readFileSync(target)) === expected) continue
    console.log(`fetch-pyodide: ${name}`)
    const bytes = await download(name, expected)
    // The lockfile is filtered after verification: a package outside the set
    // has no entry, so Pyodide never attempts a CDN fallback at run time.
    if (name === 'pyodide-lock.json') {
      const lock = JSON.parse(new TextDecoder().decode(bytes))
      const closure = libraryClosure(lock, PYTHON_LIBRARIES)
      const filtered = {
        info: lock.info,
        packages: Object.fromEntries([...closure].sort().map((key) => [key, lock.packages[key]])),
        tool: lock.tool || {},
      }
      writeFileSync(target, JSON.stringify(filtered))
      continue
    }
    writeFileSync(target, bytes)
  }
  const lock = JSON.parse(readFileSync(join(out, 'pyodide-lock.json'), 'utf8'))
  for (const entry of Object.values(lock.packages)) {
    const target = join(out, entry.file_name)
    if (existsSync(target) && sha256(readFileSync(target)) === entry.sha256) continue
    console.log(`fetch-pyodide: ${entry.file_name}`)
    const bytes = await download(entry.file_name, entry.sha256)
    writeFileSync(`${target}.part`, bytes)
    renameSync(`${target}.part`, target)
  }
  console.log(`fetch-pyodide: ${PYODIDE_VERSION} ready in ${out} (${Object.keys(lock.packages).length} packages)`)
}

main().catch((error) => {
  rmSync(join(ROOT, 'packages', 'agent-selfhost', 'pyodide', 'pyodide.asm.wasm.part'), { force: true })
  console.error(`fetch-pyodide: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
