import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { acquireLock, LockHeldError } from '../src/lock.ts'
import { tempDataDir } from './support/harness.ts'

const PROBE = join(import.meta.dirname, 'support', 'lock-probe.mjs')

interface ProbeHandle {
  child: ChildProcess
  output(): { stdout: string, stderr: string }
  exited: Promise<{ code: number | null, signal: NodeJS.Signals | null }>
}

function spawnProbe(dataDir: string, mode: 'try' | 'hold' = 'try'): ProbeHandle {
  const child = spawn(process.execPath, ['--experimental-transform-types', PROBE, dataDir, mode], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += String(chunk) })
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  const exited = new Promise<{ code: number | null, signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
  return { child, output: () => ({ stdout, stderr }), exited }
}

async function probe(dataDir: string): Promise<{ code: number | null, stdout: string, stderr: string, elapsedMs: number }> {
  const started = Date.now()
  const handle = spawnProbe(dataDir)
  const outcome = await handle.exited
  const output = handle.output()
  return { code: outcome.code, ...output, elapsedMs: Date.now() - started }
}

async function waitForOutput(handle: ProbeHandle, text: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (handle.output().stdout.includes(text)) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const output = handle.output()
  throw new Error(`probe never printed ${JSON.stringify(text)} (stdout=${JSON.stringify(output.stdout)} stderr=${JSON.stringify(output.stderr)})`)
}

test('a second caller cannot take the lock and the holder can release it', (t) => {
  const dataDir = tempDataDir(t)
  const lock = acquireLock(dataDir)
  assert.notEqual(lock.path, join(dataDir, 'chat.sqlite'))
  const started = Date.now()
  assert.throws(
    () => acquireLock(dataDir),
    (error: unknown) => {
      assert.ok(error instanceof LockHeldError)
      assert.equal((error as NodeJS.ErrnoException).code, 'ELOCKED')
      assert.match(error.message, /already in use/)
      return true
    },
  )
  assert.ok(Date.now() - started < 1_000, 'the lock refusal must not wait on a busy timeout')
  lock.release()
  lock.release() // idempotent: a clean shutdown releases once, whatever runs it twice
  acquireLock(dataDir).release()
})

test('a leftover .lock from an older version does not block boot', (t) => {
  const dataDir = tempDataDir(t)
  writeFileSync(join(dataDir, '.lock'), '1\n')
  const lock = acquireLock(dataDir)
  lock.release()
  acquireLock(dataDir).release()
})

test('a second process is refused while the holder lives and can start after SIGKILL', async (t) => {
  const dataDir = tempDataDir(t)
  const holder = spawnProbe(dataDir, 'hold')
  try {
    await waitForOutput(holder, 'holding')
    const blocked = await probe(dataDir)
    assert.equal(blocked.code, 3, blocked.stderr)
    assert.match(blocked.stdout, /ELOCKED/)
    assert.ok(blocked.elapsedMs < 4_000, `the second process waited ${blocked.elapsedMs}ms instead of failing immediately`)

    holder.child.kill('SIGKILL')
    const outcome = await holder.exited
    assert.equal(outcome.signal, 'SIGKILL')
  } finally {
    if (holder.child.exitCode === null && holder.child.signalCode === null) holder.child.kill('SIGKILL')
    await holder.exited.catch(() => {})
  }

  const allowed = await probe(dataDir)
  assert.equal(allowed.code, 0, allowed.stderr)
  assert.match(allowed.stdout, /acquired/)
})
