/**
 * Permanent internal tools: Clairic extraction, Jev decisions, monitoring tasks
 * and follow-up tasks.
 *
 * These are runtime features, not user MCP configuration, so the runtime
 * registers them without a user MCP server. The tests pin the two paths they
 * travel: `manage_agent_monitors` and `manage_agent_followups` resolve through
 * this run's MCP client (the backend serves tools of the same name and validates
 * the operation), while the paid tools stay on the run's runtime HTTP surface
 * (`POST …/runs/:run_id/tools/:tool`). They also pin what is refused before a
 * paid or lasting call, and how a refusal is worded for the model.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { McpClient } from '../src/index.ts'
import {
  CLAIRIC_MODEL_TOOL,
  CLAIRIC_TOOL,
  FOLLOWUP_ACTIONS,
  FOLLOWUP_TOOL,
  JEV_MODEL_TOOL,
  JEV_TOOL,
  MAX_BODY_BYTES,
  MAX_FIELDS,
  MAX_REQUEST_BYTES,
  MAX_STATE_BYTES,
  MONITOR_ACTIONS,
  MONITOR_ALL_KINDS,
  MONITOR_MAX_CONDITIONS,
  MONITOR_TOOL,
  RECALL_TOOL,
  RENAME_TOOL,
  RESUME_TOOL,
  createAgentRuntimeTools,
  mcpToolErrorText,
  mergeInternalTools,
  splitTurnTools,
} from '../src/pi/agent-tools.ts'
import { ToolEvidenceLedger } from '../src/runtime/tool-evidence.ts'
import { SET_EXPRESSION_TOOL } from '../src/pi/expression.ts'
import { REPORT_FINDINGS_TOOL } from '../src/pi/findings.ts'

const AGENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const RUN_ID = '11111111-2222-4333-8444-555555555555'
const TOOL_PATH = `/agents/${AGENT_ID}/runs/${RUN_ID}/tools`
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** One Clairic request: a state block plus typed output columns. */
const CLAIRIC_OK = {
  state: 'pump A: ON since 09:00, flow 1.4 L/min, tank 38%, last service note "valve replaced 2026-12-01"',
  fields: { maintenance: { type: 'text' } },
}

/** One Jev request: typed questions over validated evidence. */
const JEV_OK = {
  state: 'pump A ON 30 min. flow 1.4 L/min. tank 38% and stable. connection stable.',
  questions: {
    leak: {
      type: 'choice',
      instructions: 'Is the pump showing a leak?',
      criteria: { choices: ['normal', 'leak', 'insufficient evidence'] },
    },
  },
}

const MONITOR_ID = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
const FOLLOWUP_ID = 'cccccccc-2222-4333-8444-555555555555'
const DEVICE_ID = 'dddddddd-eeee-ffff-aaaa-bbbbbbbbbbbb'
const ENTITY_ID = 'eeeeeeee-ffff-aaaa-bbbb-cccccccccccc'
const ENTITY_ID_2 = 'ffffffff-aaaa-bbbb-cccc-dddddddddddd'
const ENTITY_ID_3 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const ENTITY_ID_4 = '99999999-8888-7777-6666-555555555555'
const ENTITY_ID_5 = '88888888-7777-6666-5555-444444444444'

const MONITOR_OK = {
  name: 'Pump A overheating',
  instruction: 'Warn me when pump A outlet temperature goes above 60°C.',
  kind: 'threshold',
  device_id: DEVICE_ID,
  entity_id: ENTITY_ID,
  operator: 'gt',
  value: '60',
}

/** Two entities of one device, composed into one rule. */
const MONITOR_CONDITIONS = [
  { entity_id: ENTITY_ID, operator: 'gt', value: '60' },
  { entity_id: ENTITY_ID_2, operator: 'lt', value: '20' },
]

/** One adaptive proposal: the reason it exists and the knobs inside the runtime's bounds. */
const STRATEGY_OK = {
  reason: 'learn pump A outlet temperature so drift is noticed before it crosses 60C',
  lookback_seconds: 604_800,
  min_samples: 30,
  multiplier: 4,
}

/** One activation: the exact version a proposal returned, read at one rule revision. */
const STRATEGY_ACTIVATION_OK = { strategy_version: 2, expected_version: 3 }

/** The product example: wait, read the flow, propose switching the pump off if it is still low. */
const FOLLOWUP_OK = {
  monitor_id: MONITOR_ID,
  name: 'Pump leak check',
  instruction: 'if the pump runs dry, switch it off and tell me',
  steps: [
    {
      name: 'check flow after the pump has run',
      wait_seconds: 1800,
      max_attempts: 3,
      recheck_seconds: 600,
      entity_key: 'flow_rate',
      operator: 'lt',
      value: '2',
      action: { kind: 'control', entity_key: 'pump_switch', value: '0' },
      on_mismatch: 'retry',
    },
  ],
}

/** A plan that only reports: no action, and it never touches a device. */
const FOLLOWUP_REPORT_ONLY = {
  monitor_id: MONITOR_ID,
  name: 'Check the flow',
  instruction: 'tell me the flow once the pump has run for half an hour',
  steps: [{ name: 'look once', wait_seconds: 1800 }],
}

interface Sent {
  path: string
  body: Record<string, unknown>
}

/** One data-tool call this run sent over MCP: the backend's tool name and its arguments. */
interface McpCall {
  tool: string
  body: Record<string, unknown>
}

type Reply = { status?: number, body?: unknown } | Error

/**
 * A stand-in for the run-scoped backend request: records what the tool sent and
 * answers with the queued replies. The last reply repeats, so a test that asserts
 * "no retry" also proves no further request was made.
 */
function recorder(...replies: Reply[]) {
  const sent: Sent[] = []
  const request = async (path: string, body: Record<string, unknown>) => {
    sent.push({ path, body })
    const next = replies.length > 1 ? replies.shift()! : (replies[0] ?? { status: 200, body: { ok: true } })
    if (next instanceof Error) throw next
    return { status: next.status ?? 200, body: JSON.stringify(next.body ?? {}) }
  }
  return { request, sent }
}

/**
 * A stand-in for this run's own MCP client, answering the way the backend's MCP
 * proxy does: a success is `{status_code, body}` as text, a refusal is the tool
 * error `{status_code, error, message}` that `call()` throws. The last reply
 * repeats, so a test that asserts "one call" also proves nothing was resent.
 */
function mcpRecorder(...replies: Reply[]) {
  const sent: McpCall[] = []
  const client = {
    tools: [],
    async call(tool: string, body: Record<string, unknown>): Promise<string> {
      sent.push({ tool, body })
      const next = replies.length > 1 ? replies.shift()! : (replies[0] ?? { status: 200, body: {} })
      if (next instanceof Error) throw next
      const status = next.status ?? 200
      const payload = (next.body ?? {}) as Record<string, unknown>
      if (status >= 400) throw new Error(JSON.stringify({ status_code: status, ...payload }))
      return JSON.stringify({ status_code: status, body: payload })
    },
  } as unknown as McpClient
  return { client, sent }
}

function tool(tools: AgentTool[], name: string): AgentTool {
  const found = tools.find((item) => item.name === name)
  assert.ok(found, `${name} is not registered`)
  return found!
}

