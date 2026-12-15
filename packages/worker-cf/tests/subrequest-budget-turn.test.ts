/**
 * A turn that runs out of the invocation's subrequest budget ends with what it
 * already has instead of dying.
 *
 * The deployment runs with the Workers Free floor (50 subrequests per request),
 * so a tool-heavy turn can spend the essential tier. The terminal run report is
 * reserved per run before the claim, so the report itself is never at risk — the
 * answer is. These tests pin all three halves: a tool call the budget cannot pay
 * for answers the model with the limit instead of throwing, a step that cannot be
 * paid for reports the partial answer with `SUBREQUEST_BUDGET`, and a turn that
 * stays inside the budget is unchanged.
 *
 * Everything is local (see tests/support/worker-harness.ts).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completionText,
  completionToolCall,
  completionToolCalls,
  installMockBackend,
  MODEL_API_KEY,
  MODEL_BASE,
  MCP_URL,
  runWake,
} from './support/worker-harness.ts'
import { executeTurnPi } from '../src/pi/engine.ts'
import { SubrequestBudget, SubrequestBudgetExhaustedError, SUBREQUEST_BUDGET_SPENT_TEXT } from '../src/runtime/subrequest-budget.ts'
import type { Claim, EventStream } from '../src/index.ts'

const TOOL_OUTPUT = 'living-room-sensor (online), garage-door (offline)'
const CHATTER = 'Checking the device list first.'
const ANSWER = 'Two devices: living-room-sensor is online, garage-door is offline.'
/** Words that would make a platform limit read as a bill. */
const MONEY = /credit|billing|bill|charge|charged|paid|payment|money|cost|quota|top.?up/i

/**
 * The budget is per invocation, so the number that makes the loop run out has to
 * clear the wake itself (authorization, claim, MCP connect, journal reads: ~10
 * slots) and still stop before MAX_STEPS below. The assertions never depend on
 * where exactly the cut lands.
 */
const BUDGET = 34
const STEPS = 16

test('a turn that runs out of subrequest budget reports the answer it already has', async () => {
  // Every step asks for the same read-only tool and says one line of text, so the
  // turn is always mid tool-loop when the budget goes, and the last thing the
  // model said is what the report has to carry.
  const completions = Array.from({ length: STEPS + 1 }, (_, index) =>
    completionToolCall(`call_budget_${index}`, 'list_devices', { limit: 5 }, CHATTER))
  for (const engine of ['pi', 'builtin'] as const) {
    const mock = installMockBackend({
      engine,
      completions,
      toolOutput: TOOL_OUTPUT,
      env: { SUBREQUEST_BUDGET: String(BUDGET), MAX_STEPS: String(STEPS) },
    })
    try {
      await runWake(mock.env)

      // A claimed run always reports: the reservation pays for this PATCH even
      // though the loop above spent everything else.
      assert.equal(mock.patches.length, 1, `${engine}: one terminal report`)
      const report = mock.patches[0].body as Record<string, any>
      assert.equal(report.status, 'failed', `${engine}: a cut turn is not a success`)
      assert.equal(report.error_code, 'SUBREQUEST_BUDGET', `${engine}: the limit is named`)
      assert.equal(report.content, CHATTER, `${engine}: the report carries what the model produced`)
      assert.equal(report.output, CHATTER, `${engine}: content and output stay in step`)
      assert.equal(report.tool_loop_hit, false, `${engine}: MAX_STEPS did not end this turn`)

      const message = String(report.error_message)
      assert.match(message, new RegExp(`${BUDGET} subrequests`), `${engine}: the message names the limit`)
      assert.match(message, /cut short/i, `${engine}: the message says the answer stopped there`)
      assert.match(message, /kept/i, `${engine}: the message says what was produced survived`)
      assert.doesNotMatch(message, MONEY, `${engine}: a Worker platform limit is not a bill`)

      // The turn really was mid tool-loop: work ran, and it could not finish.
      assert.ok(mock.toolCalls.length >= 1, `${engine}: at least one tool ran`)
      assert.ok(mock.toolCalls.length < STEPS, `${engine}: the budget, not the step guard, ended the loop`)
    } finally {
      mock.restore()
    }
  }
})

test('a tool call the budget cannot pay for answers the model instead of throwing', async () => {
  // What a spent invocation looks like from inside a tool: the request it needs
  // cannot be charged, so nothing runs and nothing is invented. The refusal is
  // simulated on the MCP call so the turn has one tool call to refuse and can still
  // answer — the pool itself only runs out mid-step, which the test above covers.
  for (const engine of ['pi', 'builtin'] as const) {
    const mock = installMockBackend({
      engine,
      completions: [completionToolCall('call_a', 'list_devices', { limit: 5 }, CHATTER), completionText(ANSWER)],
      toolOutput: TOOL_OUTPUT,
    })
    const mocked = globalThis.fetch
    globalThis.fetch = async (input: any, init: any = {}) => {
      const url = String(typeof input === 'string' ? input : input?.url ?? input)
      if (url.startsWith(MCP_URL) && String(init?.body || '').includes('tools/call')) {
        throw new SubrequestBudgetExhaustedError('subrequest budget spent (essential)')
      }
      return mocked(input, init)
    }
    try {
      await runWake(mock.env)

      // The tool was never reached: nothing ran, so nothing can be reported as if it had.
      assert.deepEqual(mock.toolCalls, [], `${engine}: the refused call never reached the tool`)

      // The refusal is a tool result the model reads, not a thrown turn failure.
      const result = mock.events.find((event) => event.type === 'tool.result')
      assert.ok(result, `${engine}: the call still has a result`)
      const payload = JSON.parse(result.content)
      const text = String(payload.summary ?? payload.error ?? '')
      assert.match(text, /Worker subrequest budget is spent/, `${engine}: the model reads the limit`)
      assert.match(text, /no further tool will run/, `${engine}: the turn is over for tools`)
      assert.match(text, /answer with what you already have/, `${engine}: the only honour-able instruction`)
      assert.doesNotMatch(text, MONEY, `${engine}: the limit is not a bill`)

      // And the model then answers with what it has, instead of the run dying.
      const followUp = JSON.parse(mock.completions[1] || '{}')
      const toolMessage = (followUp.messages || []).find((message: any) => message.role === 'tool')
      assert.ok(toolMessage, `${engine}: the refusal reaches the next request`)
      assert.equal(toolMessage.content, SUBREQUEST_BUDGET_SPENT_TEXT, `${engine}: as the sentence, verbatim`)
      assert.equal(mock.patches[0].body.status, 'succeeded', `${engine}: the turn still ends with an answer`)
      assert.equal(mock.patches[0].body.content, ANSWER)
    } finally {
      mock.restore()
    }
  }
})

