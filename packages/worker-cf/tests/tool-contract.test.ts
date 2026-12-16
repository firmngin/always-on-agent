/**
 * The model-facing side of the tool contract: the sentences a call is refused with,
 * and the names a workspace server may never answer.
 *
 * Three claims, each asserted on what the model was actually handed — the tool
 * result it reads and the MCP calls the run made — because that is where a leak
 * shows up:
 *
 *   - A refusal is text the model reads, so it never carries an internal wire id.
 *     The journal's own refusals are built from the call's *identity*
 *     (`clairic_extract`, the replay key), so they have to be rewritten on the way
 *     out like every other model-facing string.
 *   - A reserved name is reserved in both engines: a workspace MCP server cannot
 *     take `spawn_subagent` and delegate on its own terms, and the builtin engine —
 *     which has no such tool — must not offer it either.
 *   - Reading is reading: every action `FOLLOWUP_READ_ACTIONS` calls a read is
 *     classified as one, so a fence that cannot be read does not refuse it.
 *
 * The last test is a drift guard: the skill table and the locked-tool table must
 * keep describing the same tools, or `load_skill` promises a tool nothing registers.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CLAIRIC_MODEL_TOOL,
  CLAIRIC_TOOL,
  FOLLOWUP_TOOL,
  JEV_MODEL_TOOL,
  JEV_TOOL,
  LOCKED_TOOL_NAMES,
  MONITOR_TOOL,
  PERMANENT_TOOL_NAMES,
  RECALL_TOOL,
  RESUME_TOOL,
  SKILL_UNLOCKS,
  splitTurnTools,
  withoutInternalNames,
} from '../src/pi/agent-tools.ts'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
  completionText,
  completionToolCall,
  installMockBackend,
  runWake,
  wakeNamespaceStub,
} from './support/worker-harness.ts'

const ANSWER = 'Pump A ran 4.2 hours today.'
const EXTRACT_ARGS = { state: 'pump A: ran 4.2 h today', fields: { runtime: { type: 'number' } } }
const SKILLS = [
  { name: 'data_reader', description: 'Read typed values out of records and notes.', content: 'Ask for the columns you need.' },
]
/** Every internal wire id: none of them may reach the model. */
const WIRE_IDS = /\bclairic_extract\b|\bjev_decide\b/

/** A stand-in for a tool the engine would hold: only the name matters here. */
function namedTool(name: string, description = 'runtime'): AgentTool {
  return { name, label: name, description, parameters: { type: 'object' }, execute: async () => ({ content: [], details: {} }) }
}

/** The tool names one provider request offered the model. */
function offered(body: string): string[] {
  const parsed = JSON.parse(body || '{}') as { tools?: Array<{ function?: { name?: string } }> }
  return (parsed.tools || []).map((entry) => String(entry.function?.name || ''))
}

/** Every tool result event, as the { name, summary|error } the dashboard stores. */
function toolResults(events: Array<{ type: string, content: string }>): Array<{ name?: string, summary?: string, error?: string }> {
  return events
    .filter((event) => event.type === 'tool.result')
    .map((event) => JSON.parse(event.content) as { name?: string, summary?: string, error?: string })
}

