/**
 * A sub-agent's mutating call is the run's effect, not the spawn's.
 *
 * `spawn_subagent` is one journaled call, and every tool the child calls is the same
 * journaled dispatch, so the spawn is not the fence a nested write relies on: the
 * model words the spawn differently on a re-dispatch, which makes the spawn a new
 * effect while the child's call is the same call it already made.
 *
 * This drives the genuine fence — a Durable Object whose journal is the real
 * `RunJournalStorage` (opt-in `journalBackedObject`), and an MCP server that really
 * serves a mutating tool — through two wakes of one run. The assertion that matters
 * is the MCP call count: one write, no duplicate after recovery.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  RUN_ID,
  completionText,
  completionToolCall,
  installMockBackend,
  journalBackedObject,
  runWake,
} from './support/worker-harness.ts'

const WRITE_TOOL = 'create_monitor'

test('a sub-agent write lands once, and a recovered spawn with a new prompt does not repeat it', async () => {
  const write = { name: 'Pump A overheating' }
  const backend = installMockBackend({
    mcpWriteTool: WRITE_TOOL,
    completions: [
      // Wake 1: the parent delegates, the child writes, both report.
      completionToolCall('call_spawn_1', 'spawn_subagent', { task: 'create the pump monitor' }),
      completionToolCall('call_child_1', WRITE_TOOL, write),
      completionText('Created the pump monitor.'),
      completionText('The pump monitor is created.'),
      // Wake 2 is the same run re-dispatched: the earlier invocation died before it
      // could report. The model words the spawn differently, so the spawn is a new
      // effect — and the child's call is the one the fence has to catch.
      completionToolCall('call_spawn_2', 'spawn_subagent', { task: 'create the pump monitor, then confirm it exists' }),
      completionToolCall('call_child_2', WRITE_TOOL, write),
      completionText('The pump monitor already exists.'),
      completionText('The pump monitor is in place.'),
    ],
  })
  const object = journalBackedObject()
  try {
    await runWake({ ...backend.env, WORKSPACE_AGENT: object.namespace })
    await runWake({ ...backend.env, WORKSPACE_AGENT: object.namespace })
  } finally {
    backend.restore()
  }

  // One write, not two, and not zero: the first wake really performed it and the
  // second never reached the tool.
  assert.deepEqual(backend.toolCalls, [WRITE_TOOL])
  assert.equal(backend.completions.length, 8, 'both wakes ran to their end')

  const decisions = (tool: string) => object.calls
    .filter((call) => call.method === 'claimToolEffect' && call.input.tool === tool)
    .map((call) => call.decision.action)
  // The changed spawn prompt is a new effect, because the arguments are what a
  // replay keys on.
  assert.deepEqual(decisions('spawn_subagent'), ['execute', 'execute'])
  // The nested write is the same call both times, so the fence answers it instead of
  // running it again.
  assert.deepEqual(decisions(WRITE_TOOL), ['execute', 'cached'])
  const spawnKeys = object.calls
    .filter((call) => call.method === 'claimToolEffect' && call.input.tool === 'spawn_subagent')
    .map((call) => call.input.key)
  assert.notEqual(spawnKeys[0], spawnKeys[1], 'a differently worded spawn is a different key')

  // One run, one namespace: every claim in both wakes is addressed to the parent's
  // run, so the child never gets a fence of its own.
  const claims = object.calls.filter((call) => call.method === 'claimToolEffect')
  assert.equal(claims.every((call) => call.input.run_id === RUN_ID), true)
  assert.equal(claims.filter((call) => call.input.tool === WRITE_TOOL).length, 2)

  // The outcome was written once: a replayed call writes nothing, because the fence
  // it read is the fence it keeps.
  const outcomes = object.calls.filter((call) => call.method === 'recordToolOutcome' && call.input.tool === WRITE_TOOL)
  assert.equal(outcomes.length, 1)
  // The child's second request in the recovery wake (the 7th of 8) carries the
  // recorded answer, so it reasons over what the run actually did instead of a
  // summary invented for it.
  assert.match(backend.completions[6], /created/)
})