function resultText(result: { content: unknown[] }): string {
  return (result.content as { type: string, text?: string }[])
    .filter((block) => block.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('\n')
}

function toolsWith(...replies: Reply[]): { tools: AgentTool[], sent: Sent[] } {
  const { request, sent } = recorder(...replies)
  return { tools: createAgentRuntimeTools({ agentId: AGENT_ID, runId: RUN_ID, request }), sent }
}

/** The same factory, over this run's MCP client: the data tools' path. */
function mcpTools(...replies: Reply[]): { tools: AgentTool[], sent: McpCall[] } {
  const { client, sent } = mcpRecorder(...replies)
  return { tools: createAgentRuntimeTools({ agentId: AGENT_ID, runId: RUN_ID, request: recorder().request, mcp: client }), sent }
}

/** The same factory one lane over: the turn passes the claim's lane into it. */
function toolsForLane(lane: string | undefined, ...replies: Reply[]): { tools: AgentTool[], sent: Sent[] } {
  const { request, sent } = recorder(...replies)
  return { tools: createAgentRuntimeTools({ agentId: AGENT_ID, runId: RUN_ID, request, lane }), sent }
}

function mcpToolsForLane(lane: string | undefined, ...replies: Reply[]): { tools: AgentTool[], sent: McpCall[] } {
  const { client, sent } = mcpRecorder(...replies)
  return { tools: createAgentRuntimeTools({ agentId: AGENT_ID, runId: RUN_ID, request: recorder().request, mcp: client, lane }), sent }
}

/** The action vocabulary the model is offered for this run. */
function monitorActionEnum(tools: AgentTool[]): string[] {
  const schema = tool(tools, MONITOR_TOOL).parameters as { properties: { action: { enum: string[] } } }
  return schema.properties.action.enum
}

/** The follow-up vocabulary, which has no word for approving a control. */
function followupActionEnum(tools: AgentTool[]): string[] {
  const schema = tool(tools, FOLLOWUP_TOOL).parameters as { properties: { action: { enum: string[] } } }
  return schema.properties.action.enum
}

async function rejection(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run()
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  throw new Error('the call was expected to be refused')
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

test('a turn gets the permanent tools whether or not MCP is connected', () => {
  // The names the model reads are the public ones — the vendor is not in them and
  // neither is the wire id. Behind each alias the backend keeps serving the tool
  // under that id (`…/tools/:tool`), so the price catalogue and the journal keys
  // are unchanged.
  assert.deepEqual(
    toolsWith().tools.map((item) => item.name),
    [CLAIRIC_MODEL_TOOL, JEV_MODEL_TOOL, MONITOR_TOOL, FOLLOWUP_TOOL, RESUME_TOOL, SET_EXPRESSION_TOOL, REPORT_FINDINGS_TOOL, RENAME_TOOL],
  )
  assert.deepEqual(
    [CLAIRIC_MODEL_TOOL, JEV_MODEL_TOOL, MONITOR_TOOL, FOLLOWUP_TOOL, RESUME_TOOL, SET_EXPRESSION_TOOL, REPORT_FINDINGS_TOOL, RENAME_TOOL],
    ['data_reader', 'decision_assistant', 'manage_agent_monitors', 'manage_agent_followups', 'resume_deferred_step', 'set_expression', 'report_findings', 'rename_thread'],
  )
  // The internal ids are what the request path and the journal key on (plan
  // decision 3): they are pinned here so no rename can arrive as a refactor.
  assert.deepEqual([CLAIRIC_TOOL, JEV_TOOL], ['clairic_extract', 'jev_decide'])
})

test('recall_thread is offered only when this workspace has chat storage', () => {
  const { request } = recorder()
  const withoutChat = createAgentRuntimeTools({ agentId: AGENT_ID, runId: RUN_ID, request })
  assert.equal(withoutChat.some((tool) => tool.name === RECALL_TOOL), false)

  const withChat = createAgentRuntimeTools({
    agentId: AGENT_ID,
    runId: RUN_ID,
    request,
    chat: { db: {} as D1Database, workspaceId: AGENT_ID, agentId: AGENT_ID, conversationId: AGENT_ID },
  })
  // It reads D1 directly, so the tool exists even though no runtime endpoint can
  // answer it: the contract is local, not `…/tools/:tool`.
  assert.equal(withChat.some((tool) => tool.name === RECALL_TOOL), true)
})

/** A stand-in for an MCP-provided tool: only the name matters to the merge. */
function namedTool(name: string, description = 'mcp'): AgentTool {
  return { name, label: name, description, parameters: {}, execute: async () => ({ content: [], details: {} }) }
}

test('a sub-agent never receives the permanent tools', () => {
  const { tools } = toolsWith()
  const split = splitTurnTools([namedTool('list_devices')], tools)

  assert.deepEqual(split.delegable.map((item) => item.name), ['list_devices'])
  // The two paid tools are not in either set, under either of their names: they
  // exist only once the skill the backend sent is loaded (tests/skill-unlock.test.ts
  // owns that contract).
  assert.equal(split.parent.some((item) => item.name === CLAIRIC_MODEL_TOOL), false)
  assert.equal(split.parent.some((item) => item.name === JEV_MODEL_TOOL), false)
  assert.equal(split.parent.some((item) => item.name === CLAIRIC_TOOL), false)
  assert.equal(split.parent.some((item) => item.name === JEV_TOOL), false)
  assert.deepEqual(
    split.parent.map((item) => item.name),
    ['list_devices', MONITOR_TOOL, FOLLOWUP_TOOL, RESUME_TOOL, SET_EXPRESSION_TOOL, REPORT_FINDINGS_TOOL, RENAME_TOOL],
  )
})

test('an MCP tool cannot shadow a permanent tool', () => {
  const base = [namedTool(JEV_MODEL_TOOL, 'workspace server'), namedTool(CLAIRIC_TOOL, 'workspace server'), namedTool('list_devices')]
  const internal = [namedTool(JEV_TOOL, 'runtime'), namedTool(CLAIRIC_TOOL, 'runtime')]

  // Internal wins: the runtime tool is the one that stands behind that name, so a
  // workspace MCP server can neither duplicate nor replace it.
  assert.deepEqual(
    mergeInternalTools(base, internal).map((item) => item.name),
    [JEV_MODEL_TOOL, 'list_devices', JEV_TOOL, CLAIRIC_TOOL],
  )
  // ... and neither the shadowed name nor the reserved ones are delegable.
  assert.deepEqual(splitTurnTools(base, internal).delegable.map((item) => item.name), ['list_devices'])
})

// ---------------------------------------------------------------------------
// Clairic extraction
// ---------------------------------------------------------------------------

test('clairic_extract posts the extraction request for this run', async () => {
  const { tools, sent } = toolsWith({
    body: {
      model: 'clairic-27b',
      answers: { maintenance: { type: 'text', value: 'valve replaced 2026-12-01' } },
      usage: { passes: 1 },
      request_id: 'echoed',
    },
  })

  const result = await tool(tools, CLAIRIC_MODEL_TOOL).execute('call_1', CLAIRIC_OK)

  assert.equal(sent.length, 1)
  assert.equal(sent[0].path, `${TOOL_PATH}/clairic_extract`)
  assert.match(String(sent[0].body.request_id), UUID, 'every call carries an id the backend bills once')
  assert.equal(sent[0].body.state, CLAIRIC_OK.state)
  assert.deepEqual(sent[0].body.fields, CLAIRIC_OK.fields)
  // The answer is read back verbatim: the model checks fields, units and time.
  assert.match(resultText(result), /clairic-27b/)
  assert.match(resultText(result), /valve replaced 2026-12-01/)
})

test('clairic_extract refuses what the model cannot answer as asked, before paying', async () => {
  const manyFields = Object.fromEntries(
    Array.from({ length: MAX_FIELDS + 1 }, (_, index) => [`f${index}`, { type: 'number' }]),
  )
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['no state', { fields: { a: { type: 'number' } } }, /state/],
    ['blank state', { state: '   ', fields: { a: { type: 'number' } } }, /state/],
    ['no fields', { state: 'x' }, /fields/],
    ['too many fields', { state: 'x', fields: manyFields }, new RegExp(String(MAX_FIELDS))],
    ['unknown field type', { state: 'x', fields: { a: { type: 'vibes' } } }, /type/],
    // One text field per request: every text column is its own billed pass.
    ['two text fields', { state: 'x', fields: { a: { type: 'text' }, b: { type: 'text' } } }, /text/],
    ['enum without values', { state: 'x', fields: { a: { type: 'enum' } } }, /enum/],
    ['estimate without bounds', { state: 'x', fields: { a: { type: 'estimate' } } }, /min/],
    ['forecast without horizon', { state: 'x', fields: { a: { type: 'forecast', min: 0, max: 100 } } }, /horizon/],
    ['state too large', { state: 'x'.repeat(MAX_STATE_BYTES + 1), fields: { a: { type: 'number' } } }, new RegExp(String(MAX_STATE_BYTES))],
  ]

  for (const [label, params, expected] of cases) {
    const { tools, sent } = toolsWith()
    const error = await rejection(() => tool(tools, CLAIRIC_MODEL_TOOL).execute('call_refused', params))
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: a refused request is never sent, so it is never billed`)
  }
})

test('the paid request bounds are the backend\'s bytes, not characters', async () => {
  // services/data_agent_tool_service.go counts UTF-8 bytes: 24,000 for `state`
  // (alwaysOnToolDefaultMaxStateBytes). A character count let a non-ASCII block
  // through, and the refusal arrived only after the request had been sent.
  const overBytes = { state: 'é'.repeat(MAX_STATE_BYTES / 2 + 1), fields: { a: { type: 'number' } } }
  const refused = toolsWith()
  const error = await rejection(() => tool(refused.tools, CLAIRIC_MODEL_TOOL).execute('call_bytes', overBytes))
  assert.match(error.message, new RegExp(String(MAX_STATE_BYTES)))
  assert.equal(refused.sent.length, 0)

  // At the bound it is one call that really goes out: the bound must not refuse
  // the largest state the backend itself accepts.
  const atBound = toolsWith()
  await tool(atBound.tools, CLAIRIC_MODEL_TOOL).execute('call_bound', {
    state: 'x'.repeat(MAX_STATE_BYTES),
    fields: { a: { type: 'number' } },
  })
  assert.equal(atBound.sent.length, 1)
  assert.equal(new TextEncoder().encode(String(atBound.sent[0].body.state)).length, MAX_STATE_BYTES)
})

/** The backend counts bytes, not characters. */
function bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

/** `fields` whose own JSON is exactly `total` bytes: one text column, padded. */
function fieldsOfSize(total: number): Record<string, unknown> {
  const pad = total - bytes(JSON.stringify({ maintenance: { type: 'text', instructions: '' } }))
  return { maintenance: { type: 'text', instructions: 'y'.repeat(pad) } }
}

test('the paid request cap is the sum the service counts, not the whole body', async () => {
  // services/data_agent_tool_service.go sums exactly two things and rejects the
  // request over 60,000: the UTF-8 bytes of `state` plus the JSON bytes of `fields`
  // (or `questions`). The request id, the wrapper object and the escaping of
  // `state` are not in that sum, so a request can sit on the cap while the body it
  // arrives in is already larger.
  const state = 'x'.repeat(MAX_STATE_BYTES)
  const fields = fieldsOfSize(MAX_REQUEST_BYTES - MAX_STATE_BYTES)
  assert.equal(bytes(state) + bytes(JSON.stringify(fields)), MAX_REQUEST_BYTES, 'the fixture sits on the cap')

  const atBound = toolsWith()
  await tool(atBound.tools, CLAIRIC_MODEL_TOOL).execute('call_sum_bound', { state, fields })
  assert.equal(atBound.sent.length, 1, 'on the cap it is one call that really goes out')
  const wire = bytes(JSON.stringify(atBound.sent[0].body))
  assert.ok(wire > MAX_REQUEST_BYTES, `the body is ${wire} bytes: over the sum, which leaves out the id and the wrapper`)
  assert.ok(wire <= MAX_BODY_BYTES, `the body is ${wire} bytes, inside the ${MAX_BODY_BYTES} the controller reads`)

  // One byte over the sum and the service refuses it, so it is never sent and never billed.
  const over = toolsWith()
  const error = await rejection(() => tool(over.tools, CLAIRIC_MODEL_TOOL).execute('call_sum_over', {
    state,
    fields: fieldsOfSize(MAX_REQUEST_BYTES - MAX_STATE_BYTES + 1),
  }))
  assert.match(error.message, new RegExp(String(MAX_REQUEST_BYTES)))
  assert.equal(over.sent.length, 0)
})

test('a body over the controller\'s 64 KiB is refused while the state sum fits', async () => {
  // controller/data_agent_tool_controller.go reads the body through a 64 KiB
  // MaxBytesReader, which counts what the service's sum leaves out: a state full of
  // quotes reaches the wire at twice its bytes. A request inside both other bounds
  // can still arrive as a body nobody reads — a paid round trip that fails on
  // arrival, which is what refusing it here prevents.
  const state = '"'.repeat(20_000)
  const fields = fieldsOfSize(MAX_REQUEST_BYTES - bytes(state))
  assert.equal(bytes(state) + bytes(JSON.stringify(fields)), MAX_REQUEST_BYTES, 'the sum the service counts is on its cap')
  const wire = bytes(JSON.stringify({ request_id: 'x'.repeat(36), state, fields }))
  assert.ok(wire > MAX_BODY_BYTES, `the escaped body is ${wire} bytes, over the ${MAX_BODY_BYTES} the controller reads`)

  const { tools, sent } = toolsWith()
  const error = await rejection(() => tool(tools, CLAIRIC_MODEL_TOOL).execute('call_body_over', { state, fields }))
  assert.match(error.message, new RegExp(String(MAX_BODY_BYTES)))
  assert.equal(sent.length, 0)
})

// ---------------------------------------------------------------------------
// Jev decisions
// ---------------------------------------------------------------------------

test('jev_decide posts typed questions for this run', async () => {
  const { tools, sent } = toolsWith({
    body: {
      model: 'typesafe/jev-1.13',
      answers: {
        leak: { type: 'choice', choice: 'insufficient evidence', probabilities: { normal: 0.2, leak: 0.3, 'insufficient evidence': 0.5 }, confidence: 0.5 },
      },
      usage: { input_tokens: 220, output_tokens: 0, cost: 0.0001 },
      request_id: 'echoed',
    },
  })

  const result = await tool(tools, JEV_MODEL_TOOL).execute('call_1', JEV_OK)

  assert.equal(sent.length, 1)
  assert.equal(sent[0].path, `${TOOL_PATH}/jev_decide`)
  assert.match(String(sent[0].body.request_id), UUID)
  assert.equal(sent[0].body.state, JEV_OK.state)
  assert.deepEqual(sent[0].body.questions, JEV_OK.questions)
  assert.match(resultText(result), /insufficient evidence/)
  assert.match(resultText(result), /typesafe\/jev-1\.13/)
})

test('jev_decide refuses questions that are not typed as Jev answers them', async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['no state', { questions: JEV_OK.questions }, /state/],
    ['no questions', { state: 'evidence' }, /questions/],
    ['empty questions', { state: 'evidence', questions: {} }, /questions/],
    ['question without instructions', { state: 'evidence', questions: { leak: { type: 'choice', criteria: { choices: ['normal', 'leak'] } } } }, /instructions/],
    ['unknown question type', { state: 'evidence', questions: { leak: { type: 'vibes', instructions: 'Is this a leak?' } } }, /type/],
    // A choice needs its explicit options; without them Jev cannot answer it.
    ['choice without options', { state: 'evidence', questions: { leak: { type: 'choice', instructions: 'Is this a leak?' } } }, /choices/],
    ['empty option list', { state: 'evidence', questions: { leak: { type: 'choice', instructions: 'Is this a leak?', criteria: { choices: [] } } } }, /choices/],
    ['score out of range', { state: 'evidence', questions: { leak: { type: 'score', instructions: 'How bad?', criteria: { min: 0, max: 0 } } } }, /score|min/],
  ]

  for (const [label, params, expected] of cases) {
    const { tools, sent } = toolsWith()
    const error = await rejection(() => tool(tools, JEV_MODEL_TOOL).execute('call_refused', params))
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: nothing was sent`)
  }
})

test('jev_decide accepts every question type the engine exposes', async () => {
  const questions = {
    leak: { type: 'choice', instructions: 'Is the pump showing a leak?', criteria: { choices: ['normal', 'leak', 'insufficient evidence'] } },
    severity: { type: 'score', instructions: 'How severe is the outlet temperature?', criteria: { min: 0, max: 10 } },
    plausible: { type: 'noul', instructions: 'Is the flow reading plausible for this pump?' },
  }
  const { tools, sent } = toolsWith({ body: { answers: {} } })

  await tool(tools, JEV_MODEL_TOOL).execute('call_1', { state: 'evidence', questions })

  assert.deepEqual(sent[0].body.questions, questions)
})

// ---------------------------------------------------------------------------
// Billing: one id per call, one retry only
// ---------------------------------------------------------------------------

test('one tool call keeps one request id across its single retry', async () => {
  const { tools, sent } = toolsWith(
    { status: 503, body: { error: 'SERVICE_UNAVAILABLE', message: 'queue unavailable' } },
    { body: { model: 'typesafe/jev-1.13', answers: {} } },
  )

  await tool(tools, JEV_MODEL_TOOL).execute('call_1', JEV_OK)

  assert.equal(sent.length, 2, 'an ambiguous failure is retried once')
  assert.equal(sent[0].body.request_id, sent[1].body.request_id, 'the retry reuses the id, so the call is billed once')
})

test('a second tool call is its own billed call', async () => {
  const { tools, sent } = toolsWith({ body: { answers: {} } })

  await tool(tools, JEV_MODEL_TOOL).execute('call_1', JEV_OK)
  await tool(tools, JEV_MODEL_TOOL).execute('call_2', JEV_OK)

  assert.equal(sent.length, 2)
  assert.notEqual(sent[0].body.request_id, sent[1].body.request_id)
})

test('a network failure is retried once and then reported', async () => {
  const { tools, sent } = toolsWith(new Error('connection reset'))

  const error = await rejection(() => tool(tools, CLAIRIC_MODEL_TOOL).execute('call_1', CLAIRIC_OK))

  assert.equal(sent.length, 2)
  assert.match(error.message, /data_reader/)
  assert.match(error.message, /connection reset/)
})

test('a refusal is never retried', async () => {
  for (const status of [400, 402, 403, 404, 409, 429, 422]) {
    const { tools, sent } = toolsWith({ status, body: { error: 'REFUSED', message: 'no' } })
    await rejection(() => tool(tools, JEV_MODEL_TOOL).execute('call_1', JEV_OK))
    assert.equal(sent.length, 1, `HTTP ${status} is final`)
  }
})

// ---------------------------------------------------------------------------
// Refusal wording (what the model actually reads)
// ---------------------------------------------------------------------------

test('a credit refusal tells the model to defer instead of retrying', async () => {
  // 402 is the status the runtime answers when the owner cannot pay for the call.
  const { tools, sent } = toolsWith({
    status: 402,
    body: { error: 'AI_CREDIT_INSUFFICIENT', message: 'AI credit is not enough for this call' },
  })

  const error = await rejection(() => tool(tools, CLAIRIC_MODEL_TOOL).execute('call_1', CLAIRIC_OK))

  assert.match(error.message, /AI_CREDIT_INSUFFICIENT/)
  assert.match(error.message, /credit/i)
  assert.match(error.message, /deferred/i)
  assert.match(error.message, /do not retry/i)
  assert.equal(sent.length, 1, 'a refusal is final: no second billed attempt')
})

test('a budget refusal reads as a credit refusal', async () => {
  // Either name is the backend's to choose; both mean "paid work stops here".
  for (const code of ['AGENT_BUDGET_EXHAUSTED', 'INSUFFICIENT_CREDIT', 'AI_CREDIT_EXHAUSTED']) {
    const { tools } = toolsWith({ status: 400, body: { error: code, message: 'budget spent' } })
    const error = await rejection(() => tool(tools, JEV_MODEL_TOOL).execute('call_1', JEV_OK))
    assert.match(error.message, /deferred/i, code)
  }
})

