/**
 * `report_findings`: structured findings after a check, inspection or analysis.
 *
 * A local read-class tool whose call travels on the existing `tool.call` event
 * with its arguments. Offered to ordinary bots on interactive and scheduled
 * turns, never to a sub-agent, through code mode or on an orchestrator turn.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createReportFindingsTool,
  FINDING_STATES,
  FINDINGS_LIMITS,
  findingKey,
  parseFindings,
  REPORT_FINDINGS_PARAMETERS,
  REPORT_FINDINGS_TOOL,
} from '../src/pi/findings.ts'
import { PERMANENT_TOOL_NAMES, SEQUENTIAL_TOOLS, splitTurnTools, withoutInternalNames } from '../src/pi/agent-tools.ts'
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

function finding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { subject: 'Kitchen sensor', state: 'open', detail: 'Offline for 7 days.', ...overrides }
}

function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { headline: 'Morning check', findings: [finding()], ...overrides }
}

/** 10 findings at every field's maximum, the largest valid call (~12 KB). */
function maxReport(): Record<string, unknown> {
  const findings = Array.from({ length: FINDINGS_LIMITS.findings }, (_, index) => ({
    subject: `Device ${index} `.padEnd(FINDINGS_LIMITS.subject, 'x').slice(0, FINDINGS_LIMITS.subject),
    context: 'Workspace '.padEnd(FINDINGS_LIMITS.context, 'c').slice(0, FINDINGS_LIMITS.context),
    state: 'open',
    label: 'L'.repeat(FINDINGS_LIMITS.label),
    detail: 'D'.repeat(FINDINGS_LIMITS.detail - 2) + String(index).padStart(2, '0'),
    question: 'Q'.repeat(FINDINGS_LIMITS.question),
    replies: Array.from({ length: FINDINGS_LIMITS.replies }, (_, reply) => `R${index}-${reply}`.padEnd(FINDINGS_LIMITS.reply, 'r').slice(0, FINDINGS_LIMITS.reply)),
  }))
  return {
    headline: 'H'.repeat(FINDINGS_LIMITS.headline),
    scope: 'S'.repeat(FINDINGS_LIMITS.scope),
    findings,
  }
}

test('schema: limits, closed objects and required fields from the one contract', () => {
  const tool = createReportFindingsTool()
  assert.equal(tool.name, 'report_findings')
  const schema = REPORT_FINDINGS_PARAMETERS as {
    properties: {
      headline: { maxLength: number, minLength: number }
      scope: { maxLength: number }
      findings: { minItems: number, maxItems: number, items: { properties: Record<string, any>, required: string[], additionalProperties: boolean } }
    }
    required: string[]
    additionalProperties: boolean
  }
  assert.deepEqual(schema.required.sort(), ['findings', 'headline'])
  assert.equal(schema.additionalProperties, false)
  assert.equal(schema.properties.headline.maxLength, 160)
  assert.equal(schema.properties.scope.maxLength, 240)
  assert.equal(schema.properties.findings.minItems, 0)
  assert.equal(schema.properties.findings.maxItems, 10)
  const item = schema.properties.findings.items
  assert.equal(item.additionalProperties, false)
  assert.deepEqual(item.required.sort(), ['detail', 'state', 'subject'])
  assert.deepEqual(item.properties.state.enum, [...FINDING_STATES])
  assert.equal(item.properties.replies.maxItems, 3)
  assert.equal(item.properties.replies.items.maxLength, 60)
  // Description carries the contract and no vendor word.
  assert.match(String(tool.description), /replaces the previous one/)
  assert.match(String(tool.description), /never invent a finding/)
  assert.doesNotMatch(String(tool.description), /Clairic|Jev|Firmngin/i)
})