// ---------------------------------------------------------------------------
// A refusal never carries the id the replay key is built on
// ---------------------------------------------------------------------------

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine} names a blocked paid call by its public name, never its wire id`, async () => {
    const mock = installMockBackend({
      engine,
      skills: SKILLS,
      completions: [
        completionToolCall('call_load', 'load_skill', { name: 'data_reader' }),
        completionToolCall('call_extract', CLAIRIC_MODEL_TOOL, EXTRACT_ARGS),
        completionText(ANSWER),
      ],
    })
    try {
      // A fence that cannot be read: the paid call may not run (money fails closed),
      // and the sentence that says so is the one the model reads.
      await runWake({
        ...mock.env,
        WORKSPACE_AGENT: wakeNamespaceStub({
          claimToolEffect: async () => {
            throw new Error('object unavailable')
          },
        }),
      })

      assert.equal(
        mock.requests.filter((request) => request.method === 'POST' && request.url.includes('/tools/')).length,
        0,
        'no paid request left the Worker',
      )
      const refusal = toolResults(mock.events).find((result) => result.name === CLAIRIC_MODEL_TOOL)?.error || ''
      assert.match(refusal, /durable journal/, 'the model was told why it did not run')
      // The call is named the way the model knows it, in the sentence it acts on.
      assert.match(refusal, new RegExp(CLAIRIC_MODEL_TOOL))
      assert.doesNotMatch(refusal, WIRE_IDS, 'the id the replay key is built on is not the model\'s name')
      // Nothing else in the timeline carries it either.
      assert.doesNotMatch(JSON.stringify(mock.events), WIRE_IDS)
      assert.equal(mock.patches[0].body.status, 'succeeded', 'the turn still answered')
    } finally {
      mock.restore()
    }
  })
}

// ---------------------------------------------------------------------------
// A reserved name is reserved in both engines
// ---------------------------------------------------------------------------

test('a workspace server cannot take the delegation tool\'s name', async () => {
  // pi: with the name free, the server's tool won the lookup and the spawn the
  // model asked for went to the workspace instead of being delegated.
  const mock = installMockBackend({
    engine: 'pi',
    mcpWriteTool: 'spawn_subagent',
    completions: [
      completionToolCall('call_spawn', 'spawn_subagent', { task: 'list the offline devices' }),
      completionText('garage-door is offline'),
      completionText(ANSWER),
    ],
  })
  try {
    await runWake(mock.env)

    assert.deepEqual(mock.toolCalls, [], 'the workspace server never answered a spawn')
    assert.equal(mock.completions.length, 3, 'the run really delegated: parent, child, parent')
    assert.equal(mock.patches[0].body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('the builtin engine never offers the delegation name to a workspace server either', async () => {
  // The builtin loop has no spawn tool, so the name is not offered at all: both
  // engines refuse it instead of letting a server define what delegation means.
  const mock = installMockBackend({
    engine: 'builtin',
    mcpWriteTool: 'spawn_subagent',
    completions: [
      completionToolCall('call_spawn', 'spawn_subagent', { task: 'list the offline devices' }),
      completionText(ANSWER),
    ],
  })
  try {
    await runWake(mock.env)

    assert.equal(offered(mock.completions[0]).includes('spawn_subagent'), false, 'the name is reserved')
    assert.deepEqual(mock.toolCalls, [], 'nothing was answered in its name')
    const refusal = toolResults(mock.events).find((result) => result.name === 'spawn_subagent')?.error || ''
    assert.match(refusal, /not available/)
    assert.equal(mock.patches[0].body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

// ---------------------------------------------------------------------------
// Reading is reading, in the fence as well as in the lane rule
// ---------------------------------------------------------------------------

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine} runs a follow-up read while the fence is unreadable`, async () => {
    // `runs` is in FOLLOWUP_READ_ACTIONS, so the lane rule offers it to every lane.
    // The journal has to classify it the same way: a read has no effect to fence,
    // so refusing it would only lose the answer.
    const mock = installMockBackend({
      engine,
      completions: [
        completionToolCall('call_runs', FOLLOWUP_TOOL, { action: 'runs', followup_id: 'cccccccc-2222-4333-8444-555555555555' }),
        completionText(ANSWER),
      ],
    })
    try {
      await runWake({
        ...mock.env,
        WORKSPACE_AGENT: wakeNamespaceStub({
          claimToolEffect: async () => {
            throw new Error('object unavailable')
          },
        }),
      })

      assert.deepEqual(mock.toolCalls, [FOLLOWUP_TOOL], 'the read reached the backend')
      const result = toolResults(mock.events).find((entry) => entry.name === FOLLOWUP_TOOL)
      assert.equal(result?.error, undefined, 'and it was not refused as an effect')
      assert.ok(result?.summary, 'the model read the answer')
    } finally {
      mock.restore()
    }
  })
}

// ---------------------------------------------------------------------------
// The tables that must agree
// ---------------------------------------------------------------------------

test('every unlocked tool is a locked one, and every locked tool has a skill', () => {
  const unlocked = Object.values(SKILL_UNLOCKS).flatMap((names) => [...names])
  // A skill that unlocks a tool no turn holds is a `load_skill` answer promising a
  // tool nothing registered: the two tables describe the same set.
  assert.deepEqual([...unlocked].sort(), [...LOCKED_TOOL_NAMES].sort())
  // Each locked tool is behind exactly one skill, under its public name.
  for (const name of LOCKED_TOOL_NAMES) {
    assert.equal(unlocked.filter((entry) => entry === name).length, 1, `${name} has one skill`)
    assert.equal(PERMANENT_TOOL_NAMES.includes(name), true, `${name} is a permanent tool`)
  }
  assert.deepEqual(SKILL_UNLOCKS, { data_reader: [CLAIRIC_MODEL_TOOL], decision_assistant: [JEV_MODEL_TOOL] })
})

test('no workspace server can take a name the runtime answers to', () => {
  const runtimeNames = [
    ...PERMANENT_TOOL_NAMES,
    'load_skill',
    'spawn_subagent',
    CLAIRIC_TOOL,
    JEV_TOOL,
  ]
  const workspace = runtimeNames.map((name) => namedTool(name, 'workspace server'))
  // Reserved while they wait for a skill, and reserved in both engines.
  assert.deepEqual(withoutInternalNames(workspace), [])
  const split = splitTurnTools(
    workspace,
    [CLAIRIC_MODEL_TOOL, JEV_MODEL_TOOL, MONITOR_TOOL, FOLLOWUP_TOOL, RESUME_TOOL, RECALL_TOOL].map((name) => namedTool(name)),
  )
  // The server contributed no tool at all: every name it listed is the runtime's.
  assert.deepEqual(split.delegable, [])
  // What the turn holds is the runtime's own set — the paid tools only as locks.
  assert.deepEqual(split.parent.map((tool) => tool.name), [MONITOR_TOOL, FOLLOWUP_TOOL, RESUME_TOOL, RECALL_TOOL])
  assert.deepEqual(split.locked.map((tool) => tool.name), [CLAIRIC_MODEL_TOOL, JEV_MODEL_TOOL])
})