test('a rate-limited call does not invite a retry', async () => {
  const { tools } = toolsWith({ status: 429, body: { error: 'RATE_LIMITED', message: 'slow down' } })
  const error = await rejection(() => tool(tools, CLAIRIC_MODEL_TOOL).execute('call_1', CLAIRIC_OK))
  assert.match(error.message, /rate limit/i)
  assert.match(error.message, /do not retry/i)
})

test('an older runtime that does not serve the tool says so', async () => {
  // New Worker against an older backend: the tool must not claim a capability
  // the deployment does not have.
  const { tools } = toolsWith({ status: 404, body: { error: 'NOT_FOUND' } })
  const error = await rejection(() => tool(tools, JEV_MODEL_TOOL).execute('call_1', JEV_OK))
  assert.match(error.message, /does not serve/i)
})

// ---------------------------------------------------------------------------
// Monitoring tasks
// ---------------------------------------------------------------------------

test('manage_agent_monitors resolves through this run\'s MCP client', async () => {
  // The name and the payload are the backend's own tool: the Worker executes it
  // and only the backend validates the operation. The runtime answers with the
  // raw DTO the dashboard binds to: a monitor, or {items: [...]} for a list.
  const { tools, sent } = mcpTools({ body: { items: [] } }, { body: { id: 'monitor-1' } })

  await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'list' })
  await tool(tools, MONITOR_TOOL).execute('call_2', { action: 'get', monitor_id: MONITOR_ID })
  await tool(tools, MONITOR_TOOL).execute('call_3', { action: 'pause', monitor_id: MONITOR_ID })

  assert.deepEqual(sent.map((item) => item.tool), [MONITOR_TOOL, MONITOR_TOOL, MONITOR_TOOL])
  assert.deepEqual(sent[0].body, { action: 'list' })
  assert.deepEqual(sent[1].body, { action: 'get', monitor_id: MONITOR_ID })
  assert.deepEqual(sent[2].body, { action: 'pause', monitor_id: MONITOR_ID })
})

test('a chat turn may change monitoring tasks and a scheduled run may only read', () => {
  // What the model is offered matches what the runtime accepts: the claim's lane
  // decides, in one place. Reading a learned range is reading:
  // a scheduled report may say which version is armed and how it was computed.
  assert.deepEqual(monitorActionEnum(toolsForLane('interactive').tools), [...MONITOR_ACTIONS])
  // observe is the one write a scheduled run keeps: it reports a read it made, it
  // does not change the task that asked for it (services/agent_monitor_service.go
  // keeps "observe" out of agentMonitorActionMutates for the same reason).
  assert.deepEqual(monitorActionEnum(toolsForLane('background').tools), ['list', 'get', 'events', 'strategy', 'observe'])
  // An older runtime sends no lane. The runtime still refuses a write, and the
  // tool keeps the full vocabulary instead of inventing a restriction.
  assert.deepEqual(monitorActionEnum(toolsForLane(undefined).tools), [...MONITOR_ACTIONS])
})

test('the monitor tool says which actions need an id', () => {
  const schema = tool(toolsWith().tools, MONITOR_TOOL).parameters as {
    properties: { action: { description: string } }
  }
  const description = schema.properties.action.description
  assert.match(description, /list takes no id/)
  // events and the strategy actions address one task, so they need monitor_id too.
  for (const action of ['get', 'update', 'pause', 'resume', 'delete', 'events', 'strategy', 'strategy_propose', 'strategy_activate', 'observe']) {
    assert.match(description, new RegExp(action), action)
  }
})

test('a scheduled run refuses a monitor write before sending it', async () => {
  // Proposing and activating a learned range are writes like any other: a
  // scheduled run reports what the owner should change, it does not change it.
  for (const action of ['create', 'update', 'pause', 'resume', 'delete', 'strategy_propose', 'strategy_activate']) {
    const { tools, sent } = toolsForLane('background')
    const params = { action, monitor_id: MONITOR_ID, monitor: MONITOR_OK, strategy: STRATEGY_OK, strategy_activation: STRATEGY_ACTIVATION_OK }
    const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_1', params))
    assert.match(error.message, /not available in this run/, action)
    assert.equal(sent.length, 0, `${action}: nothing was sent`)
  }
})

test('a scheduled run can still read the tasks, their events and their learned range', async () => {
  const { tools, sent } = mcpToolsForLane('background', { body: { items: [] } })

  await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'list' })
  await tool(tools, MONITOR_TOOL).execute('call_2', { action: 'events', monitor_id: MONITOR_ID })
  await tool(tools, MONITOR_TOOL).execute('call_3', { action: 'strategy', monitor_id: MONITOR_ID })

  assert.deepEqual(sent.map((item) => item.body), [
    { action: 'list' },
    { action: 'events', monitor_id: MONITOR_ID },
    { action: 'strategy', monitor_id: MONITOR_ID },
  ])
})

test('a monitor reference or definition the action needs is required up front', async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['unknown action', { action: 'destroy' }, /action/],
    ['missing action', {}, /action/],
    ['get without id', { action: 'get' }, /monitor_id/],
    ['update without id', { action: 'update', monitor: MONITOR_OK }, /monitor_id/],
    ['update without monitor', { action: 'update', monitor_id: MONITOR_ID }, /monitor/],
    ['pause without id', { action: 'pause' }, /monitor_id/],
    ['resume without id', { action: 'resume' }, /monitor_id/],
    ['delete without id', { action: 'delete' }, /monitor_id/],
    ['events without id', { action: 'events' }, /monitor_id/],
    ['create without monitor', { action: 'create' }, /monitor/],
    ['strategy without id', { action: 'strategy' }, /monitor_id/],
    ['propose without id', { action: 'strategy_propose', strategy: STRATEGY_OK }, /monitor_id/],
    ['propose without a proposal', { action: 'strategy_propose', monitor_id: MONITOR_ID }, /strategy/],
    ['activate without id', { action: 'strategy_activate', strategy_activation: STRATEGY_ACTIVATION_OK }, /monitor_id/],
    ['activate without an activation', { action: 'strategy_activate', monitor_id: MONITOR_ID }, /strategy_activation/],
  ]

  for (const [label, params, expected] of cases) {
    const { tools, sent } = mcpTools()
    const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_refused', params))
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: nothing was sent`)
  }
})

test('a monitor cannot set state the backend owns', async () => {
  const { tools, sent } = mcpTools({ body: { id: 'monitor-1', status: 'draft' } })

  await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'create',
    monitor: {
      ...MONITOR_OK,
      // Status becomes active only once the backend stored it and the monitoring
      // is ready; ids and timestamps are never the model's to choose.
      id: 'monitor-chosen-by-model',
      status: 'active',
      created_at: '2026-12-13T00:00:00Z',
      updated_at: '2026-12-13T00:00:00Z',
      workspace_id: 'another-workspace',
      agent_id: 'another-agent',
    },
  })

  assert.deepEqual(sent[0].body.monitor, MONITOR_OK)
})

test('a monitor rule that cannot be evaluated is refused', async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['no name', { instruction: 'warn me', kind: 'availability' }, /name/],
    ['no instruction', { name: 'pump', kind: 'availability' }, /instruction/],
    ['no kind', { name: 'pump', instruction: 'warn me' }, /kind/],
    ['unknown kind', { name: 'pump', instruction: 'warn me', kind: 'vibes' }, /kind/],
    ['threshold without operator', { name: 'pump', instruction: 'warn me', kind: 'threshold', value: '60' }, /operator/],
    ['threshold without value', { name: 'pump', instruction: 'warn me', kind: 'threshold', operator: 'gt' }, /value/],
    ['unknown operator', { ...MONITOR_OK, operator: 'above' }, /operator/],
    ['sustained without duration', { ...MONITOR_OK, kind: 'sustained' }, /duration_seconds/],
    ['zero duration', { ...MONITOR_OK, kind: 'sustained', duration_seconds: 0 }, /duration_seconds/],
    ['flapping without window', { name: 'pump', instruction: 'warn on unstable connection', kind: 'flapping', count_threshold: 4 }, /window_seconds/],
    ['flapping without count', { name: 'pump', instruction: 'warn on unstable connection', kind: 'flapping', window_seconds: 300 }, /count_threshold/],
    ['fractional count', { name: 'pump', instruction: 'warn on unstable connection', kind: 'flapping', window_seconds: 300, count_threshold: 2.5 }, /count_threshold/],
    ['offline reminder without repeat', { name: 'pump', instruction: 'remind me while it is offline', kind: 'offline_reminder' }, /repeat_seconds/],
    // The floors the evaluator applies: a window or rhythm shorter than a minute
    // cannot tell a real condition from an ordinary reconnect.
    ['flapping window below a minute', { name: 'pump', instruction: 'warn on unstable connection', kind: 'flapping', device_id: DEVICE_ID, window_seconds: 30, count_threshold: 4 }, /window_seconds/],
    ['flapping count below two', { name: 'pump', instruction: 'warn on unstable connection', kind: 'flapping', device_id: DEVICE_ID, window_seconds: 300, count_threshold: 1 }, /count_threshold/],
    ['offline reminder below a minute', { name: 'pump', instruction: 'remind me while it is offline', kind: 'offline_reminder', device_id: DEVICE_ID, repeat_seconds: 30 }, /repeat_seconds/],
    // Targets: a rule the agent could not resolve is armed but unexplainable.
    ['threshold without a device', { name: 'pump', instruction: 'warn me', kind: 'threshold', entity_id: ENTITY_ID, operator: 'gt', value: '60' }, /device_id/],
    ['threshold without an entity', { name: 'pump', instruction: 'warn me', kind: 'threshold', device_id: DEVICE_ID, operator: 'gt', value: '60' }, /entity_id/],
    ['flapping without a device', { name: 'pump', instruction: 'warn on unstable connection', kind: 'flapping', window_seconds: 300, count_threshold: 4 }, /device_id/],
    ['offline reminder without a device', { name: 'pump', instruction: 'remind me while it is offline', kind: 'offline_reminder', repeat_seconds: 3600 }, /device_id/],
    // Only "simple" is evaluated; another strategy would be stored dead.
    ['unsupported strategy', { ...MONITOR_OK, strategy: 'ai' }, /strategy/],
    ['availability operator without a value', { name: 'pump', instruction: 'warn me', kind: 'availability', device_id: DEVICE_ID, operator: 'eq' }, /value/],
    ['name too long', { ...MONITOR_OK, name: 'x'.repeat(121) }, /name/],
    ['instruction too long', { ...MONITOR_OK, instruction: 'x'.repeat(4001) }, /instruction/],
  ]

  for (const [label, params, expected] of cases) {
    const { tools, sent } = mcpTools()
    const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_refused', { action: 'create', monitor: params }))
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: nothing was sent`)
  }
})

test('a composed monitor rule carries its conditions and logic unchanged', async () => {
  // The backend owns what a composed rule means and which kinds may have one; this
  // tool only carries the set. A composed create needs no flat rule, because the
  // backend mirrors conditions[0] onto entity_id/operator/value itself.
  const { tools, sent } = mcpTools(
    { body: { id: 'monitor-1', conditions: MONITOR_CONDITIONS, logic: 'any' } },
    { body: { id: 'monitor-1', conditions: [] } },
  )
  const monitor = {
    name: 'Pump A out of band',
    instruction: 'Warn me when the outlet is above 60°C or the inlet is below 20°C for five minutes.',
    kind: 'sustained',
    device_id: DEVICE_ID,
    conditions: MONITOR_CONDITIONS,
    logic: 'any',
    duration_seconds: 300,
  }

  const result = await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor })

  assert.deepEqual(sent[0].body.monitor, monitor)
  assert.match(resultText(result), /"conditions"/, 'the answer carries the stored set, so the model reads it back')

  // The model is offered the fields and the whole-set rule beside them.
  const schema = tool(tools, MONITOR_TOOL).parameters as {
    properties: { monitor: { properties: { conditions: { maxItems: number, description: string }, logic: { enum: string[] } } } }
  }
  assert.equal(schema.properties.monitor.properties.conditions.maxItems, MONITOR_MAX_CONDITIONS)
  assert.deepEqual(schema.properties.monitor.properties.logic.enum, ['all', 'any'])
  assert.match(schema.properties.monitor.properties.conditions.description, /whole set/)
  assert.match(schema.properties.monitor.properties.conditions.description, /never its key or a guess/)

  // conditions: [] is how a patch goes back to the flat rule, so an empty list is
  // carried through as one instead of being dropped as absent.
  await tool(tools, MONITOR_TOOL).execute('call_2', {
    action: 'update', monitor_id: MONITOR_ID, monitor: { conditions: [], expected_version: 3 },
  })
  assert.deepEqual(sent[1].body.monitor, { conditions: [], expected_version: 3 })
})

test('a malformed conditions list is refused before it is sent', async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['not a list', { ...MONITOR_OK, conditions: { entity_id: ENTITY_ID, operator: 'gt', value: '60' } }, /conditions/],
    ['too many', {
      ...MONITOR_OK,
      conditions: [
        ...MONITOR_CONDITIONS,
        { entity_id: ENTITY_ID_3, operator: 'eq', value: '1' },
        { entity_id: ENTITY_ID_4, operator: 'eq', value: '2' },
        { entity_id: ENTITY_ID_5, operator: 'eq', value: '3' },
      ],
    }, /at most 4/],
    ['an entry that is not an object', { ...MONITOR_OK, conditions: ['entity-1'] }, /Condition 1/],
    ['no entity_id', { ...MONITOR_OK, conditions: [{ operator: 'gt', value: '60' }] }, /entity_id/],
    ['an empty value', { ...MONITOR_OK, conditions: [{ entity_id: ENTITY_ID, operator: 'gt', value: ' ' }] }, /value/],
  ]

  for (const [label, monitor, expected] of cases) {
    const refused = mcpTools()
    const error = await rejection(() => tool(refused.tools, MONITOR_TOOL).execute('call_refused', { action: 'create', monitor }))
    assert.match(error.message, expected, label)
    assert.equal(refused.sent.length, 0, `${label}: nothing was sent`)
  }

  // Which kinds may combine is the backend's rule, not this tool's: a composed
  // availability rule is sent, so the backend's refusal is what the model reads.
  const { tools, sent } = mcpTools({
    status: 400,
    body: { error: 'INVALID_INPUT', message: 'only threshold and sustained monitors combine conditions' },
  })
  const error = await rejection(() =>
    tool(tools, MONITOR_TOOL).execute('call_refused', {
      action: 'create',
      monitor: { name: 'pump', instruction: 'warn me when it is unreachable at all', kind: 'availability', device_id: DEVICE_ID, conditions: MONITOR_CONDITIONS },
    }),
  )
  assert.equal(sent.length, 1, 'the composed availability rule reached the backend')
  assert.match(error.message, /only threshold and sustained/)
})

