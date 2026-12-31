/**
 * `set_expression`: the agent's mascot mood, a cosmetic local tool.
 *
 * The contract is shared with the chat UI, which reads every `tool.call` event
 * with its arguments, so the wire carries no new event: the call's arguments are
 * the expression. Offered on both lanes and for the orchestrator, never to a
 * sub-agent or through code mode, and classified as a read (no external effect).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSetExpressionTool,
  EXPRESSIONS,
  SET_EXPRESSION_PARAMETERS,
  SET_EXPRESSION_TOOL,
} from '../src/pi/expression.ts'
import { PERMANENT_TOOL_NAMES, splitTurnTools, withoutInternalNames } from '../src/pi/agent-tools.ts'
import { CODEMODE_EXCLUDED } from '../src/pi/codemode.ts'
import {
  completionText,
  completionToolCall,
  completionToolCalls,
  installMockBackend,
  journalBackedObject,
  runWake,
} from './support/worker-harness.ts'

function offered(body: string): string[] {
  const parsed = JSON.parse(body || '{}') as { tools?: Array<{ function?: { name?: string } }> }
  return (parsed.tools || []).map((entry) => String(entry.function?.name || ''))
}

function events(mock: { events: Array<{ type: string, content: string }> }, type: string): Array<Record<string, any>> {
  return mock.events.filter((event) => event.type === type).map((event) => JSON.parse(event.content))
}

test('schema and validation derive from the one expression list', async () => {
  const tool = createSetExpressionTool()
  assert.equal(tool.name, 'set_expression')
  const schema = SET_EXPRESSION_PARAMETERS as {
    properties: { expression: { type: string, enum: string[] } }
    required: string[]
    additionalProperties: boolean
  }
  assert.deepEqual(schema.properties.expression.enum, [...EXPRESSIONS])
  assert.deepEqual([...EXPRESSIONS].sort(), ['confused', 'dizzy', 'happy', 'neutral', 'sleepy', 'sorry', 'surprised', 'thinking', 'waiting'])
  assert.deepEqual(schema.required, ['expression'])
  assert.equal(schema.additionalProperties, false)

  for (const expression of EXPRESSIONS) {
    const result = await tool.execute('call_ok', { expression })
    const text = (result.content as Array<{ type: string, text?: string }>).map((block) => block.text || '').join('')
    assert.match(text, new RegExp(expression))
  }
  // Unknown value: a tool error listing the valid values.
  await assert.rejects(
    () => tool.execute('call_bad', { expression: 'angry' }),
    (error: Error) => {
      assert.match(error.message, /set_expression/)
      for (const expression of EXPRESSIONS) assert.match(error.message, new RegExp(expression))
      return true
    },
  )
  await assert.rejects(() => tool.execute('call_missing', {}), /set_expression/)
  await assert.rejects(() => tool.execute('call_extra', { expression: 'happy', extra: true }), /expression/)
  await assert.rejects(() => tool.execute('call_not_string', { expression: 7 }), /set_expression/)
  // The description is short and carries no vendor word.
  assert.doesNotMatch(String(tool.description), /Clairic|Jev|Firmngin/i)
})

test('permanent, reserved against a workspace server, a read, and never delegated or scriptable', () => {
  assert.ok((PERMANENT_TOOL_NAMES as readonly string[]).includes(SET_EXPRESSION_TOOL))
  // A workspace MCP server cannot take the name.
  assert.deepEqual(withoutInternalNames([{ name: SET_EXPRESSION_TOOL }, { name: 'list_devices' }]), [{ name: 'list_devices' }])
  // Never delegated to a sub-agent.
  const split = splitTurnTools([{ name: 'list_devices' }], [createSetExpressionTool()])
  assert.deepEqual(split.delegable.map((tool) => tool.name), ['list_devices'])
  assert.deepEqual(split.parent.map((tool) => tool.name), ['list_devices', SET_EXPRESSION_TOOL])
  // Never callable through code mode.
  assert.ok(CODEMODE_EXCLUDED.has(SET_EXPRESSION_TOOL))
})

test('an interactive turn is offered set_expression and its call emits tool.call with the expression', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_exp', SET_EXPRESSION_TOOL, { expression: 'happy' }),
      completionText('All done.'),
    ],
  })
  try {
    await runWake(mock.env)
    const first = JSON.parse(mock.completions[0] || '{}') as { tools?: Array<{ function?: { name?: string } }> }
    const declaration = (first.tools || []).find((entry) => entry.function?.name === SET_EXPRESSION_TOOL)
    assert.ok(declaration, 'set_expression is offered on the interactive lane')
    assert.match(JSON.stringify(declaration), /"enum":\["neutral","happy"/)
    const call = events(mock, 'tool.call').find((entry) => entry.name === SET_EXPRESSION_TOOL)
    assert.ok(call, 'the call was reported on the existing tool.call event')
    assert.deepEqual(call!.arguments, { expression: 'happy' })
    const result = events(mock, 'tool.result').find((entry) => entry.name === SET_EXPRESSION_TOOL)
    assert.match(String(result?.summary || ''), /happy/)
    assert.equal(mock.patches[0].body.status, 'succeeded')
    assert.equal(mock.patches[0].body.content, 'All done.')
  } finally {
    mock.restore()
  }
})

test('a scheduled turn is offered set_expression and the call is classified as a read', async () => {
  const mock = installMockBackend({
    lane: 'background',
    runSource: 'cloudflare_cron',
    completions: [
      completionToolCall('call_exp', SET_EXPRESSION_TOOL, { expression: 'thinking' }),
      completionText('Checked.'),
    ],
  })
  const object = journalBackedObject()
  try {
    await runWake({ ...mock.env, WORKSPACE_AGENT: object.namespace })
    assert.ok(offered(mock.completions[0]).includes(SET_EXPRESSION_TOOL), 'offered on the scheduled lane')
    const claim = object.calls.find((entry) => entry.method === 'claimToolEffect' && entry.input.tool === SET_EXPRESSION_TOOL)
    assert.ok(claim, 'the call was journaled')
    assert.equal(claim!.input.effect, 'read')
    assert.equal(claim!.decision.action, 'execute')
    assert.equal(mock.patches[0].body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('a silent scheduled finish that also set an expression still ends silent', async () => {
  const mock = installMockBackend({
    lane: 'background',
    runSource: 'cloudflare_cron',
    completions: [
      completionToolCalls([
        { id: 'call_exp', name: SET_EXPRESSION_TOOL, args: { expression: 'happy' } },
        { id: 'call_done', name: 'finish_without_report', args: {} },
      ]),
    ],
  })
  try {
    await runWake(mock.env)
    assert.equal(mock.completions.length, 1, 'no closing model request after the silent finish')
    assert.equal(mock.patches.length, 1)
    assert.deepEqual(mock.patches[0].body, { status: 'succeeded', silent: true, tool_loop_hit: false })
    assert.equal(mock.events.filter((event) => event.type === 'delta').length, 0)
    assert.ok(events(mock, 'tool.call').some((entry) => entry.name === SET_EXPRESSION_TOOL && entry.arguments.expression === 'happy'))
    assert.ok(events(mock, 'tool.result').some((entry) => entry.name === 'finish_without_report'))
  } finally {
    mock.restore()
  }
})

test('a sub-agent spawned by the parent is not offered set_expression', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_spawn', 'spawn_subagent', { task: 'check the devices' }),
      completionText('Child answer.'),
      completionText('Parent answer.'),
    ],
  })
  try {
    await runWake(mock.env)
    assert.equal(mock.completions.length, 3, 'parent, child, parent')
    assert.ok(offered(mock.completions[0]).includes(SET_EXPRESSION_TOOL), 'the parent is offered it')
    assert.equal(offered(mock.completions[1]).includes(SET_EXPRESSION_TOOL), false, 'the child has no mascot')
    assert.equal(offered(mock.completions[2]).includes(SET_EXPRESSION_TOOL), true, 'and the parent still is')
  } finally {
    mock.restore()
  }
})

test('a code mode script is never handed set_expression', async () => {
  let scriptable: string[] = []
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_code', 'codemode', { code: 'return 1' }),
      completionText('Done.'),
    ],
    env: {
      CODE_MODE_ENABLED: 'true',
      CODE_MODE_HOST: {
        async run(_code: string, tools: Array<{ name: string }>) {
          scriptable = tools.map((tool) => tool.name)
          return { ok: true, value: 1, output: [], calls: [] }
        },
      },
    },
  })
  try {
    await runWake(mock.env)
    assert.ok(offered(mock.completions[0]).includes(SET_EXPRESSION_TOOL), 'offered directly to the model')
    assert.equal(scriptable.includes(SET_EXPRESSION_TOOL), false, 'never callable through a script')
  } finally {
    mock.restore()
  }
})
