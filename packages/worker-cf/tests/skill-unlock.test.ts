/**
 * Paid tools as skills, under the names the model reads.
 *
 * `clairic_extract` and `jev_decide` are the internal wire ids: they are what the
 * runtime endpoints, the price catalogue and the journal's replay key use, and none
 * of them changes here. What the model is offered and calls is the **public alias**
 * (`data_reader`, `decision_assistant`), the same name the owner's switch travels
 * as on the claim. Neither tool is part of a turn's tool list: loading the skill
 * registers it from the *next* step, for the turn (or the spawn) that loaded it.
 *
 * Every claim here is about what the provider was offered, so it is asserted on the
 * request bodies the model received, plus the three other things a mistake would
 * leak into: the runtime's paid endpoint (one POST, under the internal wire id), the
 * run journal (the canonical key and the pinned request id) and the workspace MCP
 * connection (a name that was never offered must never be answered there).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
  CLAIRIC_MODEL_TOOL,
  CLAIRIC_TOOL,
  FOLLOWUP_TOOL,
  JEV_MODEL_TOOL,
  JEV_TOOL,
  LOCKED_TOOL_NAMES,
  MONITOR_TOOL,
  RENAME_TOOL,
  RESUME_TOOL,
  SKILL_UNLOCKS,
  canonicalToolName,
  createAgentRuntimeTools,
  notOfferedText,
  publicToolName,
  splitTurnTools,
} from '../src/pi/agent-tools.ts'
import { withSkillUnlocks, type SkillDefinition } from '../src/pi/skills.ts'
import { toolCallKey } from '../src/runtime/tool-journal.ts'
import {
  completionText,
  completionToolCall,
  completionToolCalls,
  installMockBackend,
  journalBackedObject,
  runWake,
} from './support/worker-harness.ts'

const ANSWER = 'Pump A ran 4.2 hours today.'
/** One extraction the model asks for after it loaded the data reader's skill. */
const EXTRACT_ARGS = { state: 'pump A: ran 4.2 h today, last fault 3 days ago', fields: { runtime: { type: 'number' } } }
/** The claim's skills: the public names the model reads, and nothing else. */
const SKILLS = [
  { name: 'data_reader', description: 'Read typed values out of records and notes.', content: 'Ask for the columns you need, one text column at most.' },
  { name: 'decision_assistant', description: 'Weigh explicit options against evidence.', content: 'One question per call, with its own instructions.' },
]
/** Both names one skill's tool answers to: the public one and the wire one. */
const BOTH_PAID_NAMES = [CLAIRIC_MODEL_TOOL, CLAIRIC_TOOL, JEV_MODEL_TOOL, JEV_TOOL]
/** Every internal wire id: none of them may reach the model. */
const WIRE_IDS = /\bclairic_extract\b|\bjev_decide\b/

/** The tool names one provider request offered the model. */
function offered(body: string): string[] {
  const parsed = JSON.parse(body || '{}') as { tools?: Array<{ function?: { name?: string } }> }
  return (parsed.tools || []).map((entry) => String(entry.function?.name || ''))
}

/** Every POST this run made to a paid tool's own endpoint. */
function paidPosts(requests: Array<{ method: string, url: string }>, tool: string): number {
  return requests.filter((request) => request.method === 'POST' && request.url.endsWith(`/tools/${tool}`)).length
}

function failedResult(events: Array<{ type: string, content: string }>, tool: string): string | undefined {
  const event = events.find((entry) => entry.type === 'tool.result' && JSON.parse(entry.content).name === tool)
  return event ? String(JSON.parse(event.content).error || '') : undefined
}

function succeededResult(events: Array<{ type: string, content: string }>, tool: string): string | undefined {
  const event = events.find((entry) => entry.type === 'tool.result' && JSON.parse(entry.content).name === tool)
  return event ? String(JSON.parse(event.content).summary || '') : undefined
}

// ---------------------------------------------------------------------------
// The claim contract
// ---------------------------------------------------------------------------

