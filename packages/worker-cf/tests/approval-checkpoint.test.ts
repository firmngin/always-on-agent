/**
 * Approval checkpoint, end to end through the signed wake: a destructive MCP
 * tool asks the owner instead of running; an approved re-dispatch executes the
 * checkpointed call once and continues; a retried park re-parks; a run with no
 * owner waiting refuses the action.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completionText,
  completionToolCall,
  installMockBackend,
  runWake,
  wakeNamespaceStub,
  RUN_ID,
} from './support/worker-harness.ts'

interface StoredCheckpoint {
  checkpoint_id: string
  tool: string
  call_name: string
  args: unknown
  call_id: string
  seq: number
  created_at: number
}

function approvalObject() {
  const checkpoints = new Map<string, StoredCheckpoint>()
  let releases = 0
  let completions = 0
  const namespace = wakeNamespaceStub({
    getApprovalCheckpoint: async (input: { run_id: string }) => checkpoints.get(input.run_id) ?? null,
    parkApprovalCheckpoint: async (input: StoredCheckpoint & { run_id: string }) => {
      const { run_id, ...checkpoint } = input
      checkpoints.set(run_id, { ...checkpoint, created_at: Date.now() })
    },
    clearApprovalCheckpoint: async (input: { run_id: string }) => {
      checkpoints.delete(input.run_id)
    },
    releaseWake: async () => { releases += 1 },
    completeWake: async () => { completions += 1 },
  })
  return {
    namespace,
    checkpoints,
    releases: () => releases,
    completions: () => completions,
  }
}

test('a destructive MCP tool stops at an approval checkpoint instead of running', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_del', 'delete_device', { name: 'garage' }),
      completionText('unused'),
    ],
    mcpDestructiveTool: 'delete_device',
  })
  const object = approvalObject()
  mock.env.WORKSPACE_AGENT = object.namespace
  try {
    await runWake(mock.env)

    // The action did not run, and no terminal report was sent for a parked run.
    assert.deepEqual(mock.toolCalls, [])
    assert.equal(mock.patches.length, 0)
    assert.equal(object.releases(), 1)
    assert.equal(object.completions(), 0)

    // The checkpoint and the approval.requested event carry the exact call.
    const stored = object.checkpoints.get(RUN_ID)
    assert.ok(stored)
    assert.equal(stored.tool, 'delete_device')
    assert.equal(stored.call_id, 'call_del')
    assert.deepEqual(stored.args, { name: 'garage' })

    const request = mock.events.find((event) => event.type === 'approval.requested')
    assert.ok(request, 'the approval.requested event was posted')
    assert.deepEqual(JSON.parse(request.content), {
      checkpoint_id: stored.checkpoint_id,
      tool_name: 'delete_device',
      tool_args: { name: 'garage' },
    })
    assert.equal(request.seq, stored.seq)
    // The parked call has no failed tool.result event.
    assert.equal(mock.events.some((event) => event.type === 'tool.result'), false)
  } finally {
    mock.restore()
  }
})

test('an approved re-dispatch runs the checkpointed call once and continues to the answer', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_del', 'delete_device', { name: 'garage' }),
      completionText('Deleted the garage device.'),
    ],
    mcpDestructiveTool: 'delete_device',
  })
  const object = approvalObject()
  mock.env.WORKSPACE_AGENT = object.namespace
  try {
    await runWake(mock.env) // parks
    assert.deepEqual(mock.toolCalls, [])
    assert.ok(object.checkpoints.has(RUN_ID))

    await runWake(mock.env) // approved: probe is a duplicate, resume executes the call

    assert.deepEqual(mock.toolCalls, ['delete_device'])
    assert.deepEqual(mock.toolCallArgs, [{ name: 'garage' }])
    // One continuation model call only: the model was not asked to choose again.
    assert.equal(mock.completions.length, 2)
    const report = mock.patches.at(-1)?.body || {}
    assert.equal(report.status, 'succeeded')
    assert.equal(report.content, 'Deleted the garage device.')
    assert.equal(object.checkpoints.has(RUN_ID), false, 'checkpoint is cleared after the turn')

    // The event seq stays strictly increasing across the two invocations.
    const seqs = mock.events.map((event) => event.seq)
    for (let index = 1; index < seqs.length; index += 1) {
      assert.ok(seqs[index]! > seqs[index - 1]!, `seq ${seqs[index]} must follow ${seqs[index - 1]}`)
    }
    assert.equal(mock.events.filter((event) => event.type === 'approval.requested').length, 1)
    const result = mock.events.find((event) => event.type === 'tool.result')
    assert.ok(result, 'the resumed call posts its tool.result')
    assert.equal(JSON.parse(result.content).id, 'call_del')
  } finally {
    mock.restore()
  }
})

test('a retried park whose approval event never landed parks the run again', async () => {
  const mock = installMockBackend({
    completions: [completionText('unused')],
    mcpDestructiveTool: 'delete_device',
  })
  const object = approvalObject()
  object.checkpoints.set(RUN_ID, {
    checkpoint_id: 'ckpt-retry',
    tool: 'delete_device',
    call_name: 'delete_device',
    args: { name: 'garage' },
    call_id: 'call_del',
    seq: 1,
    created_at: Date.now(),
  })
  mock.env.WORKSPACE_AGENT = object.namespace
  try {
    await runWake(mock.env)

    assert.deepEqual(mock.toolCalls, [])
    assert.equal(mock.completions.length, 0, 'a parked run makes no model call')
    assert.equal(mock.patches.length, 0)
    const request = mock.events.find((event) => event.type === 'approval.requested')
    assert.ok(request)
    assert.equal(request.seq, 1)
    assert.equal(JSON.parse(request.content).checkpoint_id, 'ckpt-retry')
    assert.equal(object.checkpoints.has(RUN_ID), true, 'the checkpoint stays for the decision')
  } finally {
    mock.restore()
  }
})

test('a run with no owner waiting refuses a destructive action without parking', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_del', 'delete_device', { name: 'garage' }),
      completionText('I cannot delete devices from a scheduled run.'),
    ],
    runSource: 'cloudflare_cron',
    mcpDestructiveTool: 'delete_device',
  })
  const object = approvalObject()
  mock.env.WORKSPACE_AGENT = object.namespace
  try {
    await runWake(mock.env)

    assert.deepEqual(mock.toolCalls, [])
    assert.equal(mock.events.some((event) => event.type === 'approval.requested'), false)
    assert.equal(object.checkpoints.size, 0)
    const report = mock.patches.at(-1)?.body || {}
    assert.equal(report.status, 'succeeded')
    assert.equal(report.content, 'I cannot delete devices from a scheduled run.')
  } finally {
    mock.restore()
  }
})

test('a non-destructive MCP write still runs without approval', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_write', 'create_monitor', { name: 'pump' }),
      completionText('Monitor created.'),
    ],
    mcpWriteTool: 'create_monitor',
  })
  const object = approvalObject()
  mock.env.WORKSPACE_AGENT = object.namespace
  try {
    await runWake(mock.env)

    assert.deepEqual(mock.toolCalls, ['create_monitor'])
    assert.equal(mock.events.some((event) => event.type === 'approval.requested'), false)
    assert.equal(object.checkpoints.size, 0)
    assert.equal(mock.patches.at(-1)?.body?.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

const MONITOR_ID = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
const FOLLOWUP_ID = 'cccccccc-2222-4333-8444-555555555555'

test('a destructive internal monitor delete stops at an approval checkpoint instead of running', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_del', 'manage_agent_monitors', { action: 'delete', monitor_id: MONITOR_ID }),
      completionText('unused'),
    ],
    toolOutput: JSON.stringify({ deleted: true }),
  })
  const object = approvalObject()
  mock.env.WORKSPACE_AGENT = object.namespace
  try {
    await runWake(mock.env)

    assert.deepEqual(mock.toolCalls, [])
    assert.equal(mock.patches.length, 0)
    assert.equal(object.releases(), 1)
    assert.equal(object.completions(), 0)

    const stored = object.checkpoints.get(RUN_ID)
    assert.ok(stored)
    assert.equal(stored.tool, 'manage_agent_monitors')
    assert.equal(stored.call_id, 'call_del')
    assert.deepEqual(stored.args, { action: 'delete', monitor_id: MONITOR_ID })

    const request = mock.events.find((event) => event.type === 'approval.requested')
    assert.ok(request, 'the approval.requested event was posted')
    assert.deepEqual(JSON.parse(request.content), {
      checkpoint_id: stored.checkpoint_id,
      tool_name: 'manage_agent_monitors',
      tool_args: { action: 'delete', monitor_id: MONITOR_ID },
    })
    assert.equal(mock.events.some((event) => event.type === 'tool.result'), false)
  } finally {
    mock.restore()
  }
})

test('an approved internal delete re-dispatch runs the call once and continues to the answer', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_del', 'manage_agent_monitors', { action: 'delete', monitor_id: MONITOR_ID }),
      completionText('Deleted the monitoring task.'),
    ],
    toolOutput: JSON.stringify({ deleted: true }),
  })
  const object = approvalObject()
  mock.env.WORKSPACE_AGENT = object.namespace
  try {
    await runWake(mock.env)
    assert.deepEqual(mock.toolCalls, [])
    assert.ok(object.checkpoints.has(RUN_ID))

    await runWake(mock.env)

    assert.deepEqual(mock.toolCalls, ['manage_agent_monitors'])
    assert.deepEqual(mock.toolCallArgs, [{ action: 'delete', monitor_id: MONITOR_ID }])
    assert.equal(mock.completions.length, 2)
    const report = mock.patches.at(-1)?.body || {}
    assert.equal(report.status, 'succeeded')
    assert.equal(report.content, 'Deleted the monitoring task.')
    assert.equal(object.checkpoints.has(RUN_ID), false)
    assert.equal(mock.events.filter((event) => event.type === 'approval.requested').length, 1)
    const result = mock.events.find((event) => event.type === 'tool.result')
    assert.ok(result)
    assert.equal(JSON.parse(result.content).name, 'manage_agent_monitors')
  } finally {
    mock.restore()
  }
})

test('a destructive internal follow-up delete also parks for approval', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_fu_del', 'manage_agent_followups', { action: 'delete', followup_id: FOLLOWUP_ID }),
      completionText('unused'),
    ],
    toolOutput: JSON.stringify({ deleted: true }),
  })
  const object = approvalObject()
  mock.env.WORKSPACE_AGENT = object.namespace
  try {
    await runWake(mock.env)

    assert.deepEqual(mock.toolCalls, [])
    assert.equal(mock.patches.length, 0)
    const stored = object.checkpoints.get(RUN_ID)
    assert.ok(stored)
    assert.equal(stored.tool, 'manage_agent_followups')
    assert.deepEqual(stored.args, { action: 'delete', followup_id: FOLLOWUP_ID })
    const request = mock.events.find((event) => event.type === 'approval.requested')
    assert.ok(request)
    assert.equal(JSON.parse(request.content).tool_name, 'manage_agent_followups')
  } finally {
    mock.restore()
  }
})

test('a non-delete internal action still runs without approval', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_list', 'manage_agent_monitors', { action: 'list' }),
      completionText('Listed the monitoring tasks.'),
    ],
    toolOutput: JSON.stringify({ items: [] }),
  })
  const object = approvalObject()
  mock.env.WORKSPACE_AGENT = object.namespace
  try {
    await runWake(mock.env)

    assert.deepEqual(mock.toolCalls, ['manage_agent_monitors'])
    assert.deepEqual(mock.toolCallArgs, [{ action: 'list' }])
    assert.equal(mock.events.some((event) => event.type === 'approval.requested'), false)
    assert.equal(object.checkpoints.size, 0)
    assert.equal(mock.patches.at(-1)?.body?.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('a scheduled run refuses a destructive internal action without parking', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_del', 'manage_agent_monitors', { action: 'delete', monitor_id: MONITOR_ID }),
      completionText('I cannot delete monitoring tasks from a scheduled run.'),
    ],
    toolOutput: JSON.stringify({ deleted: true }),
    runSource: 'cloudflare_cron',
  })
  const object = approvalObject()
  mock.env.WORKSPACE_AGENT = object.namespace
  try {
    await runWake(mock.env)

    assert.deepEqual(mock.toolCalls, [])
    assert.equal(mock.events.some((event) => event.type === 'approval.requested'), false)
    assert.equal(object.checkpoints.size, 0)
    const report = mock.patches.at(-1)?.body || {}
    assert.equal(report.status, 'succeeded')
    assert.equal(report.content, 'I cannot delete monitoring tasks from a scheduled run.')
  } finally {
    mock.restore()
  }
})
