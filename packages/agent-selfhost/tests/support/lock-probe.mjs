/**
 * Child-process probe for the single-instance lock: exit 0 when it took the lock
 * (and released it), 3 when another process holds it. Used by tests/lock.test.ts
 * to prove exclusivity is per process, not per module instance.
 */
import { acquireLock } from '../../src/lock.ts'

const dataDir = process.argv[2]
try {
  const lock = acquireLock(dataDir)
  lock.release()
  console.log('acquired')
  process.exit(0)
} catch (error) {
  console.log(error.code ?? error.message)
  process.exit(3)
}