test('the public names are what the model is offered, and the wire ids are untouched', () => {
  // The skill is the switch, and what it unlocks is the name the model may call.
  assert.deepEqual(SKILL_UNLOCKS, { data_reader: [CLAIRIC_MODEL_TOOL], decision_assistant: [JEV_MODEL_TOOL] })
  assert.deepEqual([...LOCKED_TOOL_NAMES], [CLAIRIC_MODEL_TOOL, JEV_MODEL_TOOL])
  assert.deepEqual([CLAIRIC_MODEL_TOOL, JEV_MODEL_TOOL], ['data_reader', 'decision_assistant'])
  // The ids are what the backend bills and what the journal keys on: pinning them
  // here means no rename can arrive as a refactor (plan decision 3).
  assert.deepEqual([CLAIRIC_TOOL, JEV_TOOL], ['clairic_extract', 'jev_decide'])
  // The model's name maps back to the id, and any other name is left alone.
  assert.equal(canonicalToolName(CLAIRIC_MODEL_TOOL), CLAIRIC_TOOL)
  assert.equal(canonicalToolName(JEV_MODEL_TOOL), JEV_TOOL)
  assert.equal(canonicalToolName(CLAIRIC_TOOL), CLAIRIC_TOOL)
  assert.equal(canonicalToolName('list_devices'), 'list_devices')
})

test('no text the model reads names the vendor or an internal id', async () => {
  const tools = runtimeTools()
  for (const tool of tools) {
    const read = `${tool.name} ${String(tool.description || '')} ${JSON.stringify(tool.parameters)}`
    assert.doesNotMatch(read, /\bClairic\b|\bJev\b/, `${tool.name} description leaks the vendor`)
    assert.doesNotMatch(read, /\bclairic_extract\b|\bjev_decide\b/, `${tool.name} leaks an internal id`)
  }
  // A refusal is read by the model too, and it is the sentence a wrong payload
  // actually produces.
  const refusal = (name: string, args: Record<string, unknown>) => async () => {
    const tool = tools.find((entry) => entry.name === name)
    if (!tool) throw new Error(`${name} is not registered`)
    await tool.execute('call_refused', args)
  }
  for (const call of [
    refusal(JEV_MODEL_TOOL, { state: 'x', questions: { q: { type: 'noul' } } }),
    refusal(CLAIRIC_MODEL_TOOL, { state: 'x', fields: { a: { type: 'nonsense' } } }),
  ]) {
    await assert.rejects(call, (error: Error) => {
      assert.doesNotMatch(error.message, /\bClairic\b|\bJev\b/)
      assert.doesNotMatch(error.message, /\bclairic_extract\b|\bjev_decide\b/)
      return true
    })
  }
})

test('a turn holds no paid tool until a skill unlocks it', () => {
  const split = splitTurnTools([namedTool('list_devices')], runtimeTools())

  assert.deepEqual(split.locked.map((tool) => tool.name), [CLAIRIC_MODEL_TOOL, JEV_MODEL_TOOL])
  assert.equal(split.parent.some((tool) => BOTH_PAID_NAMES.includes(tool.name)), false)
  // The management tools are unchanged: they stay parent-only and always offered.
  assert.deepEqual(split.parent.map((tool) => tool.name), [
    'list_devices', MONITOR_TOOL, FOLLOWUP_TOOL, RESUME_TOOL, RENAME_TOOL,
  ])
  assert.deepEqual(split.delegable.map((tool) => tool.name), ['list_devices'])
})