test('validation: every rule refuses with a message naming field and limit, never truncates', async () => {
  const tool = createReportFindingsTool()
  // Valid: zero findings (all clear), all fields, normalized duplicate check.
  const empty = await tool.execute('ok_empty', { headline: 'All clear', findings: [] })
  assert.match(JSON.stringify(empty.content), /Findings recorded: 0 \(0 open\)/)
  const full = await tool.execute('ok_full', report())
  assert.match(JSON.stringify(full.content), /Findings recorded: 1 \(1 open\)/)

  await assert.rejects(() => tool.execute('bad_top', []), /report_findings/)
  await assert.rejects(() => tool.execute('bad_extra', report({ extra: true })), /does not accept "extra"/)
  await assert.rejects(() => tool.execute('bad_missing_headline', { findings: [] }), /"headline"/)
  await assert.rejects(() => tool.execute('bad_blank_headline', { headline: '   ', findings: [] }), /"headline".*not be empty/)
  await assert.rejects(() => tool.execute('bad_long_headline', { headline: 'x'.repeat(161), findings: [] }), /"headline".*160/)
  await assert.rejects(() => tool.execute('bad_long_scope', report({ scope: 'x'.repeat(241) })), /"scope".*240/)
  await assert.rejects(() => tool.execute('bad_findings_type', { headline: 'H', findings: {} }), /"findings".*array/)
  await assert.rejects(() => tool.execute('bad_too_many', { headline: 'H', findings: Array.from({ length: 11 }, (_, i) => finding({ subject: `S${i}` })) }), /"findings".*10/)
  await assert.rejects(() => tool.execute('bad_item', { headline: 'H', findings: ['nope'] }), /findings\[0\].*object/)
  await assert.rejects(() => tool.execute('bad_item_extra', { headline: 'H', findings: [finding({ extra: 1 })] }), /does not accept "extra"/)
  await assert.rejects(() => tool.execute('bad_subject', { headline: 'H', findings: [finding({ subject: '' })] }), /"subject".*not be empty/)
  await assert.rejects(() => tool.execute('bad_subject_long', { headline: 'H', findings: [finding({ subject: 'x'.repeat(81) })] }), /"subject".*80/)
  await assert.rejects(() => tool.execute('bad_context_long', { headline: 'H', findings: [finding({ context: 'x'.repeat(81) })] }), /"context".*80/)
  await assert.rejects(() => tool.execute('bad_state', { headline: 'H', findings: [finding({ state: 'unknown' })] }), /"state" must be one of: open, no_data, resolved, info/)
  await assert.rejects(() => tool.execute('bad_label_long', { headline: 'H', findings: [finding({ label: 'x'.repeat(41) })] }), /"label".*40/)
  await assert.rejects(() => tool.execute('bad_detail_empty', { headline: 'H', findings: [finding({ detail: ' ' })] }), /"detail".*not be empty/)
  await assert.rejects(() => tool.execute('bad_detail_long', { headline: 'H', findings: [finding({ detail: 'x'.repeat(601) })] }), /"detail".*600/)
  await assert.rejects(() => tool.execute('bad_question_long', { headline: 'H', findings: [finding({ question: 'x'.repeat(161) })] }), /"question".*160/)
  await assert.rejects(() => tool.execute('bad_replies_no_question', { headline: 'H', findings: [finding({ replies: ['Yes'] })] }), /"replies".*together with "question"/)
  await assert.rejects(() => tool.execute('bad_replies_empty', { headline: 'H', findings: [finding({ question: 'Q?', replies: [] })] }), /"replies".*1 to 3/)
  await assert.rejects(() => tool.execute('bad_replies_many', { headline: 'H', findings: [finding({ question: 'Q?', replies: ['a', 'b', 'c', 'd'] })] }), /"replies".*1 to 3/)
  await assert.rejects(() => tool.execute('bad_replies_dupe', { headline: 'H', findings: [finding({ question: 'Q?', replies: ['Yes', 'Yes'] })] }), /"replies" must be distinct/)
  await assert.rejects(() => tool.execute('bad_reply_long', { headline: 'H', findings: [finding({ question: 'Q?', replies: ['x'.repeat(61)] })] }), /"replies\[0\]".*60/)
  await assert.rejects(
    () => tool.execute('bad_dupe', { headline: 'H', findings: [finding({ subject: 'Pump', context: 'Room 1' }), finding({ subject: '  pump ', context: 'room  1' })] }),
    /duplicate finding/,
  )
  // A mixed-case pair with a different context is not a duplicate.
  const distinct = parseFindings({ headline: 'H', findings: [finding({ subject: 'Pump', context: 'Room 1' }), finding({ subject: 'pump', context: 'Room 2' })] })
  assert.equal(distinct.findings.length, 2)
  assert.notEqual(findingKey('Pump', 'Room 1'), findingKey('pump', 'Room 2'))
  // Every state is accepted.
  for (const state of FINDING_STATES) {
    const parsed = parseFindings(report({ findings: [finding({ state })] }))
    assert.equal(parsed.findings[0].state, state)
  }
})

test('permanent, reserved, not sequential, a read, and never delegated or scriptable', () => {
  assert.ok((PERMANENT_TOOL_NAMES as readonly string[]).includes(REPORT_FINDINGS_TOOL))
  assert.equal(SEQUENTIAL_TOOLS.has(REPORT_FINDINGS_TOOL), false)
  assert.deepEqual(withoutInternalNames([{ name: REPORT_FINDINGS_TOOL }, { name: 'list_devices' }]), [{ name: 'list_devices' }])
  const split = splitTurnTools([{ name: 'list_devices' }], [createReportFindingsTool()])
  assert.deepEqual(split.delegable.map((tool) => tool.name), ['list_devices'])
  assert.deepEqual(split.parent.map((tool) => tool.name), ['list_devices', REPORT_FINDINGS_TOOL])
  assert.ok(CODEMODE_EXCLUDED.has(REPORT_FINDINGS_TOOL))
})

