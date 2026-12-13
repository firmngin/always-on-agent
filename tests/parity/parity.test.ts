/**
 * The parity harness's own proof of health: the Worker really runs a turn under
 * Miniflare, the trace is ordered and non-empty, and the same scenario replayed
 * produces byte-identical lines.
 *
 * The byte-identical rule is the load-bearing one. A trace that drifts between
 * runs cannot tell "the self-host differs" apart from "the harness differs", so
 * this test is what makes every later worker-vs-selfhost comparison meaningful.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { loadScenario, runScenario } from './fixture.ts'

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