test('a workspace tool cannot take either name a paid tool answers to', () => {
  // Both the public alias and the internal id stay reserved while the tool waits
  // for its skill: a server must not answer the call the model learned to make, and
  // it must not answer the id a run journaled before the alias existed either.
  const base = [...BOTH_PAID_NAMES.map((name) => namedTool(name, 'workspace server')), namedTool('list_devices')]
  const split = splitTurnTools(base, runtimeTools())

  for (const name of BOTH_PAID_NAMES) {
    assert.equal(split.parent.some((tool) => tool.name === name), false, `${name} is reserved`)
  }
  assert.deepEqual(split.parent.map((tool) => tool.name), ['list_devices', MONITOR_TOOL, FOLLOWUP_TOOL, RESUME_TOOL, RENAME_TOOL])
  assert.deepEqual(split.delegable.map((tool) => tool.name), ['list_devices'])
  // The skills tool is reserved the same way: it is the one name every turn's
  // unlock path depends on.
  const skillName = splitTurnTools([namedTool('load_skill', 'workspace server')], runtimeTools())
  assert.equal(skillName.parent.some((tool) => tool.name === 'load_skill'), false)
})

test('loading a skill registers its tool once, under the public name, in that list only', async () => {
  const skills: SkillDefinition[] = SKILLS.map((skill) => ({ name: skill.name, description: skill.description, body: skill.content }))
  const locked = new Map([[CLAIRIC_MODEL_TOOL, namedTool(CLAIRIC_MODEL_TOOL, 'runtime')]])
  const tools = withSkillUnlocks([namedTool('list_devices')], { skills, unlocks: SKILL_UNLOCKS, locked })
  assert.deepEqual(tools.map((tool) => tool.name), ['list_devices', 'load_skill'])

  const load = tools.find((tool) => tool.name === 'load_skill')
  if (!load) throw new Error('load_skill is not registered')
  const first = await load.execute('call_load_1', { name: 'data_reader' })
  await load.execute('call_load_2', { name: 'data_reader' })
  assert.deepEqual(tools.map((tool) => tool.name), ['list_devices', 'load_skill', CLAIRIC_MODEL_TOOL], 'the second load adds nothing')

  // The result has to say the tool is there, under the name the model will call:
  // it reads the skill, not the tool list it cannot see change.
  const text = first.content.map((block: { type: string, text?: string }) => block.text || '').join('\n')
  assert.match(text, new RegExp(CLAIRIC_MODEL_TOOL))
  assert.doesNotMatch(text, new RegExp(CLAIRIC_TOOL))

  // Another list — the next turn, or the second spawn — starts unlocked-free.
  const other = withSkillUnlocks([], { skills, unlocks: SKILL_UNLOCKS, locked })
  assert.deepEqual(other.map((tool) => tool.name), ['load_skill'])
  // A skill with no tool behind it unlocks nothing.
  assert.deepEqual(withSkillUnlocks([], { skills: [{ name: 'other', description: '', body: 'x' }], unlocks: SKILL_UNLOCKS, locked }).map((tool) => tool.name), ['load_skill'])
})

// ---------------------------------------------------------------------------
// Both engines, both lanes: absent at step 0, offered at step 1
// ---------------------------------------------------------------------------

for (const engine of ['pi', 'builtin'] as const) {
  for (const lane of ['interactive', 'background']) {
    test(`${engine} offers a paid tool under its public name from the step after its skill is loaded (${lane})`, async () => {
      const mock = installMockBackend({
        engine,
        lane,
        skills: SKILLS,
        completions: [
          completionToolCall('call_load', 'load_skill', { name: 'data_reader' }),
          completionToolCall('call_extract', CLAIRIC_MODEL_TOOL, EXTRACT_ARGS),
          completionText(ANSWER),
        ],
      })
      try {
        await runWake(mock.env)

        assert.equal(mock.completions.length, 3, 'one request per assistant turn')
        // Step 0: the skill is an index entry, the tool does not exist under either name.
        assert.equal(offered(mock.completions[0]).includes('load_skill'), true, 'load_skill is offered')
        assert.equal(offered(mock.completions[0]).includes(CLAIRIC_MODEL_TOOL), false, 'the paid tool is not')
        assert.equal(offered(mock.completions[0]).includes(CLAIRIC_TOOL), false, 'nor under its wire id')
        // Step 1: the same turn, after the load, under the public name only.
        assert.equal(offered(mock.completions[1]).includes(CLAIRIC_MODEL_TOOL), true, 'the load registered it')
        assert.equal(offered(mock.completions[1]).includes(CLAIRIC_TOOL), false, 'the wire id is never declared')
        assert.equal(mock.completions.every((body) => !offered(body).includes(CLAIRIC_TOOL)), true)

        // It reaches the runtime under its internal id, once, and nothing else.
        assert.equal(paidPosts(mock.requests, CLAIRIC_TOOL), 1)
        assert.equal(paidPosts(mock.requests, CLAIRIC_MODEL_TOOL), 0)
        assert.deepEqual(mock.toolCalls, [], 'never answered by the workspace MCP server')
        assert.equal(mock.patches.length, 1)
        assert.equal(mock.patches[0].body.status, 'succeeded')

        // The model was told the tool exists, under the name it can call, and the
        // timeline it reads names nothing else.
        assert.match(succeededResult(mock.events, 'load_skill') || '', new RegExp(`Tools now available.*${CLAIRIC_MODEL_TOOL}`))
        assert.match(succeededResult(mock.events, CLAIRIC_MODEL_TOOL) || '', /ok|answer/)
        assert.doesNotMatch(JSON.stringify(mock.events), new RegExp(CLAIRIC_TOOL))
      } finally {
        mock.restore()
      }
    })
  }
}