test('a single-condition monitor is sent exactly as before', async () => {
  // No conditions and no logic: the payload is the flat rule, unchanged.
  const { tools, sent } = mcpTools({ body: { id: 'monitor-1' } })

  await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor: MONITOR_OK })
  await tool(tools, MONITOR_TOOL).execute('call_2', {
    action: 'update', monitor_id: MONITOR_ID, monitor: { ...MONITOR_OK, expected_version: 2 },
  })

  assert.deepEqual(sent[0].body.monitor, MONITOR_OK)
  assert.deepEqual(Object.keys(sent[0].body.monitor!), Object.keys(MONITOR_OK))
  assert.deepEqual(sent[1].body.monitor, { ...MONITOR_OK, expected_version: 2 })
})

test('an update is a patch: only the floors it sends are enforced', async () => {
  // The backend validates the merged rule, so a partial patch may legitimately
  // omit a field the kind needs; what a patch does send must still be valid.
  const { tools, sent } = mcpTools({ body: { id: 'monitor-1', kind: 'flapping' } })

  await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'update', monitor_id: MONITOR_ID, monitor: { count_threshold: 4, expected_version: 1 },
  })
  assert.deepEqual(sent[0].body.monitor, { count_threshold: 4, expected_version: 1 })

  const refused = mcpTools()
  const error = await rejection(() =>
    tool(refused.tools, MONITOR_TOOL).execute('call_2', {
      action: 'update', monitor_id: MONITOR_ID, monitor: { kind: 'flapping', window_seconds: 30, expected_version: 1 },
    }),
  )
  assert.match(error.message, /window_seconds/)
  assert.equal(refused.sent.length, 0)
})

test('a monitor update carries the revision the turn read, or reads it first', async () => {
  // A list row carries the task id and its version; when a patch omits
  // expected_version the tool reads the revision with get and sends it back, so
  // the edit still lands on the revision the owner is looking at. A stale edit is
  // still refused by the backend.
  const { tools, sent } = mcpTools(
    { body: { id: MONITOR_ID, version: 4 } },
    { body: { id: MONITOR_ID, version: 5, enabled: false } },
  )
  await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'update', monitor_id: MONITOR_ID, monitor: { enabled: false },
  })
  assert.deepEqual(sent[0].body, { action: 'get', monitor_id: MONITOR_ID })
  assert.deepEqual(sent[1].body, {
    action: 'update', monitor_id: MONITOR_ID, monitor: { enabled: false, expected_version: 4 },
  })

  // A get that answers no version leaves the original refusal: an edit cannot be
  // sent without a revision to fence it.
  for (const monitor of [{ enabled: false }, { name: 'Pump B' }, { kind: 'availability', clear_device_id: true }]) {
    const { tools, sent } = mcpTools({ body: { id: MONITOR_ID } })
    const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_1', { action: 'update', monitor_id: MONITOR_ID, monitor }))
    assert.match(error.message, /expected_version/)
    assert.match(error.message, /action "get"/)
    assert.equal(sent.length, 1, 'the tool only read the task, it did not send the update')
  }

  // A task that does not exist yet has no revision to match, so a create must not
  // pretend to have read one.
  const { tools: createTools, sent: createSent } = mcpTools()
  const error = await rejection(() =>
    tool(createTools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor: { ...MONITOR_OK, expected_version: 1 } }),
  )
  assert.match(error.message, /expected_version/)
  assert.equal(createSent.length, 0)
})

test('a monitor list shows ids compactly and an update edits repeat_seconds', async () => {
  // The reported failure: the owner asked to disable a task that list showed by
  // name only, so the model could not address it. The list row now carries the id
  // first and stays compact even when the instruction is long, and the same id
  // drives an edit of repeat_seconds (offline reminder 60s -> 300s).
  const task = {
    id: MONITOR_ID,
    name: 'VENDING offline check tiap menit',
    kind: 'offline_reminder',
    status: 'active',
    enabled: true,
    version: 6,
    repeat_seconds: 60,
    instruction: 'x'.repeat(4000),
    device_id: DEVICE_ID,
  }
  const { tools, sent } = mcpTools(
    { body: { items: [task] } },
    { body: { ...task, version: 7, repeat_seconds: 300 } },
  )

  const listed = await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'list' })
  const text = resultText(listed)
  assert.match(text, new RegExp(`"id":"${MONITOR_ID}"`))
  assert.match(text, /VENDING offline check tiap menit/)
  assert.ok(text.length < 1000, 'the list row does not carry the full instruction')

  await tool(tools, MONITOR_TOOL).execute('call_2', {
    action: 'update',
    monitor_id: MONITOR_ID,
    monitor: { repeat_seconds: 300, expected_version: 7 },
  })
  assert.deepEqual(sent[1].body, {
    action: 'update',
    monitor_id: MONITOR_ID,
    monitor: { repeat_seconds: 300, expected_version: 7 },
  })
})

test('a monitor edit or pause resolves an exact task name to its id', async () => {
  // A model that reads the name from the conversation instead of the list row
  // still lands the change: one exact name match resolves to the id, an update
  // without expected_version reads the revision, and pause/resume/delete address
  // the same id.
  const task = {
    id: MONITOR_ID,
    name: 'VENDING offline check tiap menit',
    kind: 'offline_reminder',
    status: 'active',
    enabled: true,
    version: 6,
  }
  const { tools, sent } = mcpTools(
    { body: { items: [task] } },
    { body: task },
    { body: { ...task, repeat_seconds: 300, version: 7 } },
    { body: { items: [task] } },
    { body: { ...task, status: 'paused', enabled: false, version: 7 } },
    { body: { items: [task] } },
    { body: { deleted: true } },
  )

  await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'update', monitor_id: task.name, monitor: { repeat_seconds: 300 },
  })
  assert.deepEqual(sent[0].body, { action: 'list' })
  assert.deepEqual(sent[1].body, { action: 'get', monitor_id: MONITOR_ID })
  assert.deepEqual(sent[2].body, {
    action: 'update', monitor_id: MONITOR_ID, monitor: { repeat_seconds: 300, expected_version: 6 },
  })

  await tool(tools, MONITOR_TOOL).execute('call_2', { action: 'pause', monitor_id: task.name })
  assert.deepEqual(sent[4].body, { action: 'pause', monitor_id: MONITOR_ID })

  await tool(tools, MONITOR_TOOL).execute('call_3', { action: 'delete', monitor_id: task.name })
  assert.deepEqual(sent[6].body, { action: 'delete', monitor_id: MONITOR_ID })

  // A name that matches no stored task or more than one is refused with the ids.
  const noMatch = mcpTools({ body: { items: [task] } })
  const missing = await rejection(() => tool(noMatch.tools, MONITOR_TOOL).execute('call_1', { action: 'pause', monitor_id: 'Vending check' }))
  assert.match(missing.message, new RegExp(MONITOR_ID))
  assert.match(missing.message, /monitor_id/)

  const shared = { ...task, id: ENTITY_ID }
  const ambiguous = mcpTools({ body: { items: [task, shared] } })
  const error = await rejection(() => tool(ambiguous.tools, MONITOR_TOOL).execute('call_1', { action: 'pause', monitor_id: task.name }))
  assert.match(error.message, /ambiguous/)
  assert.match(error.message, new RegExp(MONITOR_ID))
  assert.match(error.message, new RegExp(ENTITY_ID))
})

test('only an availability task may ask to watch every device', async () => {
  // Omission is never a clear: the clear has to be asked for by name, and only for
  // the one kind the runtime can evaluate without a single device.
  const { tools, sent } = mcpTools({ body: { id: 'monitor-1', kind: 'availability' } })

  await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'update', monitor_id: MONITOR_ID, monitor: { kind: 'availability', clear_device_id: true, expected_version: 2 },
  })

  assert.deepEqual(sent[0].body.monitor, { kind: 'availability', clear_device_id: true, expected_version: 2 })

  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['both instructions at once', { kind: 'availability', device_id: DEVICE_ID, clear_device_id: true, expected_version: 2 }, /device_id/],
    ['a kind that reads one sensor', { kind: 'threshold', clear_device_id: true, expected_version: 2 }, /availability/],
    ['not a boolean', { kind: 'availability', clear_device_id: 'yes', expected_version: 2 }, /clear_device_id/],
  ]

  for (const [label, monitor, expected] of cases) {
    const refused = mcpTools()
    const error = await rejection(() => tool(refused.tools, MONITOR_TOOL).execute('call_1', { action: 'update', monitor_id: MONITOR_ID, monitor }))
    assert.match(error.message, expected, label)
    assert.equal(refused.sent.length, 0, `${label}: nothing was sent`)
  }
})

test('manage_agent_monitors reads and installs a learned range beside the explicit rule', async () => {
  // One endpoint, one wire shape: the strategy view, the proposal and the activated
  // task travel as the backend stores them, so the model reports numbers it can be
  // held to instead of a summary of them.
  const { tools, sent } = mcpTools(
    { body: { strategy: 'adaptive', monitor_version: 3, active: { version: 2, authority: 'notify' }, versions: [] } },
    { status: 201, body: { strategy_version: 2, status: 'proposed', config: { sufficiency: { sufficient: true, reasons: [] } } } },
    { body: { id: 'monitor-1', strategy: 'adaptive', strategy_version: 2, strategy_authority: 'notify' } },
  )

  const view = await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'strategy', monitor_id: MONITOR_ID })
  const proposal = await tool(tools, MONITOR_TOOL).execute('call_2', { action: 'strategy_propose', monitor_id: MONITOR_ID, strategy: STRATEGY_OK })
  const activated = await tool(tools, MONITOR_TOOL).execute('call_3', { action: 'strategy_activate', monitor_id: MONITOR_ID, strategy_activation: STRATEGY_ACTIVATION_OK })

  assert.deepEqual(sent.map((item) => item.tool), [MONITOR_TOOL, MONITOR_TOOL, MONITOR_TOOL])
  assert.deepEqual(sent[0].body, { action: 'strategy', monitor_id: MONITOR_ID })
  // The actor is stamped by the runtime, so the proposal carries no actor at all.
  assert.deepEqual(sent[1].body, { action: 'strategy_propose', monitor_id: MONITOR_ID, strategy: STRATEGY_OK })
  assert.deepEqual(sent[2].body, { action: 'strategy_activate', monitor_id: MONITOR_ID, strategy_activation: STRATEGY_ACTIVATION_OK })
  assert.match(resultText(view), /"monitor_version":3/)
  assert.match(resultText(proposal), /"status":"proposed"/)
  assert.match(resultText(activated), /"strategy_version":2/)
})

test('a proposal the history cannot support is still sent, so the model reads the reasons', async () => {
  // Insufficient data is the backend's answer, not a tool refusal: the model has to
  // be able to name the sample count or the gap that is missing instead of guessing.
  const { tools, sent } = mcpTools({
    status: 201,
    body: { strategy_version: 1, status: 'proposed', config: { sufficiency: { sufficient: false, reasons: ['insufficient_samples', 'history_gap'] } } },
  })

  const result = await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'strategy_propose', monitor_id: MONITOR_ID, strategy: { reason: 'learn the normal outlet temperature' },
  })

  // The knobs the model leaves out stay the runtime's defaults, so an omitted
  // lookback is not a lookback of zero.
  assert.deepEqual(sent[0].body.strategy, { reason: 'learn the normal outlet temperature' })
  assert.match(resultText(result), /insufficient_samples/)
  assert.match(resultText(result), /history_gap/)
})

