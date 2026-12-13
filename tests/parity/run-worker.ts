/**
 * Runs one parity scenario against the Miniflare-hosted Worker and writes the
 * trace the self-host half will have to match.
 *
 *   node --experimental-transform-types \
 *     --import ./packages/worker-cf/tests/support/register-ts.mjs \
 *     tests/parity/run-worker.ts plain-turn
 *
 * Exit code 1 if the turn did not complete; the trace is written either way, so
 * a failing run still leaves the evidence behind.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { OUT_DIR, loadScenario, runScenario } from './fixture.ts'

const scenarios = process.argv.slice(2)
if (scenarios.length === 0) {
  console.error('usage: run-worker.ts <scenario> [scenario…]  (names under tests/parity/scenarios)')
  process.exit(2)
}

mkdirSync(OUT_DIR, { recursive: true })
let failed = false
for (const name of scenarios) {
  const scenario = loadScenario(name)
  const run = await runScenario(scenario)
  const file = join(OUT_DIR, `worker-${scenario.name}.jsonl`)
  writeFileSync(file, run.jsonl, 'utf8')
  const completed = run.stream.includes('"type":"complete"')
  if (!completed) {
    failed = true
    for (const entry of run.logs) console.error(`  ${entry.level}: ${entry.args.map(describe).join(' ')}`)
  }
  console.log(`${scenario.name}: ${run.lines.length} requests → ${file}${completed ? '' : ' (turn did not complete)'}`)
  await run.dispose()
}
process.exit(failed ? 1 : 0)

function describe(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}
