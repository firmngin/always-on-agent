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
import { toJsonl, type TraceLine } from './trace.ts'

const SCENARIOS = [
  'plain-turn',
  'delegate-task',
  'mcp-tool-turn',
  'steered-turn',
  'steered-two',
  'steered-late',
  'named-turn',
  'scheduled-fire',
  'two-subagents',
  'two-agents',
  // Approval checkpoint: a destructive MCP call parks the run, and the approved
  // re-dispatch (second wake of the same run) executes it once and completes.
  'approval-resume',
  // Multimodal: claim attachments reach the provider as vision/text, and an MCP
  // image result becomes a stored chat file plus an `image` event.
  'multimodal-turn',
  // Attachment tools: a text attachment is also searchable/readable on demand.
  'attachment-tools-turn',
  // Long-term memory: the model saves, gets and searches notes through CHAT_DB.
  'memory-turn',
  // OpenRouter web tools: web_tools_enabled offers web_search, and the nested
  // Responses API call's answer reaches the model as the tool result.
  'web-tools-turn',
  // OTLP tracing: one collector POST after the terminal report; span ids,
  // timestamps and measured durations are placeholdered by trace.ts so the
  // normalized span payload compares line for line.
  'traced-mcp-turn',
]

/**
 * Scenarios the outbound transport is proven on. A plain turn and one with a
 * mid-turn steer cover the streaming path and a second inbound route without
 * re-running the whole matrix.
 */
const OUTBOUND_SCENARIOS = ['plain-turn', 'steered-turn']

/**
 * Scenarios whose point is that two things ran at the same time. Two independent
 * turns reaching the provider in a fixed order is not a property either host
 * promises — it is the scheduler's mood — so for these the traces are compared as
 * sets of requests. Everything else is still compared line by line, in order.
 */
const UNORDERED = new Set(['two-subagents', 'two-agents'])

/**
 * The trace compared line for line, without the event batches: which POST a batch
 * of events travelled in is the flush timer's decision (`EVENT_FLUSH_INTERVAL_MS`),
 * a property of the machine, so a byte-identical replay cannot pin it. What the
 * events *are*, and in which order they were reported, is compared instead
 * (`eventLog`) — a stronger claim than the hash of one batch, which a slow step
 * could split in two.
 */
function orderedLines(lines: TraceLine[]): TraceLine[] {
  // Renumbered: the batch POSTs were part of the original numbering, and how many
  // there were is exactly what this comparison does not pin.
  return lines
    .filter((line) => !line.url_path.endsWith('/events'))
    .map((line, index) => ({ ...line, seq: index + 1 }))
}

/**
 * Which model request (1-based) each drained steer reached. The trace's own `seq`
 * counts the event batches too, and how many of those there were is the flush
 * timer's decision, so the ordinal is the comparable claim.
 */
function steerOrdinals(run: { lines: TraceLine[], steerDeliveries: number[] }): number[] {
  const model = run.lines.filter((line) => line.url_path === '/api/v1/chat/completions').map((line) => line.seq)
  return run.steerDeliveries.map((seq) => model.indexOf(seq) + 1)
}

/**
 * One request, stripped of its position: what an unordered comparison keeps.
 *
 * Event batches are left out on purpose. Two model streams running at once means
 * the runtime's own flush timer decides how many events share one POST — a timing
 * detail, not behaviour. `events` (the sorted list of what was reported) is
 * compared instead.
 */
function requestFingerprint(line: TraceLine): string {
  return JSON.stringify({ method: line.method, url_path: line.url_path, body_sha256: line.body_sha256, headers: line.headers_of_interest })
}

function sortedFingerprints(lines: TraceLine[]): string[] {
  return lines
    .filter((line) => !line.url_path.endsWith('/events'))
    .map(requestFingerprint)
    .sort()
}