test('a proposal the runtime would refuse is refused before it is sent', async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['no reason', { reason: '   ' }, /reason/],
    ['reason too long', { reason: 'x'.repeat(501) }, /reason/],
    ['lookback below an hour', { reason: 'learn', lookback_seconds: 60 }, /lookback_seconds/],
    ['lookback beyond thirty days', { reason: 'learn', lookback_seconds: 2_592_001 }, /lookback_seconds/],
    ['fractional lookback', { reason: 'learn', lookback_seconds: 3_600.5 }, /lookback_seconds/],
    ['too few samples', { reason: 'learn', min_samples: 5 }, /min_samples/],
    ['too many samples', { reason: 'learn', min_samples: 1_001 }, /min_samples/],
    // A band narrower than two robust deviations alerts on noise, and a wider one
    // stops noticing: both bounds are the runtime's, not a preference.
    ['narrow multiplier', { reason: 'learn', multiplier: 1 }, /multiplier/],
    ['wide multiplier', { reason: 'learn', multiplier: 11 }, /multiplier/],
    ['unsupported multiplier', { reason: 'learn', multiplier: 'wide' }, /multiplier/],
    ['unknown proposal field', { reason: 'learn', window_seconds: 60 }, /unknown field/],
    // The baseline, its sufficiency and its replay are computed from the device's
    // history; a number the model sends for them would be an invented band.
    ['a chosen baseline', { reason: 'learn', median: 42 }, /median/],
    ['a chosen version', { reason: 'learn', strategy_version: 9 }, /strategy_version/],
  ]

  for (const [label, strategy, expected] of cases) {
    const { tools, sent } = mcpTools()
    const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_refused', { action: 'strategy_propose', monitor_id: MONITOR_ID, strategy }))
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: nothing was sent`)
  }
})

test('a strategy cannot grant itself control over the device', async () => {
  // notify_and_control is the owner's decision on the dashboard route, for one exact
  // strategy version. A chat turn that asks for it is refused here, with the reason,
  // instead of being silently downgraded to a version it believes is armed to act.
  const { tools, sent } = mcpTools()
  const error = await rejection(() =>
    tool(tools, MONITOR_TOOL).execute('call_1', {
      action: 'strategy_activate',
      monitor_id: MONITOR_ID,
      strategy_activation: { strategy_version: 2, authority: 'notify_and_control' },
    }),
  )
  assert.match(error.message, /owner/)
  assert.match(error.message, /dashboard/)
  assert.doesNotMatch(error.message, /not available in this run/)
  assert.equal(sent.length, 0, 'a control activation is never sent')

  // Nor can the payload name an approval actor or the strategy state the runtime owns.
  for (const key of ['approved_by', 'approved_at', 'created_by', 'actor', 'status']) {
    const refused = mcpTools()
    const refusedError = await rejection(() =>
      tool(refused.tools, MONITOR_TOOL).execute('call_refused', {
        action: 'strategy_propose', monitor_id: MONITOR_ID, strategy: { ...STRATEGY_OK, [key]: 'the-owner' },
      }),
    )
    assert.match(refusedError.message, new RegExp(key), key)
    assert.equal(refused.sent.length, 0, `${key}: nothing was sent`)
  }
})

test('an activation names the version that was reviewed', async () => {
  for (const strategy_activation of [{}, { expected_version: 3 }, { authority: 'notify' }]) {
    const { tools, sent } = mcpTools()
    const error = await rejection(() =>
      tool(tools, MONITOR_TOOL).execute('call_1', { action: 'strategy_activate', monitor_id: MONITOR_ID, strategy_activation }),
    )
    assert.match(error.message, /strategy_version/)
    assert.equal(sent.length, 0, 'nothing was sent without a version')
  }

  // The rule revision is optional there: the runtime already refuses an activation
  // whose proposal was computed against a different rule, so the version that
  // matters is the strategy's own.
  const { tools, sent } = mcpTools({ body: { id: 'monitor-1', strategy: 'adaptive' } })
  await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'strategy_activate', monitor_id: MONITOR_ID, strategy_activation: { strategy_version: 2 },
  })
  assert.deepEqual(sent[0].body, { action: 'strategy_activate', monitor_id: MONITOR_ID, strategy_activation: { strategy_version: 2 } })

  // Notifications are the only authority a turn may name, and it travels as the
  // runtime's own spelling.
  const notified = mcpTools({ body: { id: 'monitor-1' } })
  await tool(notified.tools, MONITOR_TOOL).execute('call_1', {
    action: 'strategy_activate', monitor_id: MONITOR_ID, strategy_activation: { strategy_version: 2, authority: ' NOTIFY ' },
  })
  assert.deepEqual((notified.sent[0].body.strategy_activation as { authority: string }).authority, 'notify')
})

test('the monitor schema offers the strategy actions and the revision the turn read', () => {
  const schema = tool(toolsWith().tools, MONITOR_TOOL).parameters as {
    properties: {
      action: { enum: string[] },
      monitor: { properties: Record<string, unknown> },
      strategy: { properties: Record<string, unknown> },
      strategy_activation: { properties: Record<string, unknown> },
    }
  }

  for (const action of ['strategy', 'strategy_propose', 'strategy_activate']) {
    assert.ok(schema.properties.action.enum.includes(action), action)
  }
  for (const wanted of ['clear_device_id', 'expected_version']) {
    assert.ok(wanted in schema.properties.monitor.properties, wanted)
  }
  for (const wanted of ['reason', 'lookback_seconds', 'min_samples', 'multiplier']) {
    assert.ok(wanted in schema.properties.strategy.properties, wanted)
  }
  for (const wanted of ['strategy_version', 'expected_version', 'authority']) {
    assert.ok(wanted in schema.properties.strategy_activation.properties, wanted)
  }
  // The one authority a chat turn may ask for. A field it can see is a field it will
  // fill in, and control is the owner's to approve.
  assert.deepEqual((schema.properties.strategy_activation.properties.authority as { enum: string[] }).enum, ['notify'])
  for (const forbidden of ['approved_by', 'approved_at', 'actor', 'approved', 'decision']) {
    assert.ok(!(forbidden in schema.properties.strategy_activation.properties), forbidden)
    assert.ok(!(forbidden in schema.properties.strategy.properties), forbidden)
  }
})

test('the monitor tool says a proposal can add alerts but never authorize a device write', () => {
  const description = tool(toolsWith().tools, MONITOR_TOOL).description
  // The two things the model must be able to state before it proposes anything.
  assert.match(description, /only ever adds alerts/i)
  assert.match(description, /insufficient/i)
  assert.match(description, /replay/i)
  assert.match(description, /notify-only/i)
  assert.match(description, /owner approves control in the dashboard/i)
})

test('every monitor kind and operator the runtime documents is accepted', async () => {
  const kinds = {
    availability: { name: 'pump online', instruction: 'Tell me when pump A goes offline.' },
    flapping: { name: 'pump unstable', instruction: 'Tell me when the connection flaps.', device_id: DEVICE_ID, window_seconds: 300, count_threshold: 4 },
    threshold: MONITOR_OK,
    sustained: { ...MONITOR_OK, kind: 'sustained', duration_seconds: 600 },
    offline_reminder: { name: 'pump reminder', instruction: 'Remind me every hour while pump A is offline.', kind: 'offline_reminder', device_id: DEVICE_ID, repeat_seconds: 3600 },
  }
  const operators = ['gt', 'gte', 'lt', 'lte', 'eq', 'neq']

  for (const [kind, monitor] of Object.entries(kinds)) {
    const { tools, sent } = mcpTools({ body: { id: `monitor-${kind}` } })
    await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor: { ...monitor, kind } })
    assert.equal((sent[0].body.monitor as { kind: string }).kind, kind)
  }

  for (const operator of operators) {
    const { tools, sent } = mcpTools({ body: { id: 'monitor-1' } })
    await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor: { ...MONITOR_OK, operator } })
    assert.equal((sent[0].body.monitor as { operator: string }).operator, operator)
  }
})

test('a numeric threshold value is sent as the string the contract asks for', async () => {
  const { tools, sent } = mcpTools({ body: { id: 'monitor-1' } })

  await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor: { ...MONITOR_OK, value: 60 } })

  assert.equal((sent[0].body.monitor as { value: unknown }).value, '60')
})

test('a monitor change is sent once, so an unanswered call cannot store it twice', async () => {
  // A monitor write carries no idempotency key, so no path resends it: one call,
  // and whatever went wrong reaches the model as a tool error instead.
  const replies: Reply[] = [
    { status: 503, body: { error: 'SERVICE_UNAVAILABLE', message: 'database is restarting' } },
    new Error('connection reset'),
  ]
  for (const reply of replies) {
    const { tools, sent } = mcpTools(reply)
    const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor: MONITOR_OK }))
    assert.equal(sent.length, 1, 'a change is never resent')
    assert.match(error.message, /SERVICE_UNAVAILABLE|connection reset/)
  }
})

test('a refused monitor change is reported with the backend reason', async () => {
  const { tools, sent } = mcpTools({ status: 400, body: { error: 'INVALID_INPUT', message: 'entity does not belong to the selected device' } })

  const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor: MONITOR_OK }))

  assert.equal(sent.length, 1)
  assert.match(error.message, /INVALID_INPUT/)
  assert.match(error.message, /entity does not belong to the selected device/)
})

test('a monitor write is refused when this run\'s token is not run-bound', async () => {
  // Only a token bound to a running interactive turn may change a standing task: an
  // agent-scoped token is answered RUN_READ_ONLY by the backend, and that refusal is
  // what the model reads as the tool error. Nothing here decides it locally.
  const { tools, sent } = mcpTools({
    status: 403,
    body: { error: 'RUN_READ_ONLY', message: 'create is refused: this token is not bound to a running interactive turn' },
  })

  const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor: MONITOR_OK }))

  assert.equal(sent.length, 1, 'the refusal is the backend\'s, so the write is sent once')
  assert.match(error.message, /RUN_READ_ONLY/)
  assert.match(error.message, /not bound to a running interactive turn/)
})

test('a read answers with the same token whose write is refused', async () => {
  // Reads need no run binding: the standing work of the agent is readable from an
  // agent-scoped token, so the same client lists and refuses a write.
  const { tools, sent } = mcpTools(
    { body: { items: [] } },
    { status: 403, body: { error: 'RUN_READ_ONLY', message: 'pause is refused from a scheduled run' } },
  )

  const listed = await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'list' })
  const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_2', { action: 'pause', monitor_id: MONITOR_ID }))

  assert.equal(sent.length, 2)
  assert.match(resultText(listed), /"items":\[\]/)
  assert.match(error.message, /RUN_READ_ONLY/)
})

test('a run with no MCP connection reports the tool instead of crashing', async () => {
  // The data tools are served over MCP, so a run that connected nothing cannot use
  // them: the model is told, and no request is sent anywhere.
  const { tools } = toolsWith()

  const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_1', { action: 'list' }))

  assert.match(error.message, /MCP connection/)
  assert.match(error.message, /Nothing was sent/)
})

test('a monitor change refused by a conflict relays the backend sentence', async () => {
  // 409 is the real answer when the task, its monitor or the control question moved
  // on since the model read it, and the sentence is the backend's own.
  const { tools } = mcpTools({
    status: 409,
    body: { error: 'CONFLICT', message: 'The data agent run is no longer in a state that accepts this update' },
  })

  const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor: MONITOR_OK }))

  assert.match(error.message, /CONFLICT/)
  assert.match(error.message, /no longer in a state that accepts this update/)
})

test('an activation the evidence does not support is reported with the reason', async () => {
  // The backend answers 409 with its own code when the history is not enough; the
  // model has to relay that instead of calling the version armed.
  const { tools, sent } = mcpTools({
    status: 409,
    body: { error: 'STRATEGY_NOT_READY', message: 'the device\'s history is not sufficient to learn its normal range (reasons: insufficient_samples)' },
  })

  const error = await rejection(() =>
    tool(tools, MONITOR_TOOL).execute('call_1', {
      action: 'strategy_activate', monitor_id: MONITOR_ID, strategy_activation: { strategy_version: 2 },
    }),
  )

  assert.equal(sent.length, 1)
  assert.match(error.message, /STRATEGY_NOT_READY/)
  assert.match(error.message, /insufficient_samples/)
  assert.doesNotMatch(error.message, /unknown/)
})

test('a stopped run never resends a tool call', async () => {
  const controller = new AbortController()
  const sent: Sent[] = []
  const request = async (path: string, body: Record<string, unknown>) => {
    sent.push({ path, body })
    controller.abort()
    return { status: 503, body: JSON.stringify({ error: 'SERVICE_UNAVAILABLE' }) }
  }
  const tools = createAgentRuntimeTools({ agentId: AGENT_ID, runId: RUN_ID, request, signal: controller.signal })

  await rejection(() => tool(tools, JEV_MODEL_TOOL).execute('call_1', JEV_OK))

  assert.equal(sent.length, 1, 'the owner ended the run, so nothing is retried')
})

// ---------------------------------------------------------------------------
// Follow-up tasks
// ---------------------------------------------------------------------------

test('manage_agent_followups resolves through this run\'s MCP client', async () => {
  // The backend serves the plan tools under the same names, so the model's
  // vocabulary and the answer shapes stay what they were; the Worker executes the
  // call and the backend validates it. The runtime answers with {items} for a list
  // or a run list, one Followup object, and {"deleted": true}.
  const followup = { id: FOLLOWUP_ID, monitor_id: MONITOR_ID, name: 'Pump leak check', status: 'active', version: 1 }
  const run = { id: 'run-1', followup_id: FOLLOWUP_ID, status: 'waiting', step_index: 0, due_at: '2026-12-13T09:30:00Z' }
  const { tools, sent } = mcpTools(
    { body: { items: [followup] } },
    { body: followup },
    { status: 201, body: { ...followup, version: 1 } },
    { body: { items: [run] } },
    { body: { deleted: true } },
  )

  const listed = await tool(tools, FOLLOWUP_TOOL).execute('call_1', { action: 'list' })
  await tool(tools, FOLLOWUP_TOOL).execute('call_2', { action: 'get', followup_id: FOLLOWUP_ID })
  const created = await tool(tools, FOLLOWUP_TOOL).execute('call_3', { action: 'create', followup: FOLLOWUP_OK })
  const runs = await tool(tools, FOLLOWUP_TOOL).execute('call_4', { action: 'runs', followup_id: FOLLOWUP_ID })
  const deleted = await tool(tools, FOLLOWUP_TOOL).execute('call_5', { action: 'delete', followup_id: FOLLOWUP_ID })

  assert.deepEqual(sent.map((item) => item.tool), Array(5).fill(FOLLOWUP_TOOL))
  assert.deepEqual(sent.map((item) => item.body.action), ['list', 'get', 'create', 'runs', 'delete'])
  assert.deepEqual(sent[1].body, { action: 'get', followup_id: FOLLOWUP_ID })
  // The plan travels as the backend stores it: no id, no status, no revision.
  assert.deepEqual(sent[2].body.followup, FOLLOWUP_OK)
  assert.match(resultText(listed), /"items"/)
  assert.match(resultText(created), /"version":1/)
  assert.match(resultText(runs), /"due_at"/)
  assert.match(resultText(deleted), /"deleted":true/)
})

test('a chat turn may change follow-up tasks and a scheduled run may only read', () => {
  // Same lane rule as monitors, read from the same list: opening a
  // plan is chat work, while a scheduled report may read what is armed and how far
  // it got.
  assert.deepEqual(followupActionEnum(toolsForLane('interactive').tools), [...FOLLOWUP_ACTIONS])
  assert.deepEqual(followupActionEnum(toolsForLane('background').tools), ['list', 'get', 'runs'])
  assert.deepEqual(followupActionEnum(toolsForLane(undefined).tools), [...FOLLOWUP_ACTIONS])
})

test('a scheduled run refuses a follow-up write before sending it', async () => {
  for (const action of ['create', 'update', 'pause', 'resume', 'delete']) {
    const { tools, sent } = mcpToolsForLane('background')
    const params = { action, followup_id: FOLLOWUP_ID, followup: FOLLOWUP_OK }
    const error = await rejection(() => tool(tools, FOLLOWUP_TOOL).execute('call_1', params))
    assert.match(error.message, /not available in this run/, action)
    assert.equal(sent.length, 0, `${action}: nothing was sent`)
  }
})

test('a scheduled run can still read the plan and its runs', async () => {
  const { tools, sent } = mcpToolsForLane('background', { body: { items: [] } })

  await tool(tools, FOLLOWUP_TOOL).execute('call_1', { action: 'list' })
  await tool(tools, FOLLOWUP_TOOL).execute('call_2', { action: 'runs', followup_id: FOLLOWUP_ID })

  assert.deepEqual(sent.map((item) => item.body), [
    { action: 'list' },
    { action: 'runs', followup_id: FOLLOWUP_ID },
  ])
})

test('an agent has no way to approve or reject a control request', async () => {
  // The approval of a device write is a human act on a JWT route. A word for it
  // must not exist: refusing it here keeps "the model asked anyway" from ever
  // reaching a runtime that would only answer "unknown action".
  for (const action of ['approve', 'reject', 'decide', 'decision', 'approved', 'rejected']) {
    const { tools, sent } = mcpTools()
    const error = await rejection(() => tool(tools, FOLLOWUP_TOOL).execute('call_1', { action, followup_id: FOLLOWUP_ID }))
    assert.match(error.message, /owner/i, action)
    assert.match(error.message, /dashboard/i, action)
    assert.equal(sent.length, 0, `${action}: nothing was sent`)
  }

  assert.ok(!followupActionEnum(toolsWith().tools).some((action) => /approv|reject|decid/.test(action)))
})

test('a follow-up cannot set the state the backend or the owner owns', async () => {
  for (const key of ['id', 'status', 'version', 'approved_by', 'approved_at', 'rejected_at', 'expires_at']) {
    const { tools, sent } = mcpTools()
    const error = await rejection(() =>
      tool(tools, FOLLOWUP_TOOL).execute('call_1', {
        action: 'create',
        followup: { ...FOLLOWUP_OK, [key]: 'chosen-by-the-model' },
      }),
    )
    assert.match(error.message, new RegExp(key), key)
    assert.match(error.message, /owner|backend/i, key)
    assert.equal(sent.length, 0, `${key}: nothing was sent`)
  }
})

test('a plan that acts is a proposal: the tool never sends the owner\'s approval', async () => {
  // A mandate is what the owner approves in the authenticated dashboard, and a
  // control step is stored without one: the plan is a proposal whose command waits
  // for that decision. So the tool must accept the step and refuse the mandate.
  const cases: Array<[string, Record<string, unknown>]> = [
    ['a full mandate', { ...FOLLOWUP_OK, mandate: { action_targets: [DEVICE_ID], controls: [{ entity_key: 'pump_switch', values: ['0'] }], max_actions: 1 } }],
    ['an empty mandate', { ...FOLLOWUP_OK, mandate: {} }],
    ['a mandate with no targets', { ...FOLLOWUP_OK, mandate: { controls: [{ entity_key: 'pump_switch', values: ['0'] }], max_actions: 1 } }],
    ['action targets alone', { ...FOLLOWUP_OK, action_targets: [DEVICE_ID] }],
    ['controls alone', { ...FOLLOWUP_OK, controls: [{ entity_key: 'pump_switch', values: ['0'] }] }],
    ['an approval actor', { ...FOLLOWUP_OK, approved_by: 'the-owner' }],
  ]

  for (const [label, followup] of cases) {
    for (const action of ['create', 'update']) {
      const { tools, sent } = mcpTools()
      const error = await rejection(() =>
        tool(tools, FOLLOWUP_TOOL).execute('call_refused', {
          action,
          followup_id: FOLLOWUP_ID,
          followup: { ...followup, expected_version: 1 },
        }),
      )
      assert.match(error.message, /cannot set/, `${label} (${action})`)
      assert.match(error.message, /authenticated dashboard/, `${label} (${action})`)
      assert.equal(sent.length, 0, `${label} (${action}): nothing was sent`)
    }
  }
})

test('a control step travels with the plan as a proposal', async () => {
  // The step is what the model proposes; the approval is not. The backend answers
  // with approval_required, which is how the model learns to say "this needs you".
  const { tools, sent } = mcpTools({ status: 201, body: { id: FOLLOWUP_ID, approval_required: true } })

  const created = await tool(tools, FOLLOWUP_TOOL).execute('call_1', { action: 'create', followup: FOLLOWUP_OK })

  assert.deepEqual(sent[0].body.followup, FOLLOWUP_OK)
  assert.match(resultText(created), /"approval_required":true/)
})

test('a notify-only plan reports and touches no device', async () => {
  const { tools, sent } = mcpTools({ status: 201, body: { id: FOLLOWUP_ID } })

  await tool(tools, FOLLOWUP_TOOL).execute('call_1', { action: 'create', followup: FOLLOWUP_REPORT_ONLY })

  assert.deepEqual(sent[0].body.followup, FOLLOWUP_REPORT_ONLY)
})

test('a step outside the plan bounds is refused before it is stored', async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['no steps', { steps: [] }, /at least one step/],
    ['too many steps', { steps: Array.from({ length: 9 }, () => ({ wait_seconds: 60 })) }, /8 steps/],
    ['unknown step field', { steps: [{ wait_seconds: 60, notify: true }] }, /unknown field/],
    ['retry without an interval', { steps: [{ on_mismatch: 'retry' }] }, /recheck_seconds/],
    ['retry below a minute', { steps: [{ on_mismatch: 'retry', recheck_seconds: 30 }] }, /recheck_seconds/],
    ['operator without a value', { steps: [{ entity_key: 'flow_rate', operator: 'lt' }] }, /value/],
    ['unknown operator', { steps: [{ entity_key: 'flow_rate', operator: 'above', value: '2' }] }, /operator/],
    ['unknown policy', { steps: [{ on_mismatch: 'escalate' }] }, /on_mismatch/],
    ['relative action', { steps: [{ action: { kind: 'toggle', entity_key: 'pump_switch', value: '0' } }] }, /kind/],
    ['wait beyond a day', { steps: [{ wait_seconds: 86_401 }] }, /wait_seconds/],
  ]

  for (const [label, patch, expected] of cases) {
    const { tools, sent } = mcpTools()
    const error = await rejection(() =>
      tool(tools, FOLLOWUP_TOOL).execute('call_refused', {
        action: 'create',
        followup: { monitor_id: MONITOR_ID, name: 'Pump leak check', ...patch },
      }),
    )
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: nothing was sent`)
  }
})