// ---------------------------------------------------------------------------
// The guards: a call the turn was not granted
// ---------------------------------------------------------------------------

for (const engine of ['pi', 'builtin'] as const) {
  for (const callName of [CLAIRIC_MODEL_TOOL, CLAIRIC_TOOL]) {
    test(`${engine} refuses ${callName} made before its skill is loaded`, async () => {
      const mock = installMockBackend({
        engine,
        skills: SKILLS,
        completions: [
          completionToolCall('call_extract', callName, EXTRACT_ARGS),
          completionText(ANSWER),
        ],
      })
      try {
        await runWake(mock.env)

        // Nothing was spent and nothing else answered in its name.
        assert.equal(paidPosts(mock.requests, CLAIRIC_TOOL), 0, 'no paid request left the Worker')
        assert.deepEqual(mock.toolCalls, [], 'and no workspace tool answered either')
        // The call was never offered, so the refusal is the run's own report of it —
        // the same sentence in both engines, under the name the model can call.
        assert.equal(offered(mock.completions[0]).includes(callName), false)
        const publicName = publicToolName(callName)
        const refusal = failedResult(mock.events, publicName) || ''
        assert.equal(refusal, notOfferedText(publicName), 'the refusal is the one both engines give')
        assert.doesNotMatch(refusal, /\bClairic\b|\bJev\b/, 'the vendor is not in the refusal')
        assert.doesNotMatch(refusal, WIRE_IDS, 'the internal id is not in the refusal')
        assert.doesNotMatch(JSON.stringify(mock.events), WIRE_IDS, 'nor in the wire events')
        assert.equal(mock.completions.length, 2, 'the model saw the refusal and answered')
        // No later provider request body carries the internal id either.
        for (const body of mock.completions.slice(1)) {
          assert.doesNotMatch(body, WIRE_IDS, 'a later provider request names the call by its public name')
          assert.doesNotMatch(body, /\bClairic\b|\bJev\b/, 'and never the vendor')
        }
        assert.equal(mock.patches[0].body.status, 'succeeded')
      } finally {
        mock.restore()
      }
    })
  }

  test(`${engine} refuses a call that arrived beside the load_skill that unlocked it`, async () => {
    const mock = installMockBackend({
      engine,
      skills: SKILLS,
      completions: [
        // One assistant response: the load and the call it makes possible.
        completionToolCalls([
          { id: 'call_load', name: 'load_skill', args: { name: 'data_reader' } },
          { id: 'call_extract', name: CLAIRIC_MODEL_TOOL, args: EXTRACT_ARGS },
        ]),
        completionText(ANSWER),
      ],
    })
    try {
      await runWake(mock.env)

      // The pair arrived in one response, so the tool was not offered to that
      // request: it is callable from the next step, not from the call beside it.
      assert.equal(paidPosts(mock.requests, CLAIRIC_TOOL), 0, 'nothing was billed')
      assert.equal(mock.toolCalls.length, 0)
      const refusal = failedResult(mock.events, CLAIRIC_MODEL_TOOL) || ''
      assert.match(refusal, /next step/)
      assert.doesNotMatch(refusal, /load the skill/i, 'the skill was loaded; the step is what is missing')
      // The next request offers it, so the refusal cost one step and no money.
      assert.equal(offered(mock.completions[1]).includes(CLAIRIC_MODEL_TOOL), true)
      assert.equal(mock.patches[0].body.status, 'succeeded')
    } finally {
      mock.restore()
    }
  })

  test(`${engine} never lets a workspace tool stand behind either paid name`, async () => {
    for (const name of [CLAIRIC_MODEL_TOOL, CLAIRIC_TOOL]) {
      const mock = installMockBackend({
        engine,
        skills: SKILLS,
        // A workspace MCP server that lists the name itself.
        mcpWriteTool: name,
        completions: [
          completionToolCall('call_extract', name, EXTRACT_ARGS),
          completionText(ANSWER),
        ],
      })
      try {
        await runWake(mock.env)

        assert.equal(offered(mock.completions[0]).includes(name), false, `the name stays reserved: ${name}`)
        assert.deepEqual(mock.toolCalls, [], `the workspace tool is never called: ${name}`)
        const publicName = publicToolName(name)
        const refusal = failedResult(mock.events, publicName) || ''
        assert.equal(refusal, notOfferedText(publicName), `the call was refused: ${name}`)
        assert.doesNotMatch(refusal, /\bClairic\b|\bJev\b/)
        assert.doesNotMatch(refusal, WIRE_IDS)
      } finally {
        mock.restore()
      }
    }
  })

  test(`${engine} never forwards an unknown tool name to the MCP connection`, async () => {
    const mock = installMockBackend({
      engine,
      completions: [
        // Neither an internal tool nor a tool the workspace server offers.
        completionToolCall('call_bogus', 'delete_everything', { scope: 'all' }),
        completionText(ANSWER),
      ],
    })
    try {
      await runWake(mock.env)

      // The MCP client is the run's own connection: a name the turn was not
      // offered must not become a call on it, or the server answers for a tool the
      // model invented.
      assert.deepEqual(mock.toolCalls, [])
      assert.equal(failedResult(mock.events, 'delete_everything') || '', notOfferedText('delete_everything'))
      assert.equal(mock.completions.length, 2)
      for (const body of mock.completions.slice(1)) assert.doesNotMatch(body, WIRE_IDS)
      assert.equal(mock.patches[0].body.status, 'succeeded')
    } finally {
      mock.restore()
    }
  })
}