/** Two traces that must agree whatever order the requests were made in. */
function sameRequestsAnyOrder(left: TraceLine[], right: TraceLine[]): string | null {
  const a = sortedFingerprints(left)
  const b = sortedFingerprints(right)
  if (a.length !== b.length) return JSON.stringify({ length: { worker: a.length, selfhost: b.length } }, null, 2)
  for (const [index, line] of a.entries()) {
    if (line !== b[index]) return JSON.stringify({ index, worker: line, selfhost: b[index] }, null, 2)
  }
  return null
}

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
      // The turn itself, not just the harness: claimed, answered, reported. A
      // scheduled-fire scenario makes the backend's own calls first (the desired
      // schedules, then the enqueue), so the claim is the first line only when the
      // scenario has no schedule.
      if (!loadScenario(name).schedules?.length) {
        assert.equal(run.lines[0].url_path.endsWith('/claim'), true, 'the turn is claimed first')
      } else {
        assert.ok(paths(run).some((path) => path.endsWith('/scheduled-runs')), 'the schedule enqueued its run')
        assert.ok(run.lines.some((line) => line.url_path.endsWith('/claim')), 'the turn was claimed')
      }
      if (loadScenario(name).env?.OTEL_EXPORTER_OTLP_ENDPOINT) {
        // A traced run exports its spans after the terminal report and every
        // durable close, so the collector POST is its last outbound request.
        assert.equal(run.lines.at(-1)?.url_path, '/v1/traces', 'the OTLP export follows the terminal report')
        assert.ok(run.lines.some((line) => line.method === 'PATCH'), 'the run reports its terminal state')
      } else {
        assert.equal(run.lines.at(-1)?.method, 'PATCH', 'the run reports last')
      }
      assert.ok(paths(run).some((path) => path.startsWith('/api/v1/chat/completions')), 'a model request was made')
      assert.match(run.stream, /"type":"complete"/, 'the wake completed instead of erroring')
      if (name === 'delegate-task') {
        assert.equal(paths(run).filter(path => path.endsWith('/tools/delegate_task')).length, 1)
        assert.ok(!paths(run).some(path => path.endsWith('/mcp-token')))
      }
    } finally {
      await run.dispose()
    }
  })

  test(`${name}: replaying the scenario yields a byte-identical trace`, async () => {
    const first = await runScenario(loadScenario(name))
    const second = await runScenario(loadScenario(name))
    try {
      if (UNORDERED.has(name)) {
        // Same requests, possibly in another order: the run must be reproducible in
        // content even when it is not reproducible in interleaving.
        assert.equal(sameRequestsAnyOrder(first.lines, second.lines), null)
        assert.deepEqual(second.events, first.events, 'the same events, whatever batches they were cut into')
      } else {
        assert.equal(
          toJsonl(orderedLines(second.lines)),
          toJsonl(orderedLines(first.lines)),
          'timestamps, nonces and ids must not reach the trace',
        )
        assert.deepEqual(second.eventLog, first.eventLog, 'the same events, in the same order')
      }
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

test('two steers are delivered one boundary at a time and the turn answers both', async () => {
  // The default queue mode is one-at-a-time: the oldest accepted input is drained
  // at the next boundary and the rest stays in the durable inbox for the boundary
  // after it. Both corrections are answered inside the same run, so nothing was
  // dropped at the close and nothing became a turn of its own.
  const scenario = loadScenario('steered-two')
  const worker = await runScenario(scenario)
  const selfhost = await runSelfHostScenario(scenario)
  try {
    for (const run of [worker, selfhost]) {
      const model = run.lines.filter((line) => line.url_path === '/api/v1/chat/completions')
      assert.equal(model.length, 3, 'one request for the question, one per steer')
      // The first correction is drained into the second request and stays in the
      // transcript, so the third carries it again; the second correction is only in
      // the third. That is one delivery per boundary: the oldest at the first
      // boundary, the one left in the inbox at the next.
      assert.deepEqual(
        steerOrdinals(run),
        [2, 3, 3],
        'the oldest correction reaches the second request, the second one the third',
      )
      assert.deepEqual(run.steerRefusals, [{ accepted: true }, { accepted: true }], 'both were accepted')
      assert.match(run.stream, /"type":"complete"/)
    }
    assert.deepEqual(selfhost.eventLog, worker.eventLog, 'both hosts report the same events in the same order')
  } finally {
    await worker.dispose()
    await selfhost.dispose()
  }
})

test('a steer that arrives after the last boundary is refused, not swallowed', async () => {
  // The owner's follow-up lands while the terminal report is on the wire: the loop
  // has already made its last request, so accepting it would tell the relay the
  // turn has the text while no boundary of that run will ever read it.
  const worker = await runScenario(loadScenario('steered-late'))
  const selfhost = await runSelfHostScenario(loadScenario('steered-late'))
  try {
    for (const run of [worker, selfhost]) {
      const model = run.lines.filter((line) => line.url_path === '/api/v1/chat/completions')
      assert.equal(model.length, 1, 'the answer was one text turn: no further boundary exists')
      assert.deepEqual(run.steerRefusals, [{ accepted: false, error: 'STALE_RUN' }], 'the real inbox refuses it')
      assert.deepEqual(run.steerDeliveries, [], 'nothing was drained, because nothing could be')
    }
    // Both hosts answer the same thing, or one deployment loses the owner words.
    assert.deepEqual(selfhost.steerRefusals, worker.steerRefusals)
  } finally {
    await worker.dispose()
    await selfhost.dispose()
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
    const workerLines = workerRun.lines
    await workerRun.dispose()

    const selfhostRun = await runSelfHostScenario(scenario)
    try {
      assert.ok(workerLines.length > 0, 'the Worker trace must not be empty')
      // A turn that failed on the self-host side would produce a shorter trace,
      // and an equality test over two broken traces proves nothing.
      assert.match(selfhostRun.stream, /"type":"complete"/, 'the self-host turn must complete, not error')
      if (UNORDERED.has(name)) {
        const difference = sameRequestsAnyOrder(workerLines, selfhostRun.lines)
        assert.equal(difference, null, `${name}: the two hosts made different requests\n${difference}`)
        assert.deepEqual(selfhostRun.events, workerRun.events, 'the same events, whatever batches they were cut into')
      } else {
        const difference = firstDifference(orderedLines(workerLines), orderedLines(selfhostRun.lines))
        assert.equal(difference, null, `${name}: the traces differ at the first line below\n${difference}`)
        assert.deepEqual(selfhostRun.eventLog, workerRun.eventLog, 'the same events, in the same order')
        // The JSONL is the artifact both sides write; equality there is the claim.
        assert.equal(
          toJsonl(orderedLines(selfhostRun.lines)),
          toJsonl(orderedLines(workerLines)),
          'the two JSONL artifacts must be the same bytes',
        )
      }
      assert.deepEqual(steerOrdinals(selfhostRun), steerOrdinals(workerRun), 'the same steers reached the same requests')
      assert.deepEqual(selfhostRun.steerRefusals, workerRun.steerRefusals)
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
      if (UNORDERED.has(name)) {
        assert.equal(sameRequestsAnyOrder(first.lines, second.lines), null)
        assert.equal(second.jsonl.length > 0, true)
      } else {
        assert.equal(
          toJsonl(orderedLines(second.lines)),
          toJsonl(orderedLines(first.lines)),
          'ids, timestamps and nonces must not reach the self-host trace',
        )
        assert.deepEqual(second.eventLog, first.eventLog, 'the same events, in the same order')
      }
    } finally {
      await second.dispose()
    }
  })
}

// ---------------------------------------------------------------------------
// The scenarios that exist for a reason beyond "a turn ran".
// ---------------------------------------------------------------------------

test('scheduled-fire: the schedule enqueues its run before the turn, on both hosts', async () => {
  const scenario = loadScenario('scheduled-fire')
  const worker = await runScenario(scenario)
  const selfhost = await runSelfHostScenario(scenario)
  try {
    for (const run of [worker, selfhost]) {
      const call = (suffix: string) => run.lines.findIndex((line) => line.url_path.endsWith(suffix))
      const desired = call('/schedules')
      const enqueued = call('/scheduled-runs')
      const claimed = call('/claim')
      assert.ok(desired >= 0, 'the object read the desired schedules the backend owns')
      assert.ok(enqueued >= 0, 'the due occurrence was enqueued')
      assert.ok(claimed > enqueued, 'the enqueue happened before the turn it caused')
      assert.match(run.stream, /"type":"complete"/, 'the turn the schedule belongs to completed')
    }
    // The armed instant is this run's clock, so only the shape is comparable: the
    // trace normalizes it to <ts> on both sides (and the diff test above proves the
    // two hosts produced the same line for it).
    assert.equal(worker.lines.filter((line) => line.url_path.endsWith('/scheduled-runs')).length, 1, 'exactly one occurrence fired')
  } finally {
    await worker.dispose()
    await selfhost.dispose()
  }
})

test('two-subagents: both children reach the provider on their own request', async () => {
  const scenario = loadScenario('two-subagents')
  const worker = await runScenario(scenario)
  const selfhost = await runSelfHostScenario(scenario)
  try {
    const modelRequests = (run: { lines: TraceLine[] }) =>
      run.lines.filter((line) => line.url_path.startsWith('/api/v1/chat/completions')).length
    // The thread's name, the parent's first step, one request per child, then the
    // parent's answer.
    assert.equal(modelRequests(worker), 5, 'both children were asked, and the parent answered after them')
    assert.equal(modelRequests(selfhost), 5)
    for (const run of [worker, selfhost]) {
      assert.match(run.stream, /"type":"complete"/)
    }
  } finally {
    await worker.dispose()
    await selfhost.dispose()
  }
})

test('approval-resume: the parked call runs once after the approved re-dispatch, on both hosts', async () => {
  const scenario = loadScenario('approval-resume')
  const worker = await runScenario(scenario)
  const selfhost = await runSelfHostScenario(scenario)
  try {
    for (const run of [worker, selfhost]) {
      // Two wakes: two MCP handshakes (initialize/initialized/tools-list), and
      // exactly one tools/call — the parked call did not run before approval.
      const mcp = run.lines.filter((line) => line.url_path === '/mcp')
      assert.equal(mcp.length, 7, 'two MCP handshakes and one fenced tool call')
      const requests = run.eventLog.filter((entry) => entry.startsWith('approval.requested:'))
      assert.equal(requests.length, 2, 'the park event is emitted, then its duplicate probe resumes')
      const results = run.eventLog.filter((entry) => entry.startsWith('tool.result:'))
      assert.equal(results.length, 1, 'the resumed call reports exactly one tool result')
      assert.match(results[0], /delete_device/)
      assert.match(run.stream, /"type":"complete"/)
      assert.equal(run.lines.at(-1)?.method, 'PATCH', 'the resumed run reported its terminal state')
    }
    assert.deepEqual(selfhost.eventLog, worker.eventLog, 'both hosts report the same events in the same order')
  } finally {
    await worker.dispose()
    await selfhost.dispose()
  }
})

test('multimodal-turn: attachments reach the model and an MCP image becomes an image event, on both hosts', async () => {
  const scenario = loadScenario('multimodal-turn')
  const worker = await runScenario(scenario)
  const selfhost = await runSelfHostScenario(scenario)
  try {
    for (const run of [worker, selfhost]) {
      const model = run.lines.filter((line) => line.url_path === '/api/v1/chat/completions')
      assert.equal(model.length, 2, 'one request with the attachments, one after the snapshot tool result')
      const images = run.eventLog.filter((entry) => entry.startsWith('image:'))
      assert.equal(images.length, 1, 'the MCP image produced exactly one image event')
      assert.match(images[0], /"media_type":"image\/png"/)
      assert.match(run.stream, /"type":"complete"/)
    }
    assert.deepEqual(selfhost.eventLog, worker.eventLog, 'both hosts report the same events in the same order')
  } finally {
    await worker.dispose()
    await selfhost.dispose()
  }
})

test('attachment-tools-turn: search_attachment and read_attachment answer on both hosts', async () => {
  const scenario = loadScenario('attachment-tools-turn')
  const worker = await runScenario(scenario)
  const selfhost = await runSelfHostScenario(scenario)
  try {
    for (const run of [worker, selfhost]) {
      const model = run.lines.filter((line) => line.url_path === '/api/v1/chat/completions')
      assert.equal(model.length, 3, 'search, read, then the answer')
      const results = run.eventLog.filter((entry) => entry.startsWith('tool.result:'))
      assert.equal(results.length, 2, 'each attachment tool answered the model')
      assert.match(results[0] || '', /search_attachment/)
      assert.match(results[1] || '', /read_attachment/)
      assert.match(run.stream, /"type":"complete"/)
    }
    assert.deepEqual(selfhost.eventLog, worker.eventLog, 'both hosts report the same events in the same order')
  } finally {
    await worker.dispose()
    await selfhost.dispose()
  }
})

test('memory-turn: save, get and search run against the local chat DB on both hosts', async () => {
  const scenario = loadScenario('memory-turn')
  const worker = await runScenario(scenario)
  const selfhost = await runSelfHostScenario(scenario)
  try {
    for (const run of [worker, selfhost]) {
      const model = run.lines.filter((line) => line.url_path === '/api/v1/chat/completions')
      assert.equal(model.length, 4, 'save, get, search, then the answer')
      const results = run.eventLog.filter((entry) => entry.startsWith('tool.result:'))
      assert.equal(results.length, 3, 'each memory action answered the model')
      for (const result of results) assert.match(result, /"name":"memory"/)
      assert.match(run.stream, /"type":"complete"/)
    }
    assert.deepEqual(selfhost.eventLog, worker.eventLog, 'both hosts report the same events in the same order')
  } finally {
    await worker.dispose()
    await selfhost.dispose()
  }
})

test('traced-mcp-turn: one OTLP export follows the terminal report, on both hosts', async () => {
  const scenario = loadScenario('traced-mcp-turn')
  const worker = await runScenario(scenario)
  const selfhost = await runSelfHostScenario(scenario)
  try {
    for (const run of [worker, selfhost]) {
      const exports = run.lines.filter((line) => line.url_path === '/v1/traces')
      assert.equal(exports.length, 1, 'one export per turn')
      assert.equal(exports[0].method, 'POST')
      const patch = run.lines.findIndex((line) => line.method === 'PATCH')
      const exported = run.lines.findIndex((line) => line.url_path === '/v1/traces')
      assert.ok(patch >= 0, 'the terminal report was sent')
      assert.ok(exported > patch, 'the export follows the terminal report')
      assert.match(run.stream, /"type":"complete"/)
    }
    assert.deepEqual(selfhost.eventLog, worker.eventLog, 'both hosts report the same events in the same order')
  } finally {
    await worker.dispose()
    await selfhost.dispose()
  }
})

test('two-agents: two turns on two agents are claimed and reported independently', async () => {
  const scenario = loadScenario('two-agents')
  const worker = await runScenario(scenario)
  const selfhost = await runSelfHostScenario(scenario)
  try {
    for (const run of [worker, selfhost]) {
      const claims = run.lines.filter((line) => line.url_path.endsWith('/claim'))
      const reports = run.lines.filter((line) => line.method === 'PATCH')
      assert.equal(claims.length, 2, 'each agent claimed its own turn')
      // The claim body is an empty object; which object claimed is in the path.
      assert.notEqual(claims[0].url_path, claims[1].url_path, 'the two claims are for different agents')
      assert.equal(reports.length, 2, 'each agent reported its own run')
      // Both streams carried a completion: neither wake waited for the other to fail.
      assert.equal(run.stream.match(/"type":"complete"/g)?.length, 2, 'both turns completed')
    }
  } finally {
    await worker.dispose()
    await selfhost.dispose()
  }
})

for (const name of OUTBOUND_SCENARIOS) {
  test(`${name}: the socket transport sends exactly what the published URL does`, async () => {
    const scenario = loadScenario(name)
    // Sequential: each half owns this process's `globalThis.fetch` in turn.
    const inbound = await runSelfHostScenario(scenario)
    const inboundJsonl = toJsonl(orderedLines(inbound.lines))
    const inboundEvents = inbound.eventLog
    assert.match(inbound.stream, /"type":"complete"/, 'the inbound turn must complete first')
    await inbound.dispose()

    const outbound = await runSelfHostScenario(scenario, { transport: 'outbound' })
    try {
      assert.match(outbound.stream, /"type":"complete"/, 'the outbound turn must complete, not error')
      // The envelope changed — frames on a socket instead of an HTTP response —
      // and nothing else did: the same signed wake produced the same requests, in
      // the same order, with the same bodies, and reported the same events.
      assert.equal(toJsonl(orderedLines(outbound.lines)), inboundJsonl, 'the transport must not change what the runtime sends')
      assert.deepEqual(outbound.eventLog, inboundEvents, 'the transport must not change what the runtime reports')
    } finally {
      await outbound.dispose()
    }
  })
}
