import assert from 'node:assert/strict'
import test from 'node:test'
import {
  APPROVAL_CHECKPOINT_TTL_MS,
  approvalCheckpointFor,
  approvalCheckpointId,
  approvalEventContent,
  clearApprovalCheckpointState,
  recordApprovalCheckpointState,
  type ApprovalCheckpoint,
} from '../src/runtime/approval.ts'

const NOW = 1_795_000_000_000

function checkpoint(overrides: Partial<ApprovalCheckpoint> = {}): ApprovalCheckpoint {
  return {
    checkpoint_id: 'ckpt-1',
    tool: 'delete_device',
    call_name: 'delete_device',
    args: { device_id: 'dev-1' },
    call_id: 'call-1',
    seq: 7,
    created_at: NOW,
    ...overrides,
  }
}

test('the checkpoint id is stable for the same call and different for different arguments', async () => {
  const first = await approvalCheckpointId('delete_device', { device_id: 'dev-1' })
  const reordered = await approvalCheckpointId('delete_device', { device_id: 'dev-1' })
  const otherArgs = await approvalCheckpointId('delete_device', { device_id: 'dev-2' })
  const otherTool = await approvalCheckpointId('delete_automation', { device_id: 'dev-1' })
  assert.ok(first)
  assert.equal(first, reordered)
  assert.notEqual(first, otherArgs)
  assert.notEqual(first, otherTool)
  assert.ok(String(first).length <= 128)
  // Arguments with no canonical identity cannot ask for approval.
  assert.equal(await approvalCheckpointId('delete_device', { value: Number.NaN }), null)
})

test('the approval event content names the checkpoint, tool and exact arguments', () => {
  const content = approvalEventContent({ checkpoint_id: 'ckpt-1', tool: 'delete_device', args: { device_id: 'dev-1' } })
  assert.deepEqual(JSON.parse(content), {
    checkpoint_id: 'ckpt-1',
    tool_name: 'delete_device',
    tool_args: { device_id: 'dev-1' },
  })
})

test('a checkpoint is kept per run and expires after the TTL', () => {
  const state = recordApprovalCheckpointState(undefined, 'run-1', checkpoint(), NOW)
  assert.deepEqual(approvalCheckpointFor(state, 'run-1', NOW + 1), checkpoint())
  assert.equal(approvalCheckpointFor(state, 'run-2', NOW), null)
  assert.equal(approvalCheckpointFor(state, 'run-1', NOW + APPROVAL_CHECKPOINT_TTL_MS + 1), null)
})

test('clearing a run removes only its own checkpoint', () => {
  let state = recordApprovalCheckpointState(undefined, 'run-1', checkpoint(), NOW)
  state = recordApprovalCheckpointState(state, 'run-2', checkpoint({ checkpoint_id: 'ckpt-2' }), NOW)
  state = clearApprovalCheckpointState(state, 'run-1', NOW)
  assert.equal(approvalCheckpointFor(state, 'run-1', NOW), null)
  assert.equal(approvalCheckpointFor(state, 'run-2', NOW)?.checkpoint_id, 'ckpt-2')
})