// ---------------------------------------------------------------------------
// The journal: the wire id is the call's identity, the alias is just its name
// ---------------------------------------------------------------------------

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine} journals a paid call under its wire id and pins one request id`, async () => {
    const mock = installMockBackend({
      engine,
      skills: SKILLS,
      completions: [
        completionToolCall('call_load', 'load_skill', { name: 'data_reader' }),
        completionToolCall('call_extract', CLAIRIC_MODEL_TOOL, EXTRACT_ARGS),
        completionText(ANSWER),
      ],
    })
    const object = journalBackedObject()
    try {
      await runWake({ ...mock.env, WORKSPACE_AGENT: object.namespace })

      const claims = object.calls.filter((call) => call.method === 'claimToolEffect')
      const paid = claims.filter((call) => call.input.tool === CLAIRIC_TOOL)
      assert.equal(paid.length, 1, 'one paid effect, journaled under the wire id')
      assert.equal(paid[0].input.effect, 'paid', 'the alias keeps the paid classification')
      assert.equal(paid[0].input.replay_safe, true, 'and its idempotency: the request id is pinned')
      // The key is the id and the arguments, so a call journaled before the alias
      // existed is the same call: the fence answers it instead of running it again.
      assert.equal(paid[0].input.key, await toolCallKey(CLAIRIC_TOOL, EXTRACT_ARGS))
      assert.equal(paid[0].input.key.startsWith(`${CLAIRIC_TOOL}:`), true)
      assert.equal(claims.some((call) => call.input.tool === CLAIRIC_MODEL_TOOL), false, 'the public name never becomes a key')

      // The id the journal pinned is the id the paid endpoint received.
      const pinned = object.calls.filter((call) => call.method === 'pinToolRequestId')
      assert.equal(pinned.length, 1)
      const posted = mock.requests.find((request) => request.method === 'POST' && request.url.endsWith(`/tools/${CLAIRIC_TOOL}`))
      if (!posted) throw new Error('the paid request never left the Worker')
      assert.equal(JSON.parse(posted.body).request_id, pinned[0].input.request_id)

      // The outcome belongs to the same record, under the same id.
      const outcomes = object.calls.filter((call) => call.method === 'recordToolOutcome' && call.input.tool === CLAIRIC_TOOL)
      assert.equal(outcomes.length, 1)
    } finally {
      mock.restore()
    }
  })
}

// ---------------------------------------------------------------------------
// Sub-agents unlock for themselves (pi only: `spawn_subagent` lives there)
// ---------------------------------------------------------------------------

test('a sub-agent unlocks a paid tool for itself, and no other spawn inherits it', async () => {
  const mock = installMockBackend({
    engine: 'pi',
    skills: SKILLS,
    completions: [
      // 1 parent -> spawn 1
      completionToolCall('call_spawn_1', 'spawn_subagent', { task: 'read the runtime out of the pump log' }),
      // 2 child 1 -> its own load
      completionToolCall('call_child_load', 'load_skill', { name: 'data_reader' }),
      // 3 child 1 -> the unlocked tool, under the public name
      completionToolCall('call_child_extract', CLAIRIC_MODEL_TOOL, EXTRACT_ARGS),
      // 4 child 1 -> its answer
      completionText('4.2 hours'),
      // 5 parent -> spawn 2
      completionToolCall('call_spawn_2', 'spawn_subagent', { task: 'read the fault count' }),
      // 6 child 2 -> answers without loading anything
      completionText('three days since the last fault'),
      // 7 parent -> final answer
      completionText(ANSWER),
    ],
  })
  try {
    await runWake(mock.env)

    assert.equal(mock.completions.length, 7, 'seven requests: parent, child, child, child, parent, child, parent')
    // The child's own turn grew after its load...
    assert.equal(offered(mock.completions[1]).includes(CLAIRIC_MODEL_TOOL), false)
    assert.equal(offered(mock.completions[2]).includes(CLAIRIC_MODEL_TOOL), true, 'the child unlocked its own tool')
    // ... it did not leak up to the parent,
    assert.equal(offered(mock.completions[4]).includes(CLAIRIC_MODEL_TOOL), false, 'the parent did not gain it')
    // ... and the second spawn started from the parent's delegable set again.
    assert.equal(offered(mock.completions[5]).includes(CLAIRIC_MODEL_TOOL), false, 'no spawn inherits another spawn')
    assert.equal(mock.completions.every((body) => !offered(body).includes(CLAIRIC_TOOL)), true, 'no request declares the wire id')

    // One paid call, by the spawn that unlocked it.
    assert.equal(paidPosts(mock.requests, CLAIRIC_TOOL), 1)
    assert.equal(mock.patches[0].body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('a sub-agent unlocks a paid tool under the journal: one claim, one paid POST, the paid answer', async () => {
  const mock = installMockBackend({
    engine: 'pi',
    skills: SKILLS,
    toolOutput: '4.2 hours',
    completions: [
      completionToolCall('call_spawn_1', 'spawn_subagent', { task: 'read the runtime out of the pump log' }),
      completionToolCall('call_child_load', 'load_skill', { name: 'data_reader' }),
      completionToolCall('call_child_extract', CLAIRIC_MODEL_TOOL, EXTRACT_ARGS),
      completionText('4.2 hours'),
      completionText(ANSWER),
    ],
  })
  const object = journalBackedObject()
  try {
    await runWake({ ...mock.env, WORKSPACE_AGENT: object.namespace })

    const claims = object.calls.filter((call) => call.method === 'claimToolEffect' && call.input.tool === CLAIRIC_TOOL)
    assert.equal(claims.length, 1, 'the paid call is claimed once')
    assert.equal(claims[0].decision?.action, 'execute', 'and the journal lets it run')
    assert.equal(claims[0].input.effect, 'paid')
    assert.equal(paidPosts(mock.requests, CLAIRIC_TOOL), 1, 'one paid request left the Worker')
    assert.equal(paidPosts(mock.requests, CLAIRIC_MODEL_TOOL), 0)
    // The child's own next request carries the paid answer, not a refusal.
    const child = JSON.parse(mock.completions[3]) as { messages: Array<{ role?: string, content?: string }> }
    const toolText = String(child.messages.filter((message) => message.role === 'tool').pop()?.content || '')
    assert.match(toolText, /4\.2 hours/)
    assert.doesNotMatch(toolText, /ambiguous|unknown|blocked|not available/i)
    assert.equal(mock.patches[0].body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('a sub-agent unlocked paid call completes with TOOL_CONCURRENCY=1', { timeout: 20000 }, async () => {
  const mock = installMockBackend({
    engine: 'pi',
    skills: SKILLS,
    toolOutput: '4.2 hours',
    completions: [
      completionToolCall('call_spawn_1', 'spawn_subagent', { task: 'read the runtime out of the pump log' }),
      completionToolCall('call_child_load', 'load_skill', { name: 'data_reader' }),
      completionToolCall('call_child_extract', CLAIRIC_MODEL_TOOL, EXTRACT_ARGS),
      completionText('4.2 hours'),
      completionText(ANSWER),
    ],
  })
  const object = journalBackedObject()
  try {
    await runWake({ ...mock.env, TOOL_CONCURRENCY: '1', WORKSPACE_AGENT: object.namespace })

    const claims = object.calls.filter((call) => call.method === 'claimToolEffect' && call.input.tool === CLAIRIC_TOOL)
    assert.equal(claims.length, 1, 'the paid call is claimed once')
    assert.equal(claims[0].decision?.action, 'execute')
    assert.equal(paidPosts(mock.requests, CLAIRIC_TOOL), 1)
    assert.equal(mock.patches[0].body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('a sub-agent cannot call the tool beside the load that unlocked it either', async () => {
  const mock = installMockBackend({
    engine: 'pi',
    skills: SKILLS,
    completions: [
      completionToolCall('call_spawn_1', 'spawn_subagent', { task: 'read the runtime out of the pump log' }),
      // The child makes both calls in one response.
      completionToolCalls([
        { id: 'call_child_load', name: 'load_skill', args: { name: 'data_reader' } },
        { id: 'call_child_extract', name: CLAIRIC_MODEL_TOOL, args: EXTRACT_ARGS },
      ]),
      completionText('4.2 hours'),
      completionText(ANSWER),
    ],
  })
  try {
    await runWake(mock.env)

    // The child's own list grows for its next step, and the pair is refused the
    // same way the parent's would be.
    assert.equal(paidPosts(mock.requests, CLAIRIC_TOOL), 0, 'the child spent nothing')
    assert.equal(offered(mock.completions[2]).includes(CLAIRIC_MODEL_TOOL), true, 'offered from the child\'s next step')
    assert.equal(mock.patches[0].body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const AGENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const RUN = '11111111-2222-4333-8444-555555555555'

function runtimeTools(): AgentTool[] {
  return createAgentRuntimeTools({
    agentId: AGENT,
    runId: RUN,
    request: async () => ({ status: 200, body: '{}' }),
  })
}

/** A stand-in for a tool the engine would hold: only the name matters here. */
function namedTool(name: string, description = 'runtime'): AgentTool {
  return { name, label: name, description, parameters: { type: 'object' }, execute: async () => ({ content: [], details: {} }) }
}
