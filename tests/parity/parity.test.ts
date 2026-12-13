/**
 * The parity harness's own proof of health, then the diff it exists for.
 *
 * Health: the Worker really runs a turn under Miniflare, the trace is ordered and
 * non-empty, and the same scenario replayed produces byte-identical lines. That
 * rule is load-bearing — a trace that drifts between runs cannot tell "the
 * self-host differs" apart from "the harness differs".
 *
 * The diff: each scenario runs a second time against the real self-host runtime
 * (`run-selfhost.ts`), and the two traces must be equal line for line, with no
 * goldens to refresh. When they are not, the failure names the first line that
 * parts and shows both sides of it.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { loadScenario, runScenario } from './fixture.ts'
import { runSelfHostScenario } from './run-selfhost.ts'
import type { TraceLine } from './trace.ts'

const SCENARIOS = ['plain-turn', 'mcp-tool-turn', 'steered-turn']

/** Everything the Worker wrote to the backend, in call order. */
function paths(run: { lines: Array<{ url_path: string }> }): string[] {
  return run.lines.map((line) => line.url_path.replace('/api/v1/agent-runtime/worker', ''))
}

for (const name of SCENARIOS) {
  test(`${name}: the Worker runs the turn and traces it in order`, async () => {
    const run = await runScenario(loadScenario(name))
    try {
      assert.ok(run.lines.length > 0, 'the trace must not be empty')
      assert.deepEqual(
        run.lines.map((line) => line.seq),
        run.lines.map((_line, index) => index + 1),
        'seq must be the call order, with no gaps',
      )
      for (const line of run.lines) {
        assert.match(line.method, /^[A-Z]+$/, 'every line carries its method')
        assert.match(line.url_path, /^\//, 'every line carries its path')
        assert.match(line.body_sha256, /^[0-9a-f]{64}$/, 'the body is hashed, never stored')
      }
      // The turn itself, not just the harness: claimed, answered, reported.
      assert.equal(run.lines[0].url_path.endsWith('/claim'), true, 'the turn is claimed first')
      assert.equal(run.lines.at(-1)?.method, 'PATCH', 'the run reports last')
      assert.ok(paths(run).some((path) => path.startsWith('/api/v1/chat/completions')), 'a model request was made')
      assert.match(run.stream, /"type":"complete"/, 'the wake completed instead of erroring')
    } finally {
      await run.dispose()
    }
  })

  test(`${name}: replaying the scenario yields a byte-identical trace`, async () => {
    const first = await runScenario(loadScenario(name))
    const second = await runScenario(loadScenario(name))
    try {
      assert.equal(first.jsonl, second.jsonl, 'timestamps, nonces and ids must not reach the trace')
      assert.ok(first.jsonl.length > 0)
    } finally {
      await first.dispose()
      await second.dispose()
    }
  })
}

test('a turn with an MCP tool declares it to the model and calls it once', async () => {
  const run = await runScenario(loadScenario('mcp-tool-turn'))
  try {
    const mcp = run.lines.filter((line) => line.url_path === '/mcp')
    assert.equal(mcp.length, 4, 'initialize, initialized, tools/list, one tools/call')
    const model = run.lines.filter((line) => line.url_path === '/api/v1/chat/completions')
    assert.equal(model.length, 2, 'one request with the tool offered, one after its result')
    assert.notEqual(model[0].body_sha256, model[1].body_sha256, 'the second request carries the tool result')
  } finally {
    await run.dispose()
  }
})

test('a steer accepted mid-turn reaches the next model request', async () => {
  const run = await runScenario(loadScenario('steered-turn'))
  try {
    const model = run.lines.filter((line) => line.url_path === '/api/v1/chat/completions')
    assert.equal(model.length, 2, 'the steer arrives at a loop boundary, not as a new turn')
    // Accepted by the real Durable Object's inbox (a refusal throws in the mock)
    // and read by exactly one later request.
    assert.deepEqual(run.steerDeliveries, [model[1].seq], 'the steer is drained once, into the second request')
  } finally {
    await run.dispose()
  }
})

// ---------------------------------------------------------------------------
// The diff itself: the same scenario, the two runtimes, one trace.
// ---------------------------------------------------------------------------

/**
 * The first line where the two traces part, rendered as the one object a reader
 * cannot misread — or null when they agree on every line. A trace that is longer
 * than the other differs at the first line the shorter one does not have, so
 * "the self-host made one more call" is reported as a difference, not a pass.
 */
function firstDifference(worker: TraceLine[], selfhost: TraceLine[]): string | null {
  const length = Math.max(worker.length, selfhost.length)
  for (let index = 0; index < length; index++) {
    const left = worker[index]
    const right = selfhost[index]
    if (JSON.stringify(left) === JSON.stringify(right)) continue
    const seq = left?.seq ?? right?.seq ?? index + 1
    return JSON.stringify({ seq, worker: left ?? '<no request>', selfhost: right ?? '<no request>' }, null, 2)
  }
  return null
}

for (const name of SCENARIOS) {
  test(`${name}: the self-host sends exactly what the Worker sent`, async () => {
    const scenario = loadScenario(name)
    // Sequential, never overlapping: the self-host mock owns this process's
    // `globalThis.fetch`, and a Miniflare dispatch running underneath it would
    // be comparing two halves of one deliberately shared seam.
    const workerRun = await runScenario(scenario)
    const workerJsonl = workerRun.jsonl
    const workerLines = workerRun.lines
    await workerRun.dispose()

    const selfhostRun = await runSelfHostScenario(scenario)
    try {
      assert.ok(workerLines.length > 0, 'the Worker trace must not be empty')
      // A turn that failed on the self-host side would produce a shorter trace,
      // and an equality test over two broken traces proves nothing.
      assert.match(selfhostRun.stream, /"type":"complete"/, 'the self-host turn must complete, not error')
      const difference = firstDifference(workerLines, selfhostRun.lines)
      assert.equal(difference, null, `${name}: the traces differ at the first line below\n${difference}`)
      // The JSONL is the artifact both sides write; equality there is the claim.
      assert.equal(selfhostRun.jsonl, workerJsonl, 'the two JSONL artifacts must be the same bytes')
      assert.deepEqual(selfhostRun.steerDeliveries, workerRun.steerDeliveries)
    } finally {
      await selfhostRun.dispose()
    }
  })

  test(`${name}: two consecutive self-host runs are byte-identical`, async () => {
    // One at a time: the mock owns this process's outbound fetch, so the first
    // run is disposed before the second starts (see run-selfhost.ts).
    const first = await runSelfHostScenario(loadScenario(name))
    const firstJsonl = first.jsonl
    await first.dispose()
    assert.ok(firstJsonl.length > 0)

    const second = await runSelfHostScenario(loadScenario(name))
    try {
      assert.equal(second.jsonl, firstJsonl, 'ids, timestamps and nonces must not reach the self-host trace')
    } finally {
      await second.dispose()
    }
  })
}
