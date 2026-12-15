/**
 * Continuation of paid work that cost money the owner could not pay.
 *
 * `resume_deferred_step` is the fifth permanent builtin: the backend keeps a paid
 * step that credit or the agent budget refused, and this is how a later run picks
 * it up. The tests pin the three things a runtime must not get wrong:
 *
 *   - the list is advisory and carries no payload, so a run cannot resume a
 *     re-worded question;
 *   - a resume sends no body and allows exactly one attempt, because a resend after
 *     an unanswered resume could pay for the same answer twice;
 *   - the tool is parent-only, so delegated work cannot spend the owner's credit.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import {
  PERMANENT_TOOL_NAMES,
  RESUME_TOOL,
  createAgentRuntimeTools,
  splitTurnTools,
} from '../src/pi/agent-tools.ts'

const AGENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const RUN_ID = '11111111-2222-4333-8444-555555555555'
const DEFERRED_PATH = `/agents/${AGENT_ID}/runs/${RUN_ID}/deferred-tools`
const DEFERRAL_ID = '99999999-8888-7777-6666-555555555555'

interface Sent {
  path: string
  body: Record<string, unknown>
}

type Reply = { status?: number, body?: unknown } | Error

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

function toolsWith(...replies: Reply[]): { tools: AgentTool[], sent: Sent[] } {
  const { request, sent } = recorder(...replies)
  return { tools: createAgentRuntimeTools({ agentId: AGENT_ID, runId: RUN_ID, request }), sent }
}

function resumeTool(tools: AgentTool[]): AgentTool {
  const found = tools.find((item) => item.name === RESUME_TOOL)
  assert.ok(found, `${RESUME_TOOL} is not registered`)
  return found!
}

function resultText(result: { content: unknown[] }): string {
  return (result.content as { type: string, text?: string }[])
    .filter((block) => block.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('\n')
}

test('resume_deferred_step is a permanent builtin and is not delegable', () => {
  const { tools } = toolsWith()
  assert.ok(PERMANENT_TOOL_NAMES.includes(RESUME_TOOL), 'the tool must be permanent')

  const split = splitTurnTools([], tools)
  assert.ok(split.parent.some((item) => item.name === RESUME_TOOL), 'the parent runs it')
  assert.equal(split.delegable.some((item) => item.name === RESUME_TOOL), false,
    'a sub-agent must never spend the owner\'s credit on a deferred step')
})

test('list reads the run deferred-tools endpoint and returns its steps', async () => {
  const steps = [{
    id: DEFERRAL_ID,
    tool: 'jev_decide',
    reason: 'AI_CREDIT_INSUFFICIENT',
    attempts: 1,
    max_attempts: 3,
    task_kind: 'conversation',
    estimated_usd: '0.0032',
    expires_at: '2026-12-13T22:15:00Z',
    created_at: '2026-12-13T16:15:00Z',
  }]
  const { tools, sent } = toolsWith({ status: 200, body: { data: steps } })

  const text = resultText(await resumeTool(tools).execute('call_1', { action: 'list' }))

  assert.equal(sent.length, 1)
  assert.equal(sent[0].path, DEFERRED_PATH)
  assert.deepEqual(sent[0].body, {})
  // The step is stored under the internal id, and the model reads the public name:
  // a list it cannot act on is a list it invents a vendor id for.
  assert.match(text, /decision_assistant/)
  assert.doesNotMatch(text, /jev_decide/)
  // The list is a menu, not the payload: nothing to re-send, nothing to rewrite.
  assert.doesNotMatch(text, /state/, 'the deferred payload must not be handed back')
})

test('resume posts the id with an empty body and runs once', async () => {
  const answer = { model: 'typesafe/jev-1.13', answers: { verdict: { type: 'enum', value: 'normal' } }, request_id: 'jev-1' }
  const { tools, sent } = toolsWith({ status: 200, body: { data: answer } })

  const text = resultText(await resumeTool(tools).execute('call_1', { action: 'resume', deferral_id: DEFERRAL_ID }))

  assert.equal(sent.length, 1, 'a resume is a paid call: exactly one attempt')
  assert.equal(sent[0].path, `${DEFERRED_PATH}/${DEFERRAL_ID}/resume`)
  // No payload: the backend runs the question the step was deferred with.
  assert.deepEqual(sent[0].body, {})
  assert.match(text, /normal/)
})

test('resume refuses to guess an id', async () => {
  const { tools, sent } = toolsWith({ status: 200, body: { data: {} } })

  await assert.rejects(
    async () => resumeTool(tools).execute('call_1', { action: 'resume' }),
    /deferral_id/,
  )
  assert.equal(sent.length, 0, 'nothing was sent without an id')
})

test('a refused resume reaches no provider and is not retried', async () => {
  const refusal = {
    status: 409,
    body: { error: 'TOOL_DEFERRAL_EXPIRED', message: 'This deferred AI tool step is past its deadline' },
  }
  const { tools, sent } = toolsWith(refusal, refusal)

  await assert.rejects(
    async () => resumeTool(tools).execute('call_1', { action: 'resume', deferral_id: DEFERRAL_ID }),
    /TOOL_DEFERRAL_EXPIRED/,
  )
  assert.equal(sent.length, 1, 'a refused resume is never resent')
})

test('an unanswered resume is reported as spent rather than repeated', async () => {
  const { tools, sent } = toolsWith({ status: 503, body: { error: 'TOOL_ENGINE_UNAVAILABLE' } })

  await assert.rejects(
    async () => resumeTool(tools).execute('call_1', { action: 'resume', deferral_id: DEFERRAL_ID }),
    /TOOL_ENGINE_UNAVAILABLE/,
  )
  // One attempt by construction: CHANGE_ATTEMPTS, so a 5xx cannot become a second
  // paid provider call for the same deferred answer.
  assert.equal(sent.length, 1)
})

test('a step from another conversation is reported as not yours, not as a task conflict', async () => {
  const refusal = {
    status: 409,
    body: {
      error: 'TOOL_DEFERRAL_NOT_YOURS',
      message: 'This deferred step belongs to another conversation of this agent',
    },
  }
  const { tools, sent } = toolsWith(refusal)

  const failed = await resumeTool(tools).execute('call_1', { action: 'resume', deferral_id: DEFERRAL_ID })
    .then(() => null, (error: Error) => error)
  assert.ok(failed, 'a deferred step it may not continue must be refused')
  assert.match(failed.message, /TOOL_DEFERRAL_NOT_YOURS/)
  // The answer belongs to the thread that asked for it, so the model must stop here —
  // reading the task list again (the wording for a task conflict) cannot bring it back.
  assert.match(failed.message, /another conversation/)
  assert.doesNotMatch(failed.message, /read the current tasks again/)
  assert.equal(sent.length, 1, 'a refused resume is never resent')
})
