/**
 * Child-process probe for the single-instance lock: exit 0 when it took the lock
 * (and released it), 3 when another process holds it. In `hold` mode it keeps
 * the lock until killed, so tests can prove the kernel releases it on SIGKILL.
 */
import { acquireLock } from '../../src/lock.ts'

const dataDir = process.argv[2]
const mode = process.argv[3] ?? 'try'
try {
  const lock = acquireLock(dataDir)
  if (mode === 'hold') {
    console.log('holding')
    setInterval(() => {
      void lock.path
    }, 60_000)
  } else {
    lock.release()
    console.log('acquired')
    process.exit(0)
  }
} catch (error) {
  console.log(error.code ?? error.message)
  process.exit(3)
}