test('a follow-up reference or definition the action needs is required up front', async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['unknown action', { action: 'destroy' }, /action/],
    ['missing action', {}, /action/],
    ['get without an id', { action: 'get' }, /followup_id/],
    ['runs without an id', { action: 'runs' }, /followup_id/],
    ['delete without an id', { action: 'delete' }, /followup_id/],
    ['create without a plan', { action: 'create' }, /followup/],
    ['create without a monitor', { action: 'create', followup: { steps: [{ wait_seconds: 60 }] } }, /monitor_id/],
  ]

  for (const [label, params, expected] of cases) {
    const { tools, sent } = mcpTools()
    const error = await rejection(() => tool(tools, FOLLOWUP_TOOL).execute('call_refused', params))
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: nothing was sent`)
  }
})

test('an update is a patch over the revision the turn read', async () => {
  // The backend validates the merged plan, so a pause or a rename may omit the steps
  // it keeps; what it does send must still be valid, and the version is how the
  // backend refuses a stale edit instead of overwriting the owner's.
  const { tools, sent } = mcpTools({ body: { id: FOLLOWUP_ID, enabled: false } })

  await tool(tools, FOLLOWUP_TOOL).execute('call_1', {
    action: 'update',
    followup_id: FOLLOWUP_ID,
    followup: { enabled: false, expected_version: 2 },
  })

  assert.deepEqual(sent[0].body, {
    action: 'update',
    followup_id: FOLLOWUP_ID,
    followup: { enabled: false, expected_version: 2 },
  })

  // Without the version the tool reads the plan first and patches that revision,
  // so the edit the chat turn intended is not lost to a missing field. A get that
  // answers no version still refuses before sending the update.
  for (const followup of [{ enabled: false }, { name: 'Pump check' }, { steps: FOLLOWUP_OK.steps }]) {
    const read = mcpTools({ body: { id: FOLLOWUP_ID, version: 3 } }, { body: { id: FOLLOWUP_ID, ...followup, version: 4 } })
    await tool(read.tools, FOLLOWUP_TOOL).execute('call_1', { action: 'update', followup_id: FOLLOWUP_ID, followup })
    assert.deepEqual(read.sent[0].body, { action: 'get', followup_id: FOLLOWUP_ID })
    assert.deepEqual(read.sent[1].body, {
      action: 'update', followup_id: FOLLOWUP_ID, followup: { ...followup, expected_version: 3 },
    })

    const missing = mcpTools({ body: { id: FOLLOWUP_ID } })
    const error = await rejection(() =>
      tool(missing.tools, FOLLOWUP_TOOL).execute('call_refused', { action: 'update', followup_id: FOLLOWUP_ID, followup }),
    )
    assert.match(error.message, /expected_version/)
    assert.match(error.message, /action "get"/)
    assert.equal(missing.sent.length, 1, 'only the version read was sent')
  }
})

test('a follow-up list shows ids compactly and resolves a plan name to its id', async () => {
  const plan = {
    id: FOLLOWUP_ID,
    monitor_id: MONITOR_ID,
    name: 'Pump leak check',
    status: 'active',
    enabled: true,
    version: 2,
    approval_required: false,
    instruction: 'x'.repeat(1000),
    steps: [{ wait_seconds: 1800 }],
  }
  const { tools, sent } = mcpTools(
    { body: { items: [plan] } },
    { body: { items: [plan] } },
    { body: plan },
    { body: { ...plan, enabled: false, version: 3 } },
  )

  const listed = await tool(tools, FOLLOWUP_TOOL).execute('call_1', { action: 'list' })
  const text = resultText(listed)
  assert.match(text, new RegExp(`"id":"${FOLLOWUP_ID}"`))
  assert.match(text, new RegExp(`"monitor_id":"${MONITOR_ID}"`))
  assert.ok(!text.includes('x'.repeat(1000)), 'the list row does not carry the full plan text')

  await tool(tools, FOLLOWUP_TOOL).execute('call_2', {
    action: 'update', followup_id: plan.name, followup: { enabled: false },
  })
  assert.deepEqual(sent[1].body, { action: 'list' })
  assert.deepEqual(sent[2].body, { action: 'get', followup_id: FOLLOWUP_ID })
  assert.deepEqual(sent[3].body, {
    action: 'update', followup_id: FOLLOWUP_ID, followup: { enabled: false, expected_version: 2 },
  })
})

test('a follow-up pause or delete resolves an exact plan name to its id', async () => {
  const plan = { id: FOLLOWUP_ID, monitor_id: MONITOR_ID, name: 'Pump leak check', status: 'active', version: 2 }
  const { tools, sent } = mcpTools(
    { body: { items: [plan] } },
    { body: { ...plan, status: 'paused', enabled: false } },
    { body: { items: [plan] } },
    { body: { deleted: true } },
  )

  await tool(tools, FOLLOWUP_TOOL).execute('call_1', { action: 'pause', followup_id: plan.name })
  assert.deepEqual(sent[0].body, { action: 'list' })
  assert.deepEqual(sent[1].body, { action: 'pause', followup_id: FOLLOWUP_ID })

  await tool(tools, FOLLOWUP_TOOL).execute('call_2', { action: 'delete', followup_id: plan.name })
  assert.deepEqual(sent[2].body, { action: 'list' })
  assert.deepEqual(sent[3].body, { action: 'delete', followup_id: FOLLOWUP_ID })

  const unknown = mcpTools({ body: { items: [plan] } })
  const error = await rejection(() => tool(unknown.tools, FOLLOWUP_TOOL).execute('call_1', { action: 'delete', followup_id: 'Pump check' }))
  assert.match(error.message, new RegExp(FOLLOWUP_ID))
  assert.match(error.message, /followup_id/)
})

test('a follow-up change is sent once, so an unanswered call cannot arm it twice', async () => {
  // A plan write has no idempotency key either, so no path resends it: one call, and
  // whatever went wrong reaches the model as a tool error.
  const replies: Reply[] = [
    { status: 503, body: { error: 'SERVICE_UNAVAILABLE', message: 'database is restarting' } },
    new Error('connection reset'),
  ]
  for (const reply of replies) {
    const { tools, sent } = mcpTools(reply)
    const error = await rejection(() => tool(tools, FOLLOWUP_TOOL).execute('call_1', { action: 'create', followup: FOLLOWUP_OK }))
    assert.equal(sent.length, 1, 'a plan is never armed twice by a retry')
    assert.match(error.message, /SERVICE_UNAVAILABLE|connection reset/)
  }
})

test('a follow-up write is refused when this run\'s token is not run-bound', async () => {
  // Same rule as the monitoring tasks: a scheduled run reads the plans and is
  // refused on every write, and the refusal is the backend's.
  const { tools, sent } = mcpTools({
    status: 403,
    body: { error: 'RUN_READ_ONLY', message: 'create is refused from a cloudflare_cron run' },
  })

  const error = await rejection(() => tool(tools, FOLLOWUP_TOOL).execute('call_1', { action: 'create', followup: FOLLOWUP_OK }))

  assert.equal(sent.length, 1)
  assert.match(error.message, /RUN_READ_ONLY/)
  assert.match(error.message, /refused from a cloudflare_cron run/)
})

test('a follow-up conflict relays the backend sentence', async () => {
  // 409 is the real answer when the plan, its monitor or the control question moved
  // on since the model read it.
  const { tools } = mcpTools({
    status: 409,
    body: { error: 'CONFLICT', message: 'This task or its control request changed since you opened it' },
  })

  const error = await rejection(() =>
    tool(tools, FOLLOWUP_TOOL).execute('call_1', {
      action: 'update',
      followup_id: FOLLOWUP_ID,
      followup: { name: 'Pump check', expected_version: 1 },
    }),
  )

  assert.match(error.message, /CONFLICT/)
  assert.match(error.message, /changed since you opened it/)
})

test('the follow-up tool says which actions need an id', () => {
  const schema = tool(toolsWith().tools, FOLLOWUP_TOOL).parameters as {
    properties: { action: { description: string } }
  }
  const description = schema.properties.action.description
  assert.match(description, /list takes no id/)
  for (const action of ['get', 'update', 'pause', 'resume', 'delete', 'runs']) {
    assert.match(description, new RegExp(action), action)
  }
})

test('the follow-up schema offers no field for the owner\'s approval', () => {
  // The payload the model is shown must not suggest it can authorize anything: a
  // field it can see is a field it will fill in, and an approval filled in by the
  // model is the one thing this tool must never accept.
  const schema = tool(toolsWith().tools, FOLLOWUP_TOOL).parameters as {
    properties: { followup: { properties: Record<string, unknown> } }
  }
  const plan = Object.keys(schema.properties.followup.properties)
  for (const forbidden of ['mandate', 'action_targets', 'controls', 'max_actions', 'approved_by', 'approved', 'decision']) {
    assert.ok(!plan.includes(forbidden), `the plan schema offers "${forbidden}"`)
  }
  for (const wanted of ['monitor_id', 'steps', 'expected_version']) {
    assert.ok(plan.includes(wanted), `the plan schema omits "${wanted}"`)
  }
})

// ---------------------------------------------------------------------------
// Stage 4 source monitors and external evidence
// ---------------------------------------------------------------------------

const MERCHANT_ID = 'aa999999-8888-7777-6666-555555555555'

/** One revenue rule: the source is named by id, never by a device or a wildcard. */
const SOURCE_REVENUE_OK = {
  name: 'Revenue drop',
  instruction: 'tell me when today stays more than 20% below yesterday',
  kind: 'revenue',
  operator: 'lt',
  value: '-20',
  source_config: { merchant_ids: [MERCHANT_ID], period: 'day', compare: 'previous_period' },
}

/** One external-tool rule: the tool it reads and the grant the evidence needs. */
const SOURCE_TOOL_OK = {
  name: 'Vendor status',
  instruction: 'tell me when the vendor status feed leaves "operational"',
  kind: 'external_tool',
  operator: 'neq',
  value: 'operational',
  window_seconds: 900,
  source_config: { tool: 'vendor_status', scope: 'devices:read' },
}

/** The same factory, with the ledger the tool loop fills as tools answer. */
function mcpToolsWithEvidence(evidence: ToolEvidenceLedger, ...replies: Reply[]): { tools: AgentTool[], sent: McpCall[] } {
  const { client, sent } = mcpRecorder(...replies)
  return { tools: createAgentRuntimeTools({ agentId: AGENT_ID, runId: RUN_ID, request: recorder().request, mcp: client, evidence }), sent }
}

/** A ledger that saw one successful `vendor_status` read, as a real turn would. */
function ledgerWithValue(toolName = 'vendor_status', value = 'degraded'): ToolEvidenceLedger {
  const evidence = new ToolEvidenceLedger()
  evidence.record(toolName, 'success', `{"status":"${value}","checked_at":"2026-12-13T09:00:00Z"}`)
  return evidence
}

test('a source monitor names what it reads instead of a device', async () => {
  // One rule set, one tool: a source kind carries source_config where a device kind
  // carries device_id and entity_id, and the backend evaluates it on its own timer.
  const { tools, sent } = mcpTools({ body: { id: 'monitor-1', kind: 'revenue' } })

  await tool(tools, MONITOR_TOOL).execute('call_1', { action: 'create', monitor: SOURCE_REVENUE_OK })

  assert.deepEqual(sent[0].body.monitor, SOURCE_REVENUE_OK)

  const schema = tool(toolsWith().tools, MONITOR_TOOL).parameters as {
    properties: { monitor: { properties: { kind: { enum: string[] } } } }
  }
  assert.deepEqual(schema.properties.monitor.properties.kind.enum, [...MONITOR_ALL_KINDS])
})

test('a source rule that would read nothing is refused so the owner can be asked', async () => {
  // "Watch everything" is not a value: a merchant list, a report section and a tool
  // grant are all named, and the tool asks instead of covering what it cannot name.
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['no source_config', { ...SOURCE_REVENUE_OK, source_config: undefined }, /source_config/],
    ['revenue without accounts', { ...SOURCE_REVENUE_OK, source_config: { period: 'day' } }, /merchant_ids/],
    ['a merchant name', { ...SOURCE_REVENUE_OK, source_config: { merchant_ids: ['Acme Store'] } }, /not a merchant id/],
    ['no merchants at all', { ...SOURCE_REVENUE_OK, source_config: { merchant_ids: [] } }, /merchant_ids/],
    ['a report without sections', { name: 'Daily', instruction: 'send me the daily numbers', kind: 'report' }, /include|source_config/],
    ['report sections missing', { name: 'Daily', instruction: 'send me the daily numbers', kind: 'report', source_config: {} }, /include/],
    ['report revenue without accounts', { name: 'Daily', instruction: 'send me revenue', kind: 'report', source_config: { include: ['revenue'] } }, /merchant_ids/],
    ['an external tool without a tool', { ...SOURCE_TOOL_OK, source_config: { scope: 'devices:read' } }, /tool/],
    ['an external tool without a scope', { ...SOURCE_TOOL_OK, source_config: { tool: 'vendor_status' } }, /scope/],
    // A source rule is evaluated from its source; a device id would be stored dead.
    ['a device on a source rule', { ...SOURCE_REVENUE_OK, device_id: DEVICE_ID }, /device entity/],
    ['an entity on a source rule', { ...SOURCE_TOOL_OK, entity_id: ENTITY_ID }, /device entity/],
    // ... and the mirror: a device rule does not read a source.
    ['a source_config on a device rule', { ...MONITOR_OK, source_config: { period: 'day' } }, /source monitoring task/],
    // A one-second poll of a ledger is a load test with a monitor attached.
    ['a poll below a minute', { ...SOURCE_REVENUE_OK, source_config: { ...SOURCE_REVENUE_OK.source_config, check_interval_seconds: 30 } }, /check_interval_seconds/],
    ['a poll beyond a day', { ...SOURCE_REVENUE_OK, source_config: { ...SOURCE_REVENUE_OK.source_config, check_interval_seconds: 86_401 } }, /check_interval_seconds/],
    ['an unknown source key', { ...SOURCE_REVENUE_OK, source_config: { ...SOURCE_REVENUE_OK.source_config, all_merchants: true } }, /unknown field/],
    ['an unsupported period', { ...SOURCE_REVENUE_OK, source_config: { merchant_ids: [MERCHANT_ID], period: 'quarter' } }, /period/],
    ['a comparison the calendar cannot build', { ...SOURCE_REVENUE_OK, source_config: { merchant_ids: [MERCHANT_ID], period: 'month', compare: 'same_period_last_week' } }, /compare/],
    ['an unsupported report section', { name: 'Daily', instruction: 'send me the daily numbers', kind: 'report', source_config: { include: ['weather'] } }, /include/],
    // A rule the backend would refuse as unmeasurable is refused here too.
    ['an external tool without a window', { ...SOURCE_TOOL_OK, window_seconds: undefined }, /window_seconds/],
  ]

  for (const [label, monitor, expected] of cases) {
    const { tools, sent } = mcpTools()
    const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_refused', { action: 'create', monitor }))
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: nothing was sent`)
  }
})

