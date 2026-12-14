import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { acquireLock, LockHeldError } from '../src/lock.ts'
import { tempDataDir } from './support/harness.ts'

const PROBE = join(import.meta.dirname, 'support', 'lock-probe.mjs')

function probe(dataDir: string): Promise<{ code: number | null, stdout: string, stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-transform-types', PROBE, dataDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

test('a second caller cannot take the lock and the holder can release it', (t) => {
  const dataDir = tempDataDir(t)
  const lock = acquireLock(dataDir)
  assert.throws(
    () => acquireLock(dataDir),
    (error: unknown) => {
      assert.ok(error instanceof LockHeldError)
      assert.equal((error as NodeJS.ErrnoException).code, 'ELOCKED')
      assert.match(error.message, new RegExp(`already in use by pid ${process.pid}`))
      return true
    },
  )
  lock.release()
  lock.release() // idempotent: a clean shutdown releases once, whatever runs it twice
  acquireLock(dataDir).release()
})

test('a second process cannot take the lock', async (t) => {
  const dataDir = tempDataDir(t)
  const lock = acquireLock(dataDir)
  try {
    const blocked = await probe(dataDir)
    assert.equal(blocked.code, 3, blocked.stderr)
    assert.match(blocked.stdout, /ELOCKED/)
  } finally {
    lock.release()
  }
  const allowed = await probe(dataDir)
  assert.equal(allowed.code, 0, allowed.stderr)
  assert.match(allowed.stdout, /acquired/)
})
