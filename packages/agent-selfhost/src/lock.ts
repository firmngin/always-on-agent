/**
 * Single-instance lock: one self-hosted process per data directory.
 *
 * Two writers on one SQLite file and one files tree is never what an operator
 * wants (two SSE streams for one run, half-written object paths). The lock is a
 * dedicated `<DATA_DIR>/.lock.sqlite` database holding an exclusive transaction
 * (`BEGIN EXCLUSIVE`) for the process lifetime. SQLite takes a kernel file lock
 * for that transaction, so the OS releases it when the process dies — SIGKILL,
 * OOM or power loss never leaves a stale lock, and two containers sharing one
 * volume still exclude each other without pid liveness guesses.
 *
 * `busy_timeout` is 0: a second caller is refused immediately with
 * `LockHeldError` instead of waiting on SQLite's writer queue. The lock lives in
 * its own small database, never in `chat.sqlite`; an old text `.lock` from
 * earlier versions is ignored and cannot block boot.
 */

import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isBusyError } from './sqlite.ts'

export const LOCK_FILE = '.lock.sqlite'

export interface InstanceLock {
  readonly path: string
  release(): void
}

export class LockHeldError extends Error {
  readonly code = 'ELOCKED'
}

/**
 * Takes the lock for `dataDir`, creating the directory if needed. A second
 * caller — in this process, another process or another container on the same
 * volume — throws `LockHeldError` immediately.
 */
export function acquireLock(dataDir: string): InstanceLock {
  const directory = resolve(dataDir)
  mkdirSync(directory, { recursive: true })
  const path = join(directory, LOCK_FILE)
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(path)
    // No wait: a live holder must be reported as LockHeldError, not a busy stall.
    db.exec('PRAGMA busy_timeout=0')
    db.exec('BEGIN EXCLUSIVE')
  } catch (error) {
    try {
      db?.close()
    } catch {
      // Closing a connection that failed to open is best-effort.
    }
    if (isBusyError(error)) {
      throw new LockHeldError(`data directory ${directory} is already in use (lock: ${path}); the agent is already running — check \`fngin status\`, or use \`fngin restart\` to apply changes`)
    }
    throw error
  }
  const heldDb = db
  let held = true
  return {
    path,
    release() {
      if (!held) return
      held = false
      try {
        heldDb.exec('ROLLBACK')
      } catch {
        // The transaction is already over; closing still releases the file lock.
      }
      try {
        heldDb.close()
      } catch {
        // Idempotent release: a closed connection is already unlocked.
      }
    },
  }
}