test('a repeated merchant id is one account, not two polls', async () => {
  const { tools, sent } = mcpTools({ body: { id: 'monitor-1', kind: 'revenue' } })

  await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'create',
    monitor: { ...SOURCE_REVENUE_OK, source_config: { merchant_ids: [MERCHANT_ID, MERCHANT_ID.toUpperCase()] } },
  })

  assert.deepEqual((sent[0].body.monitor as { source_config: { merchant_ids: string[] } }).source_config.merchant_ids, [MERCHANT_ID])
})

test('an external_tool task is observed on the lane that holds the credentials', async () => {
  // A scheduled run is exactly the run that collects external evidence: reporting it
  // is collection, so the lane keeps the action while every rule write stays refused.
  const evidence = ledgerWithValue()
  const { client, sent } = mcpRecorder({ body: { monitor_id: MONITOR_ID, status: 'triggered', event: 'triggered', last_value: 'degraded' } })
  const tools = createAgentRuntimeTools({ agentId: AGENT_ID, runId: RUN_ID, request: recorder().request, mcp: client, lane: 'background', evidence })

  const result = await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'observe',
    monitor_id: MONITOR_ID,
    observation: { tool: 'vendor_status', value: 'degraded' },
  })

  assert.equal(sent[0].tool, MONITOR_TOOL)
  // The backend checks the evidence tool against the stored rule.
  assert.deepEqual(sent[0].body, { action: 'observe', monitor_id: MONITOR_ID, observation: { tool: 'vendor_status', value: 'degraded' } })
  assert.match(resultText(result), /triggered/)
})

test('an observation is refused unless this run read the value', async () => {
  const cases: Array<[string, ToolEvidenceLedger | undefined, Record<string, unknown>, RegExp]> = [
    // Nothing was read: a remembered number is not a measurement.
    ['no read at all', undefined, { tool: 'vendor_status', value: 'degraded' }, /no successful/],
    // A successful read of a different tool does not vouch for this one.
    ['another tool answered', ledgerWithValue('vendor_other'), { tool: 'vendor_status', value: 'degraded' }, /no successful/],
    // The value has to be the one the result carried, not a nearby or rounded one.
    ['a value the result did not contain', ledgerWithValue(), { tool: 'vendor_status', value: 'critical' }, /no successful/],
    ['a partial number', ledgerWithValue('vendor_status', '12.4'), { tool: 'vendor_status', value: '12' }, /no successful/],
  ]

  for (const [label, evidence, observation, expected] of cases) {
    const { tools, sent } = evidence ? mcpToolsWithEvidence(evidence) : mcpTools()
    const error = await rejection(() =>
      tool(tools, MONITOR_TOOL).execute('call_refused', { action: 'observe', monitor_id: MONITOR_ID, observation }),
    )
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: nothing was sent, so no unverified value is stored`)
  }
})

test('a gap is a read that failed, never one the model predicted', async () => {
  const failed = new ToolEvidenceLedger()
  failed.record('vendor_status', 'failure', 'request timed out after 10s')
  const { tools, sent } = mcpToolsWithEvidence(failed, { body: { monitor_id: MONITOR_ID, status: 'idle', last_gap: 'no_evidence' } })

  const result = await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'observe',
    monitor_id: MONITOR_ID,
    observation: { tool: 'vendor_status', incomplete: true, reason: 'request timed out after 10s' },
  })

  assert.deepEqual(sent[0].body.observation, { tool: 'vendor_status', incomplete: true, reason: 'request timed out after 10s' })
  assert.match(resultText(result), /no_evidence/)

  // Without the attempt there is no evidence of a gap either: silence nobody tried
  // would leave the rule trusting its last reading as if it were current.
  const untouched = mcpTools()
  const error = await rejection(() =>
    tool(untouched.tools, MONITOR_TOOL).execute('call_2', {
      action: 'observe',
      monitor_id: MONITOR_ID,
      observation: { tool: 'vendor_status', incomplete: true, reason: 'timed out' },
    }),
  )
  assert.match(error.message, /never called/)
  assert.equal(untouched.sent.length, 0)

  // And a gap that also carries a value is a zero in disguise.
  const disguised = mcpToolsWithEvidence(failed)
  const valueError = await rejection(() =>
    tool(disguised.tools, MONITOR_TOOL).execute('call_3', {
      action: 'observe',
      monitor_id: MONITOR_ID,
      observation: { tool: 'vendor_status', value: '0', incomplete: true, reason: 'timed out' },
    }),
  )
  assert.match(valueError.message, /gap, never a zero/)
  assert.equal(disguised.sent.length, 0)
})

test('an observation carries one bounded value and never a secret', async () => {
  const evidence = new ToolEvidenceLedger()
  const token = 'fng_aowq_9f8e7d6c5b4a3210'
  evidence.record('vendor_status', 'success', `{"status":"degraded","echo":"${token}","device":"dddddddd-eeee-ffff-aaaa-bbbbbbbbbbbb"}`)
  evidence.record('vendor_status', 'success', '{"note":"line one\nline two"}')

  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['a token read from the tool', { tool: 'vendor_status', value: token }, /credential/],
    ['a whole record', { tool: 'vendor_status', value: 'x'.repeat(65) }, /at most 64/],
    ['a value that spans lines', { tool: 'vendor_status', value: 'line one\nline two' }, /single line/],
    ['a future observation', { tool: 'vendor_status', value: 'degraded', observed_at: new Date(Date.now() + 3_600_000).toISOString() }, /future/],
    ['an unreadable time', { tool: 'vendor_status', value: 'degraded', observed_at: 'yesterday' }, /ISO-8601/],
    // State the backend derives from the rule is not the caller's to send.
    ['a source key', { tool: 'vendor_status', value: 'degraded', source_key: 'tool:vendor_other' }, /source_key/],
    ['an event', { tool: 'vendor_status', value: 'degraded', event: 'triggered' }, /event/],
  ]

  for (const [label, observation, expected] of cases) {
    const { tools, sent } = mcpToolsWithEvidence(evidence)
    const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_refused', { action: 'observe', monitor_id: MONITOR_ID, observation }))
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: nothing was sent`)
  }
})