test('an interactive turn is offered report_findings and a maximum-size call arrives whole on tool.call', async () => {
  const payload = maxReport()
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_report', REPORT_FINDINGS_TOOL, payload),
      completionText('Two devices need attention.'),
    ],
  })
  try {
    await runWake(mock.env)
    const first = JSON.parse(mock.completions[0] || '{}') as { tools?: Array<{ function?: { name?: string } }> }
    assert.ok((first.tools || []).some((entry) => entry.function?.name === REPORT_FINDINGS_TOOL), 'offered on the interactive lane')
    const call = events(mock, 'tool.call').find((entry) => entry.name === REPORT_FINDINGS_TOOL)
    assert.ok(call, 'reported on the existing tool.call event')
    assert.deepEqual(call!.arguments, payload, 'the full ~12 KB arguments arrive unclipped')
    assert.ok(JSON.stringify(call!.arguments).length > 12_000, 'the payload really is maximum size')
    const result = events(mock, 'tool.result').find((entry) => entry.name === REPORT_FINDINGS_TOOL)
    assert.match(String(result?.summary || ''), /Findings recorded: 10 \(10 open\)/)
    assert.equal(mock.patches[0].body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('an invalid report is a tool error naming the field and limit, never silently truncated', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_report', REPORT_FINDINGS_TOOL, { headline: 'H', findings: [finding({ subject: 'x'.repeat(81) })] }),
      completionText('Sorry, I could not report that.'),
    ],
  })
  try {
    await runWake(mock.env)
    const result = events(mock, 'tool.result').find((entry) => entry.name === REPORT_FINDINGS_TOOL)
    assert.match(String(result?.error || ''), /subject.*80/)
  } finally {
    mock.restore()
  }
})

test('a scheduled turn is offered report_findings and the call is classified as a read', async () => {
  const mock = installMockBackend({
    lane: 'background',
    runSource: 'cloudflare_cron',
    completions: [
      completionToolCall('call_report', REPORT_FINDINGS_TOOL, report()),
      completionText('Checked.'),
    ],
  })
  const object = journalBackedObject()
  try {
    await runWake({ ...mock.env, WORKSPACE_AGENT: object.namespace })
    assert.ok(offered(mock.completions[0]).includes(REPORT_FINDINGS_TOOL), 'offered on the scheduled lane')
    const claim = object.calls.find((entry) => entry.method === 'claimToolEffect' && entry.input.tool === REPORT_FINDINGS_TOOL)
    assert.ok(claim, 'the call was journaled')
    assert.equal(claim!.input.effect, 'read')
    assert.equal(claim!.decision.action, 'execute')
    assert.equal(mock.patches[0].body.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('a scheduled run ending finish_without_report after report_findings still finishes silently', async () => {
  const mock = installMockBackend({
    lane: 'background',
    runSource: 'cloudflare_cron',
    completions: [
      completionToolCalls([
        { id: 'call_report', name: REPORT_FINDINGS_TOOL, args: report() },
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
    assert.ok(events(mock, 'tool.call').some((entry) => entry.name === REPORT_FINDINGS_TOOL))
    assert.ok(events(mock, 'tool.result').some((entry) => entry.name === 'finish_without_report'))
  } finally {
    mock.restore()
  }
})

test('a sub-agent spawned by the parent is not offered report_findings', async () => {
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
    assert.ok(offered(mock.completions[0]).includes(REPORT_FINDINGS_TOOL), 'the parent is offered it')
    assert.equal(offered(mock.completions[1]).includes(REPORT_FINDINGS_TOOL), false, 'the child is not')
    assert.equal(offered(mock.completions[2]).includes(REPORT_FINDINGS_TOOL), true, 'the parent still is')
  } finally {
    mock.restore()
  }
})

test('a code mode script is never handed report_findings', async () => {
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
    assert.ok(offered(mock.completions[0]).includes(REPORT_FINDINGS_TOOL), 'offered directly to the model')
    assert.equal(scriptable.includes(REPORT_FINDINGS_TOOL), false, 'never callable through a script')
  } finally {
    mock.restore()
  }
})

test('an orchestrator turn is not offered report_findings', async () => {
  const mock = installMockBackend({
    orchestration: { orchestrator: true, specialists: [] },
    completions: [completionText('Managed.')],
  })
  try {
    await runWake(mock.env)
    assert.equal(offered(mock.completions[0]).includes(REPORT_FINDINGS_TOOL), false)
  } finally {
    mock.restore()
  }
})
