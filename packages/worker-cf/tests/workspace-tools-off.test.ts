/**
 * Workspace MCP switched off for a turn: the two data tools are not offered and
 * the prompt says so. MCP on but the token refused keeps the tools offered, so
 * the model reads the explicit error, and the failure is logged without secrets.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completionText, installMockBackend, runWake, wakeNamespaceStub,
} from './support/worker-harness.ts'

const DATA_TOOLS = ['manage_agent_monitors', 'manage_agent_followups']

function offered(body: string): string[] {
  const parsed = JSON.parse(body || '{}') as { tools?: Array<{ function?: { name?: string } }> }
  return (parsed.tools || []).map((tool) => String(tool?.function?.name || ''))
}

function systemPrompt(body: string): string {
  const parsed = JSON.parse(body || '{}') as { messages?: Array<{ role?: string, content?: string }> }
  return (parsed.messages || []).find((message) => message.role === 'system')?.content || ''
}

test('MCP switched off hides the monitoring and follow-up tools and says so in the prompt', async () => {
  const mock = installMockBackend({ mcpEnabled: false, completions: [completionText('Hi.')] })
  try {
    await runWake({ ...mock.env, WORKSPACE_AGENT: wakeNamespaceStub() })
    const names = offered(mock.completions[0])
    for (const tool of DATA_TOOLS) assert.ok(!names.includes(tool), `${tool} is hidden without MCP`)
    assert.equal(mock.requests.some((request) => request.url.includes('/mcp-token')), false)
    const prompt = systemPrompt(mock.completions[0])
    assert.match(prompt, /Workspace tools \(devices, logs, monitors, follow-ups\) are switched off for this agent/)
    assert.match(prompt, /Allow MCP tools/)
    assert.match(prompt, /Do not claim to be monitoring anything/)
  } finally { mock.restore() }
})

test('MCP token refused keeps the tools offered and logs only the status', async () => {
  const secretBody = '{"error":"FORBIDDEN","detail":"mcp-secret-body-value"}'
  const mock = installMockBackend({
    mcpTokenStatus: 500,
    mcpTokenBody: secretBody,
    completions: [completionText('Hi.')],
  })
  try {
    await runWake({ ...mock.env, WORKSPACE_AGENT: wakeNamespaceStub() })
    const names = offered(mock.completions[0])
    for (const tool of DATA_TOOLS) assert.ok(names.includes(tool), `${tool} stays offered when MCP fails`)
    assert.doesNotMatch(systemPrompt(mock.completions[0]), /switched off for this agent/)
    const errors = mock.logs.filter((entry) => entry.level === 'error').map((entry) => String(entry.message))
    assert.ok(errors.some((line) => /MCP token exchange failed: HTTP 500/.test(line)), 'failure status is logged')
    const all = errors.join('\n')
    assert.doesNotMatch(all, /mcp-secret-body-value/)
    assert.doesNotMatch(all, /mcp-test-token/)
    assert.doesNotMatch(all, /fng_aow_mock_workspace_token/)
  } finally { mock.restore() }
})
