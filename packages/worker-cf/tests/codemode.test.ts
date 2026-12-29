/**
 * Code Mode's inner calls are fenced one by one.
 *
 * `codemode` is one journaled call, and a re-dispatched wake often words the
 * script differently, making the outer key new; what must not run twice is the
 * write the earlier script already made. That holds because the script calls the
 * same wrapped tool the model would: same journal, its own concurrency scope.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { runChannelTurn } from '../src/index.ts'
import type { CodemodeHost } from '../src/pi/codemode.ts'
import { createWorkspaceFileTools } from '../src/runtime/agent-files.ts'
import {
  MODEL_API_KEY,
  MODEL_BASE,
  completionText,
  completionToolCalls,
  installMockBackend,
  journalBackedObject,
  memoryChatFiles,
} from './support/worker-harness.ts'

/** A host that runs the script's one known shape: one `tools.<name>({...})` call. */
function scriptHost(): CodemodeHost {
  return {
    async run(_code, tools) {
      const tool = tools.find((entry) => entry.name === 'write_file')
      if (!tool) return { ok: false, error: { kind: 'script', message: 'no write_file' }, output: [], calls: [] }
      const value = await tool.execute({ path: 'notes.txt', content: 'halo' }, { signal: new AbortController().signal })
      return { ok: true, value, output: [], calls: [{ name: 'write_file', status: 'ok' }] }
    },
  }
}

test('a re-dispatched codemode script does not repeat the inner write', async (t) => {
  const backend = installMockBackend({
    completions: [
      completionToolCalls([{
        id: 'call_code_1',
        name: 'codemode',
        args: { code: 'await tools.write_file({ path: "notes.txt", content: "halo" }); return "wrote"' },
      }]),
      completionText('Tersimpan.'),
      // The same run re-dispatched with a differently worded script: the outer key
      // is new, the inner write is the call that already happened.
      completionToolCalls([{
        id: 'call_code_2',
        name: 'codemode',
        args: { code: 'return await tools.write_file({ path: "notes.txt", content: "halo" })' },
      }]),
      completionText('Sudah ada.'),
    ],
  })
  const object = journalBackedObject()
  const files = memoryChatFiles()
  const env = {
    ...backend.env,
    WORKSPACE_AGENT: object.namespace,
    CHAT_FILES: files.bucket,
    CODE_MODE_HOST: scriptHost(),
    MODEL_PROVIDER: 'openai-compatible',
    MODEL_BASE_URL: MODEL_BASE,
    PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
  }
  t.after(() => backend.restore())

  const input = {
    conversationId: 'c1',
    runId: 'run-1',
    message: { content: 'simpan notes.txt' },
    history: [],
    config: {
      agentId: 'a1',
      workspaceId: 'ws1',
      model: 'openai/gpt-4o-mini',
      provider: 'openai-compatible',
      taskPrompt: 'You keep notes.',
      codeModeEnabled: true,
    },
    extraTools: createWorkspaceFileTools(files.bucket, 'ws1'),
    localFiles: true,
  }

  const first = await runChannelTurn(input, env as never)
  assert.equal(first.status, 'succeeded')
  assert.equal(new TextDecoder().decode(files.files.get('ws/ws1/notes.txt')), 'halo')

  const second = await runChannelTurn(input, env as never)
  assert.equal(second.status, 'succeeded')
  const writeClaims = object.calls
    .filter((call) => call.method === 'claimToolEffect' && call.input.tool === 'write_file')
    .map((call) => call.decision.action)
  assert.deepEqual(writeClaims, ['execute', 'cached'])

  // Nothing ran a second time: the file still holds what the first write put there.
  assert.equal(new TextDecoder().decode(files.files.get('ws/ws1/notes.txt')), 'halo')
})
