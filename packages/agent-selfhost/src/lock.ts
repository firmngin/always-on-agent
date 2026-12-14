/**
 * Single-instance lock: one self-hosted process per data directory.
 *
 * Two writers on one SQLite file and one files tree is never what an operator
 * wants (two SSE streams for one run, half-written object paths). The lock is an
 * exclusive `open(…, 'wx')` on `<DATA_DIR>/.lock`, which is atomic on every
 * filesystem this runs on, plus the owning pid for a human reading the file.
 *
 * `shortcut:` a lock left by a crashed process is not aged out — a stale lock
 * blocks the next boot with the pid it names, and the operator removes the file.
 * Upgrade to a pid liveness check if a supervisor ever kills this process with
 * SIGKILL and restarts it unattended.
 */

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const LOCK_FILE = '.lock'

export interface InstanceLock {
  readonly path: string
  release(): void
}

export class LockHeldError extends Error {
  readonly code = 'ELOCKED'
}

/**
 * Takes the lock for `dataDir`, creating the directory if needed. A second
 * caller — in this process or another one — throws `LockHeldError`, whose message
 * names the lock and the process that holds it.
 */
export function acquireLock(dataDir: string): InstanceLock {
  const directory = resolve(dataDir)
  mkdirSync(directory, { recursive: true })
  const path = join(directory, LOCK_FILE)
  let descriptor: number
  try {
    descriptor = openSync(path, 'wx')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    let owner = ''
    try {
      owner = readFileSync(path, 'utf8').trim()
    } catch {
      owner = 'unknown'
    }
    throw new LockHeldError(`data directory ${directory} is already in use by pid ${owner} (lock: ${path})`)
  }
  writeSync(descriptor, `${process.pid}\n`)
  closeSync(descriptor)
  let held = true
  return {
    path,
    release() {
      if (!held) return
      held = false
      rmSync(path, { force: true })
    },
  }
}