test('a tool call refused before dispatch never runs and ends the turn with what it has', async () => {
  // A step the invocation can pay for, whose tool then spends the rest: the next
  // call in the same assistant message has no subrequest to run on. The refusal is
  // per call and leaves the model a result it can act on.
  const budget = new SubrequestBudget(200)
  let toolRuns = 0
  const client = {
    tools: [{ name: 'list_devices', description: 'List the devices of this workspace.', inputSchema: { type: 'object' } }],
    async call() {
      toolRuns += 1
      while (budget.allows('essential')) budget.take('essential')
      return TOOL_OUTPUT
    },
  }
  const pushed: Array<{ type: string, content: string }> = []
  const events = {
    isCancelled: false,
    push() {},
    async pushAndFlush(type: string, content = '') { pushed.push({ type, content }) },
    async pushDelta() {},
    async pushThinkingDelta() {},
    async pushToolCallDelta() {},
    async flush() {},
  } as unknown as EventStream
  const claim = {
    message: { id: 41, content: 'Which devices are online?' },
    run_id: '11111111-2222-4333-8444-555555555555',
    conversation_id: '99999999-2222-4333-8444-555555555555',
    history: [],
    task_prompt: 'Answer with the workspace device list.',
    model: 'openai/gpt-4o-mini',
    provider: 'openrouter',
    model_base_url: MODEL_BASE,
    model_protocol: 'openai',
    config_revision: 1,
    mcp_enabled: true,
  } as Claim
  const mock = installMockBackend({
    completions: [
      completionToolCalls([
        { id: 'call_a', name: 'list_devices', args: { limit: 5 } },
        { id: 'call_b', name: 'list_devices', args: { limit: 5 } },
      ], CHATTER),
      completionText(ANSWER),
    ],
    toolOutput: TOOL_OUTPUT,
  })
  try {
    const turn = await executeTurnPi('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', claim, events, {
      connection: { protocol: 'openai', baseUrl: MODEL_BASE, apiKey: MODEL_API_KEY, maxTokens: 512, reasoningEffort: '' },
      connectMcp: async () => client as any,
      requestTool: async () => ({ status: 200, body: '{}' }),
      maxSteps: 8,
      // One call at a time: this test is about a call queued behind one that spends
      // the whole allowance, which is only reachable when calls do not overlap.
      toolConcurrency: 1,
      budget,
      durability: { steering: null, journal: null, replaySafe: () => false, effect: () => 'read' },
    })

    // The second call was refused before dispatch, so only the first one ran.
    assert.equal(toolRuns, 1, 'the refused call never reached the tool')
    const results = pushed.filter((event) => event.type === 'tool.result').map((event) => JSON.parse(event.content))
    assert.equal(results.length, 2, 'both calls have a result')
    assert.equal(results[0].summary, TOOL_OUTPUT, 'the first call keeps the real output')
    assert.equal(results[1].summary, SUBREQUEST_BUDGET_SPENT_TEXT, 'the refused call reads as the limit')

    // The next step cannot be paid for, so the turn ends with what it produced.
    assert.equal(turn.budgetExhausted, true)
    assert.equal(turn.content, CHATTER)
    assert.equal(turn.toolLoopHit, false)
  } finally {
    mock.restore()
  }
})

test('a turn with budget left is unchanged', async () => {
  const toolTurn = completionToolCall('call_list_devices', 'list_devices', { limit: 5 }, CHATTER)
  for (const engine of ['pi', 'builtin'] as const) {
    const mock = installMockBackend({ engine, completions: [toolTurn, completionText(ANSWER)], toolOutput: TOOL_OUTPUT })
    try {
      await runWake(mock.env)
      assert.deepEqual(
        mock.patches[0].body,
        { status: 'succeeded', content: ANSWER, output: ANSWER, tool_loop_hit: false },
        `${engine}: the same turn, the same report`,
      )
      assert.deepEqual(mock.toolCalls, ['list_devices'], `${engine}: the tool ran once`)
      assert.equal(
        mock.events.some((event) => /subrequest budget/i.test(event.content)),
        false,
        `${engine}: nothing about the budget reaches a turn that stayed inside it`,
      )
      assert.equal(mock.completions.length, 2, `${engine}: one model request per step`)
      assert.ok(mock.requests.some((request) => request.url.startsWith(MODEL_BASE)), `${engine}: the provider was called`)
    } finally {
      mock.restore()
    }
  }
})