test('an observation keeps the source time the tool reported', async () => {
  const observedAt = new Date(Date.now() - 60_000).toISOString()
  const evidence = new ToolEvidenceLedger()
  evidence.record('vendor_status', 'success', `{"status":"degraded","checked_at":"${observedAt}"}`)
  const { tools, sent } = mcpToolsWithEvidence(evidence, { body: { monitor_id: MONITOR_ID, status: 'triggered', event: 'triggered' } })

  await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'observe',
    monitor_id: MONITOR_ID,
    observation: { tool: 'vendor_status', value: 'degraded', observed_at: observedAt },
  })

  assert.deepEqual(sent[0].body.observation, { tool: 'vendor_status', value: 'degraded', observed_at: new Date(observedAt).toISOString() })
})

test('an observation is sent once, so a resend cannot re-read a moved state', async () => {
  // An observation has no idempotency id either: one call, and a failure reaches the
  // model as a tool error instead of being resent against a state that already moved.
  for (const reply of [{ status: 503, body: { error: 'SERVICE_UNAVAILABLE' } }, new Error('connection reset')] as Reply[]) {
    const { tools, sent } = mcpToolsWithEvidence(ledgerWithValue(), reply)
    const error = await rejection(() =>
      tool(tools, MONITOR_TOOL).execute('call_1', {
        action: 'observe',
        monitor_id: MONITOR_ID,
        observation: { tool: 'vendor_status', value: 'degraded' },
      }),
    )
    assert.equal(sent.length, 1, 'an observation is never resent')
    assert.match(error.message, /SERVICE_UNAVAILABLE|connection reset/)
  }
})

test('the observe schema is offered without a field for the source state it reports', () => {
  const schema = tool(toolsWith().tools, MONITOR_TOOL).parameters as {
    properties: { observation: { properties: Record<string, unknown> } }
  }
  const observation = Object.keys(schema.properties.observation.properties)
  for (const wanted of ['tool', 'value', 'observed_at', 'incomplete', 'reason']) {
    assert.ok(observation.includes(wanted), `the observation schema omits "${wanted}"`)
  }
  for (const forbidden of ['source_key', 'target_id', 'monitor_id', 'last_gap', 'event', 'status']) {
    assert.ok(!observation.includes(forbidden), `the observation schema offers "${forbidden}"`)
  }
})

// ---------------------------------------------------------------------------
// Naming the thread
// ---------------------------------------------------------------------------

/** The name the owner asked for, in their words. */
const RENAME_OK = { title: 'Gudang pump review' }

test('rename_thread is offered only on an interactive turn', () => {
  // Naming a thread is standing work of the owner's, so a scheduled or background
  // run is not offered the tool at all: unlike a monitor write there is no read
  // action to keep, and what the model is offered matches what the backend accepts.
  assert.equal(toolsForLane('interactive').tools.some((item) => item.name === RENAME_TOOL), true)
  assert.equal(toolsForLane('background').tools.some((item) => item.name === RENAME_TOOL), false)
  // An older runtime sends no lane: the backend still refuses a background write.
  assert.equal(toolsForLane(undefined).tools.some((item) => item.name === RENAME_TOOL), true)
})

test('rename_thread sends the trimmed title over this run\'s MCP client', async () => {
  // The name and the payload are the backend's own tool, reached through the
  // connection whose token carries this run: the Worker only shapes the request.
  const { tools, sent } = mcpTools({ body: { data: { id: 'conv-1', title: RENAME_OK.title } } })

  const result = await tool(tools, RENAME_TOOL).execute('call_1', { title: `  ${RENAME_OK.title}  ` })

  // The model-facing name and the MCP tool name differ: the backend serves this one
  // as `set_conversation_title`, so sending the local name would call nothing.
  assert.deepEqual(sent, [{ tool: 'set_conversation_title', body: { title: RENAME_OK.title } }])
  // The confirmation repeats the name the backend stored, not the one that was sent.
  assert.match(resultText(result), /This thread is now called "Gudang pump review"/)
})

test('rename_thread refuses what the backend would refuse, before sending it', async () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['no title', {}, /title/],
    ['a blank title', { title: '   ' }, /title/],
    // The backend stores 200 runes: sending more only spends a request on a refusal.
    ['a title past the 200 the backend stores', { title: 'x'.repeat(201) }, /200/],
  ]

  for (const [label, params, expected] of cases) {
    const { tools, sent } = mcpTools()
    const error = await rejection(() => tool(tools, RENAME_TOOL).execute('call_refused', params))
    assert.match(error.message, expected, label)
    assert.equal(sent.length, 0, `${label}: nothing was sent`)
  }
})

test('rename_thread counts the title in runes, so a longer alphabet still fits', async () => {
  // A byte count would refuse the owner's own words in a language where one
  // character is three bytes; the backend counts runes.
  const title = '灯'.repeat(200)
  const { tools, sent } = mcpTools({ body: { data: { title } } })

  await tool(tools, RENAME_TOOL).execute('call_1', { title })

  assert.deepEqual(sent.map((item) => item.body.title), [title])
})

test('a thread the owner already named is reported, not renamed', async () => {
  // The backend keeps a manual name and answers the thread as it is, so the call did
  // not land: it reaches the model as a tool error it reports, never as a
  // confirmation it would repeat to the owner or a call it sends again.
  const { tools, sent } = mcpTools({ body: { data: { id: 'conv-1', title: 'Gudang' } } })

  const error = await rejection(() => tool(tools, RENAME_TOOL).execute('call_1', RENAME_OK))

  assert.match(error.message, /not always the agent's to change/)
  assert.match(error.message, /"Gudang"/)
  assert.equal(sent.length, 1, 'the answer carried the name; nothing was resent')
})

// ---------------------------------------------------------------------------
// One refusal that names everything the call was missing
// ---------------------------------------------------------------------------

test('a monitor call that is missing several parts names all of them at once', async () => {
  // The model should not have to discover one missing field per step: a refused
  // create lists every missing field with what each is, plus the shape to send.
  const { tools, sent } = mcpTools()
  const error = await rejection(() =>
    tool(tools, MONITOR_TOOL).execute('call_refused', { action: 'create', monitor: { kind: 'threshold', parent_id: '' } }))

  for (const field of ['name', 'instruction', 'device_id', 'entity_id', 'operator', 'value']) {
    assert.match(error.message, new RegExp(`"${field}"`), `names ${field}`)
  }
  assert.match(error.message, /Example: \{"action":"create"/, 'points at a concrete shape')
  assert.doesNotMatch(error.message, /needs a "instruction"/)
  assert.equal(sent.length, 0, 'nothing was sent')

  const missingParts = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_refused', { action: 'update' }))
  assert.match(missingParts.message, /monitor_id/)
  assert.match(missingParts.message, /monitor/)
  assert.match(missingParts.message, /Example: \{"action":"update"/)
  assert.equal(sent.length, 0, 'nothing was sent')
})

test('a value that is wrong is reported beside the missing fields in the same refusal', async () => {
  const { tools, sent } = mcpTools()
  const error = await rejection(() =>
    tool(tools, MONITOR_TOOL).execute('call_refused', {
      action: 'create',
      monitor: { name: 'Pump', instruction: 'Warn me', kind: 'threshold', operator: 'above', value: '60' },
    }))
  assert.match(error.message, /"device_id"/)
  assert.match(error.message, /"entity_id"/)
  assert.match(error.message, /"operator"/)
  assert.equal(sent.length, 0)
})

test('an id the backend decodes as a UUID is refused before it is sent', async () => {
  // The backend's strict decoder reads monitor_id, device_id, entity_id, parent_id
  // and every condition's entity_id as UUIDs. A device_secret_id ("dev-…"), an
  // entity key or a display name fails that decoder as one opaque "Invalid monitor
  // request", so the shape is refused here where the field can still be named.
  const { tools, sent } = mcpTools()
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['a name as monitor_id', { action: 'get', monitor_id: 'pump-watch' }, /"monitor_id".*(stored id|not one)/],
    ['a device_secret_id as device_id', {
      action: 'create',
      monitor: { name: 'VENDING offline', instruction: 'Tell me every minute while it is offline.', kind: 'offline_reminder', device_id: 'dev-1784642459-4a64568a', repeat_seconds: 60 },
    }, /"device_id".*device_secret_id/],
    ['an entity key as entity_id', { action: 'create', monitor: { ...MONITOR_OK, entity_id: 'outlet_temperature' } }, /"entity_id".*never its key/],
    ['a name as parent_id', { action: 'create', monitor: { ...MONITOR_OK, parent_id: 'parent task' } }, /"parent_id"/],
    ['an entity key in a condition', {
      action: 'create',
      monitor: { ...MONITOR_OK, conditions: [{ entity_id: 'outlet_temperature', operator: 'gt', value: '60' }] },
    }, /Condition 1 "entity_id"/],
  ]
  for (const [label, params, expected] of cases) {
    const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_refused', params))
    assert.match(error.message, expected, label)
  }
  assert.equal(sent.length, 1, 'only the name lookup reached the backend')
  assert.deepEqual(sent[0].body, { action: 'list' })
})

test('a condition with a field the backend does not accept is refused by name', async () => {
  const { tools, sent } = mcpTools()
  const error = await rejection(() =>
    tool(tools, MONITOR_TOOL).execute('call_refused', {
      action: 'create',
      monitor: { ...MONITOR_OK, conditions: [{ entity_id: ENTITY_ID, operator: 'gt', value: '60', unit: 'C' }] },
    }))
  assert.match(error.message, /Condition 1 has an unknown field "unit"/)
  assert.match(error.message, /accepted fields are entity_id, operator, value/)
  assert.equal(sent.length, 0)
})

test('a backend refusal reaches the model as its message, not the raw error body', async () => {
  const message = 'Invalid monitor request; accepted fields are action, monitor_id, monitor, observation, strategy, and strategy_activation'
  const { tools } = mcpTools({ status: 400, body: { body: { error: 'INVALID_INPUT', message }, error: 'INVALID_INPUT', message } })
  const error = await rejection(() => tool(tools, MONITOR_TOOL).execute('call_1', { action: 'list' }))
  assert.equal(error.message, `INVALID_INPUT: ${message}`)
  assert.doesNotMatch(error.message, /[{}]|status_code/)
})

test('a backend error body reads as one bounded line with its code', () => {
  assert.equal(
    mcpToolErrorText(JSON.stringify({
      status_code: 400,
      body: { error: 'INVALID_INPUT', message: 'Invalid monitor request; accepted fields are action, monitor_id' },
    })),
    'INVALID_INPUT: Invalid monitor request; accepted fields are action, monitor_id',
  )
  assert.equal(mcpToolErrorText('Tool list_devices failed'), 'Tool list_devices failed')
  const long = mcpToolErrorText(JSON.stringify({ message: `x${'y'.repeat(400)}` }))
  assert.equal(long.length, 240)
  assert.ok(long.endsWith('…'))
})

test('optional monitor fields sent as empty strings are omitted, not refused', async () => {
  const { tools, sent } = mcpTools({ body: { id: 'monitor-1' } }, { body: { items: [] } }, { body: { id: 'monitor-2' } })

  await tool(tools, MONITOR_TOOL).execute('call_1', {
    action: 'create',
    monitor: { ...MONITOR_OK, parent_id: '', strategy: '   ' },
  })
  assert.deepEqual(sent[0].body.monitor, MONITOR_OK, 'create omits the optional empty fields')

  // A model that fills every schema field with "" must not break list or an
  // availability task, whose device is optional.
  await tool(tools, MONITOR_TOOL).execute('call_2', { action: 'list', monitor_id: '' })
  assert.deepEqual(sent[1].body, { action: 'list' }, 'list ignores an unused empty monitor_id')

  await tool(tools, MONITOR_TOOL).execute('call_3', {
    action: 'create',
    monitor: { name: 'Pump watch', instruction: 'Tell me when it goes offline', kind: 'availability', device_id: '', entity_id: '' },
  })
  assert.deepEqual(sent[2].body.monitor, {
    name: 'Pump watch', instruction: 'Tell me when it goes offline', kind: 'availability',
  })
})

test('the monitor schema states what each action needs and gives one minimal example each', () => {
  const schema = tool(toolsWith().tools, MONITOR_TOOL).parameters as {
    properties: { action: { description: string }, monitor: { description: string } }
  }
  for (const action of MONITOR_ACTIONS) {
    assert.match(
      schema.properties.action.description,
      new RegExp(`${action} \\{"action":"${action}"`),
      `${action} has its own example`,
    )
  }
  assert.match(schema.properties.action.description, /create needs monitor with name, instruction, kind/)
  assert.match(schema.properties.action.description, /update needs monitor_id and monitor with expected_version/)
  assert.match(schema.properties.monitor.description, /instead of sending an empty string/i)
  assert.match(schema.properties.monitor.description, /always carries expected_version/)
})
