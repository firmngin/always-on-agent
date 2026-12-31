/**
 * Local mock backend for running the Worker entrypoint under `node --test`.
 *
 * Everything the Worker calls is answered here: the Firmngin runtime API
 * (claim, schedule fetch, runtime binding, MCP token, run events, terminal run
 * PATCH), the MCP server, and the model provider. A signed /v1/wake request is
 * what starts a turn; no network, no real provider key, no live backend.
 */
import worker from '../../src/index.ts'
import { deriveWakeSigningKey, wakeCanonical } from '../../src/runtime/wake-auth.ts'
import { RunJournalStorage, type JournalTxn } from '../../src/runtime/tool-journal.ts'
import { liveRunModelCache, recordModelStepState, runModelCacheKey, type RunModelCacheState } from '../../src/runtime/model-cache.ts'

export const API = 'https://api.test.local'
export const MCP_URL = 'https://mcp.test.local/mcp'
export const MODEL_BASE = 'https://provider.test.local/api/v1'
export const AGENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
export const WORKSPACE_ID = '7492252c-72a3-4d68-befb-07da8484cc23'
export const RUN_ID = '11111111-2222-4333-8444-555555555555'
export const CONVERSATION_ID = '99999999-2222-4333-8444-555555555555'
export const MESSAGE_ID = 41
export const MODEL_API_KEY = 'sk-test-key-never-leaked'
/** A valid 1x1 PNG: magic bytes a runtime can sniff, tiny enough for every fixture. */
export const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** One OpenAI chat-completions SSE body carrying either text or a tool call. */
export function completionText(text: string): string {
  return sse([{ choices: [{ delta: { content: text } }] }])
}

/**
 * One assistant response that reasons first (`reasoning` deltas) and then answers,
 * closing with the token counts a provider reports under `include_usage`.
 */
export function completionReasoningText(
  reasoning: string,
  text: string,
  usage: { prompt: number, completion: number },
): string {
  return sse([
    { choices: [{ delta: { reasoning } }] },
    { choices: [{ delta: { content: text } }] },
    // The usage chunk carries no choices, exactly as the OpenAI wire sends it.
    { choices: [], usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion } },
  ])
}

export function completionToolCall(id: string, name: string, args: Record<string, unknown>, text = ''): string {
  return sse([
    ...(text ? [{ choices: [{ delta: { content: text } }] }] : []),
    { choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: '' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } }] },
  ])
}

/**
 * One assistant response carrying several tool calls, the way a provider streams
 * them: ids and names first, then each call's arguments by index. A turn that
 * loads a skill and calls its tool in the same response arrives like this.
 */
export function completionToolCalls(calls: Array<{ id: string, name: string, args: Record<string, unknown> }>, text = ''): string {
  return sse([
    ...(text ? [{ choices: [{ delta: { content: text } }] }] : []),
    {
      choices: [{
        delta: {
          tool_calls: calls.map((call, index) => ({ index, id: call.id, function: { name: call.name, arguments: '' } })),
        },
      }],
    },
    ...calls.map((call, index) => ({
      choices: [{ delta: { tool_calls: [{ index, function: { arguments: JSON.stringify(call.args) } }] } }],
    })),
  ])
}

function sse(frames: unknown[]): string {
  return `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`
}

/** The closing token-count chunk a host sends when it honours `include_usage`. */
function withUsage(body: string, usage?: { prompt: number, completion: number }): string {
  if (!usage) return body
  const frame = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion } })}\n\n`
  return body.replace('data: [DONE]\n\n', `${frame}data: [DONE]\n\n`)
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export interface RecordedRequest {
  method: string
  url: string
  body: string
  orchestrationVersion?: string
}

export interface RecordedPatch {
  url: string
  status: number
  body: Record<string, unknown>
}

export interface MockBackend {
  env: Record<string, any>
  requests: RecordedRequest[]
  /** Every event the Worker posted for the run, in delivery order. */
  events: Array<{ type: string, content: string, seq: number }>
  /** Model completions requested: one per assistant turn. */
  completions: string[]
  /** MCP tools/call names, in call order. */
  toolCalls: string[]
  /** Arguments of each MCP tools/call, aligned with `toolCalls`. */
  toolCallArgs: Array<Record<string, unknown>>
  /** Terminal run reports the Worker sent, with the backend's answer. */
  patches: RecordedPatch[]
  logs: Array<Record<string, any>>
  restore: () => void
}

/**
 * Installs the mock backend on `globalThis.fetch` and captures console output.
 * `completions` are served in order; a 401 answer is served when
 * `options.modelStatus` is set (invalid provider key).
 */
export function installMockBackend(options: {
  /** One entry per model request; a number answers that request with an HTTP status. */
  completions?: Array<string | number>
  modelStatus?: number
  claimProvider?: string
  orchestration?: Pick<import('../../src/index.ts').Claim, 'orchestrator' | 'orchestrated' | 'specialists'>
  delegate?: (body: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** The claim's `manage_bots`: the backend's grant for bot management on an orchestrator turn. */
  manageBots?: boolean
  /** Answers the bot-management tool paths POST …/runs/:run_id/tools/(create|update|delete)_bot. */
  botTool?: (tool: string, body: Record<string, unknown>, signal?: AbortSignal) => Promise<{ status: number, body: string }> | { status: number, body: string }
  claimBase?: string
  claimReasoningEffort?: string
  /** Older turns the claim carries (oldest first), each with its backend row id. */
  history?: Array<{ role: string, content: string, id?: number | string }>
  /** Backend-assigned lane; interactive unless a test says otherwise. */
  lane?: string
  /** The claim's `run_source` (cloudflare_cron for a schedule occurrence). */
  runSource?: string
  conversationId?: string
  /** The workspace's own D1, for chat storage and the compaction summary. */
  chatDb?: D1Database
  /** Extra Worker vars/secrets (compaction thresholds, budgets, ...). */
  env?: Record<string, any>
  toolOutput?: string
  /** Answers append-events with the owner's cancel once this many events landed. */
  cancelAfterEvents?: number
  /** The claim's `mcp_enabled`; false is a deployment/turn without an MCP client. */
  mcpEnabled?: boolean
  /** HTTP status the mocked `/mcp-token` answers with instead of a token. */
  mcpTokenStatus?: number
  /** Body the mocked `/mcp-token` answers with, for a refusal or a malformed token reply. */
  mcpTokenBody?: string
  /** The claim's `web_tools_enabled`; absent means off (the default). */
  webToolsEnabled?: boolean
  /** Text the mocked OpenRouter Responses API returns for the web tools' nested call. */
  webResponseText?: string
  /** HTTP status the mocked `/responses` answers with instead of a body. */
  webResponseStatus?: number
  /**
   * The claim's `skills`: the switch a paid tool travels as. Absent is an older
   * backend (or a switch the owner turned off), and then its tool is never offered.
   */
  skills?: Array<Record<string, unknown>>
  /** Status the run title endpoint answers with (default 200). */
  titleStatus?: number
  /** Answer every MCP tools/call with this JSON-RPC error instead of a result. */
  mcpToolError?: string
  /** Send `mcpToolError` as an SSE frame, the way the Go MCP SDK answers. */
  mcpToolErrorSse?: boolean
  /**
   * Token counts the mock provider appends to every completion, the way a host
   * that honours `stream_options.include_usage` closes the stream. Absent means a
   * provider that reports nothing.
   */
  claimUsage?: { prompt: number, completion: number }
  /**
   * Runs when the terminal report arrives, before it is answered: the one moment a
   * turn has finished asking the model and has not yet released anything else. A
   * mis-timed steer is a race at exactly this point.
   */
  beforeReport?: () => void | Promise<void>
  /**
   * Opt-in: one more tool on `tools/list`, for the parts of a turn that only exist
   * with a mutating MCP tool (`mapMcpTools` maps whatever the server lists, and any
   * tool not named in `READ_ONLY_TOOLS` is classified as a write). A call of it
   * answers `{created:true,name}` instead of `toolOutput`.
   */
  mcpWriteTool?: string
  /**
   * Opt-in: one MCP tool whose `annotations.destructiveHint` is true, so the
   * engine asks the owner's approval before running it. A call answers
   * `{"deleted":true,"name":...}`.
   */
  mcpDestructiveTool?: string
  /** Attachments the claim's user message carries (chat-storage file ids). */
  messageAttachments?: Array<{ id: string, name?: string, media_type?: string, size?: number }>
  /** Wire protocol of the claim: `openai` (default) or `anthropic`. */
  claimProtocol?: 'openai' | 'anthropic'
  /**
   * Opt-in: one MCP tool whose call returns an image content block
   * (`{type:'image', data, mimeType}`), so image output delivery is testable.
   */
  mcpImageTool?: string
  /** Base64 image bytes the mock image endpoints return (default: TINY_PNG_BASE64). */
  imageBase64?: string
  /**
   * Opt-in: the MCP server answers `tools/call` as an SSE stream that reports these
   * `notifications/progress` messages before its result, the way a long tool tells
   * the caller what it is doing.
   */
  mcpProgress?: string[]
  /**
   * Opt-in: an MCP `tools/call` whose arguments JSON carries `match` answers after
   * a pause, so one call of a batch is measurably slower than its sibling.
   */
  mcpSlowCall?: { match: string, delayMs: number }
}): MockBackend {
  const requests: RecordedRequest[] = []
  const events: MockBackend['events'] = []
  const completions: string[] = []
  const toolCalls: string[] = []
  const toolCallArgs: MockBackend['toolCallArgs'] = []
  const patches: RecordedPatch[] = []
  const logs: Array<Record<string, any>> = []
  const queue = [...(options.completions || [])]
  const toolOutput = options.toolOutput || 'living-room-sensor (online), garage-door (offline)'
  let polled = false
  let lastEventSeq = 0

  const claim = {
    ...options.orchestration,
    ...(options.manageBots ? { manage_bots: true } : {}),
    message: {
      id: MESSAGE_ID, role: 'user', content: 'Which devices are online?', created_at: new Date().toISOString(),
      ...(options.messageAttachments ? { attachments: options.messageAttachments } : {}),
    },
    run_id: RUN_ID,
    conversation_id: options.conversationId ?? CONVERSATION_ID,
    history: options.history ?? [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'Hi! How can I help?' },
    ],
    lane: options.lane ?? 'interactive',
    ...(options.runSource ? { run_source: options.runSource } : {}),
    task_prompt: 'Answer with the workspace device list.',
    platform_prompt: 'You are the Firmngin data agent. Use the tools you are granted.',
    model: 'openai/gpt-4o-mini',
    provider: options.claimProvider ?? 'openrouter',
    model_base_url: options.claimBase ?? MODEL_BASE,
    model_protocol: options.claimProtocol ?? 'openai',
    reasoning_effort: options.claimReasoningEffort || '',
    config_revision: 3,
    mcp_enabled: options.mcpEnabled ?? true,
    ...(options.webToolsEnabled !== undefined ? { web_tools_enabled: options.webToolsEnabled } : {}),
    ...(options.skills ? { skills: options.skills } : {}),
  }

  const originalFetch = globalThis.fetch
  const originalLog = console.log
  const originalError = console.error
  const originalWarn = console.warn
  const capture = (level: string) => (...args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) logs.push(args[0] as Record<string, any>)
    else logs.push({ level, message: args.map(String).join(' ') })
  }
  console.log = capture('log')
  console.error = capture('error')
  console.warn = capture('warn')

  globalThis.fetch = async (input: any, init: any = {}): Promise<Response> => {
    const url = typeof input === 'string' ? input : String(input?.url || input)
    const method = String(init?.method || 'GET').toUpperCase()
    const body = typeof init?.body === 'string' ? init.body : ''
    const orchestrationVersion = new Headers(init.headers).get('X-Firmngin-Orchestration')
    requests.push({ method, url, body, ...(orchestrationVersion ? { orchestrationVersion } : {}) })

    if (url.startsWith(MODEL_BASE)) {
      const parsed = (() => {
        try {
          return JSON.parse(body || '{}') as Record<string, unknown>
        } catch {
          return {}
        }
      })()
      const imagePayload = options.imageBase64 || TINY_PNG_BASE64
      // Image-generation requests: the OpenAI-compatible images endpoint and an
      // OpenRouter chat completion asking for image modality. Both count as
      // provider requests but not as chat completions.
      if (url.includes('/images/generations')) {
        return json({ data: [{ b64_json: imagePayload }] })
      }
      if (Array.isArray(parsed.modalities) && parsed.modalities.includes('image')) {
        return json({
          choices: [{
            message: {
              images: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${imagePayload}` } }],
            },
          }],
        })
      }
      // OpenRouter Responses API (web_search / web_fetch server tools): a nested
      // provider call, not a chat completion, so it never consumes the queue.
      if (url.endsWith('/responses')) {
        if (options.webResponseStatus) return json({ error: { message: 'mock web tool failure' } }, options.webResponseStatus)
        const text = options.webResponseText ?? 'Grounded answer with source https://example.com/source'
        return json({
          output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
        })
      }
      completions.push(body)
      if (options.modelStatus) {
        return json({ error: { message: 'User not found.' } }, options.modelStatus)
      }
      const next = queue.shift()
      // A number stands for a provider rejection (e.g. a failed summary call) and
      // spends that request without serving a body.
      if (typeof next === 'number') return json({ error: { message: 'mock provider failure' } }, next)
      if (!next) return json({ error: { message: 'mock backend ran out of completions' } }, 500)
      return new Response(withUsage(next, options.claimUsage), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    if (url.startsWith(MCP_URL)) {
      const payload = JSON.parse(body || '{}')
      if (payload.method === 'initialize') {
        return json({ jsonrpc: '2.0', id: payload.id, result: { protocolVersion: '2025-03-26', capabilities: {} } })
      }
      if (payload.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (payload.method === 'tools/list') {
        return json({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            tools: [
              {
                name: 'list_devices',
                description: 'List the devices of this workspace (read-only).',
                inputSchema: {
                  type: 'object',
                  properties: { limit: { type: 'integer', description: 'Maximum devices to return.' } },
                },
              },
              ...(options.mcpWriteTool
                ? [{
                    name: options.mcpWriteTool,
                    description: 'Create one monitoring task in this workspace (a write).',
                    inputSchema: {
                      type: 'object',
                      properties: { name: { type: 'string', description: 'Name of the task.' } },
                      required: ['name'],
                    },
                  }]
                : []),
              ...(options.mcpDestructiveTool
                ? [{
                    name: options.mcpDestructiveTool,
                    description: 'Delete one device (a destructive action).',
                    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
                    inputSchema: {
                      type: 'object',
                      properties: { name: { type: 'string', description: 'Name of the device.' } },
                      required: ['name'],
                    },
                  }]
                : []),
              ...(options.mcpImageTool
                ? [{
                    name: options.mcpImageTool,
                    description: 'Take a snapshot and return it as an image.',
                    inputSchema: { type: 'object', properties: {} },
                  }]
                : []),
            ],
          },
        })
      }
      if (payload.method === 'tools/call') {
        const name = String(payload.params?.name || '')
        toolCalls.push(name)
        toolCallArgs.push(payload.params?.arguments || {})
        if (options.mcpToolError) {
          const failure = { jsonrpc: '2.0', id: payload.id, error: { code: -32602, message: options.mcpToolError } }
          if (!options.mcpToolErrorSse) return json(failure)
          return new Response(`event: message\ndata: ${JSON.stringify(failure)}\n\n`, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        }
        const slow = options.mcpSlowCall
        if (slow && JSON.stringify(payload.params?.arguments || {}).includes(slow.match)) {
          await new Promise((resolve) => setTimeout(resolve, slow.delayMs))
        }
        let text = toolOutput
        if (name === options.mcpWriteTool) text = JSON.stringify({ created: true, name })
        else if (name === options.mcpDestructiveTool) text = JSON.stringify({ deleted: true, name: (payload.params?.arguments || {}).name })
        const result = name === options.mcpImageTool
          ? {
              content: [
                { type: 'text', text: 'snapshot taken' },
                { type: 'image', data: options.imageBase64 || TINY_PNG_BASE64, mimeType: 'image/png' },
              ],
            }
          : { content: [{ type: 'text', text }] }
        if (options.mcpProgress?.length) {
          // The server reports progress on the answer's own stream, then answers.
          const frames = options.mcpProgress.map((message) => JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progressToken: 'call', progress: 1, total: options.mcpProgress!.length, message },
          }))
          frames.push(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }))
          return new Response(frames.map((frame) => `data: ${frame}\n\n`).join(''), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })
        }
        return json({ jsonrpc: '2.0', id: payload.id, result })
      }
      return json({ jsonrpc: '2.0', id: payload.id, error: { message: `unknown method ${payload.method}` } })
    }

    const path = url.slice(API.length)
    if (path.startsWith('/api/v1/agent-runtime/worker/heartbeat')) {
      return json({ data: { workspace_id: WORKSPACE_ID, last_heartbeat_at: new Date().toISOString() } })
    }
    if (path.startsWith('/api/v1/agent-runtime/worker/handshake')) {
      return json({ data: { workspace_id: WORKSPACE_ID } })
    }
    if (path.startsWith('/api/v1/agent-runtime/worker/deployment/config')) {
      return json({ data: { workspace_id: WORKSPACE_ID, agents: [] } })
    }
    if (path.startsWith('/api/v1/agent-runtime/worker/inbox')) {
      // First poll hands out one queued turn; the next one is an immediate empty
      // response, which ends the drain until the next cron tick.
      if (polled) return json({ data: [] })
      polled = true
      return json({
        data: [{
          agent_id: AGENT_ID,
          message: { id: MESSAGE_ID, role: 'user', content: claim.message.content },
          run_id: RUN_ID,
          conversation_id: CONVERSATION_ID,
          lane: 'interactive',
        }],
      })
    }
    if (/\/inbox\/\d+\/claim$/.test(path)) return json({ data: claim })
    if (path.endsWith('/mcp-token')) {
      if (options.mcpTokenStatus) return new Response(options.mcpTokenBody ?? '{"error":"MCP_TOKEN_FAILED"}', { status: options.mcpTokenStatus, headers: { 'content-type': 'application/json' } })
      if (options.mcpTokenBody !== undefined) return new Response(options.mcpTokenBody, { status: 200, headers: { 'content-type': 'application/json' } })
      return json({ data: { access_token: 'mcp-test-token', mcp_url: MCP_URL } })
    }
    if (path.endsWith('/events')) {
      const parsed = JSON.parse(body || '{}')
      // The backend drops events whose seq is not above the run's last accepted
      // seq (a retried batch), and reports how many it accepted.
      let accepted = 0
      for (const event of parsed.events || []) {
        if (typeof event?.seq === 'number' && event.seq <= lastEventSeq) continue
        events.push(event)
        accepted += 1
        if (typeof event?.seq === 'number') lastEventSeq = Math.max(lastEventSeq, event.seq)
      }
      // A cancelled run accepts nothing: the backend answers every later batch
      // with the cancel flag instead of an accepted count.
      if (options.cancelAfterEvents !== undefined && events.length >= options.cancelAfterEvents) {
        return json({ data: { accepted: 0, cancel: true } })
      }
      return json({ data: { accepted } })
    }
    if (path.endsWith('/tools/delegate_task') && options.delegate) {
      return json({ data: await options.delegate(JSON.parse(body)) })
    }
    const botToolMatch = /\/runs\/[^/]+\/tools\/(create_bot|update_bot|delete_bot)$/.exec(path)
    if (method === 'POST' && botToolMatch && options.botTool) {
      const result = await options.botTool(botToolMatch[1], JSON.parse(body), init?.signal)
      return new Response(result.body, { status: result.status, headers: { 'content-type': 'application/json' } })
    }
    // The paid tools' own seam: POST …/runs/:run_id/tools/:tool.
    if (method === 'POST' && /\/runs\/[^/]+\/tools\/[A-Za-z0-9_]+$/.test(path)) {
      return json({ data: { answer: options.toolOutput || 'ok' } })
    }
    // The runtime's own thread-title write, used by a turn with no MCP client.
    if (method === 'POST' && /\/runs\/[^/]+\/title$/.test(path)) {
      return json({ data: { title: JSON.parse(body || '{}').title } }, options.titleStatus ?? 200)
    }
    if (method === 'PATCH' && path.startsWith('/api/v1/agent-runtime/worker/agents/')) {
      await options.beforeReport?.()
      const report = JSON.parse(body || '{}')
      patches.push({ url, status: 200, body: report })
      return json({ data: { status: report.status } })
    }
    return json({ error: 'UNEXPECTED_REQUEST', path }, 404)
  }

  return {
    env: {
      URL_BACKEND: API,
      WORKER_TOKEN: 'fng_aow_mock_workspace_token',
      MODEL_API_KEY,
      MODEL_BASE_URL: MODEL_BASE,
      MODEL_MAX_TOKENS: '512',
      MAX_STEPS: '8',
      SUBREQUEST_BUDGET: '200',
      ...(options.chatDb ? { CHAT_DB: options.chatDb } : {}),
      ...(options.env || {}),
    },
    requests,
    events,
    completions,
    toolCalls,
    toolCallArgs,
    patches,
    logs,
    restore() {
      globalThis.fetch = originalFetch
      console.log = originalLog
      console.error = originalError
      console.warn = originalWarn
    },
  }
}

const WAKE_DEPLOYMENT_ID = '0df766cb-ad1f-4422-b6ba-937ba706b87c'

/**
 * Drives one signed POST /v1/wake through the Worker, exactly like the backend
 * does, and reads the streamed response to its end so the turn finishes before
 * the test asserts. The Durable Object namespace is a local stub that accepts
 * the wake, so the turn runs end to end without Cloudflare.
 */
export async function runWake(env: Record<string, any>): Promise<string> {
  const body = new TextEncoder().encode(JSON.stringify({
    event_id: 'event-harness-wake-0001',
    deployment_id: WAKE_DEPLOYMENT_ID,
    workspace_id: WORKSPACE_ID,
    agent_id: AGENT_ID,
    run_id: RUN_ID,
    message_id: MESSAGE_ID,
    lane: 'interactive',
  }))
  const response = await signedWorkerRequest(env, '/v1/wake', body)
  const streamed = await response.text()
  if (response.status !== 200) throw new Error(`wake was refused (${response.status})`)
  return streamed
}

export async function signedWorkerRequest(env: Record<string, any>, path: string, body: Uint8Array, signedPath = path): Promise<Response> {
  const key = await deriveWakeSigningKey(String(env.WORKER_TOKEN || ''))
  const timestamp = Math.floor(Date.now() / 1000)
  const nonce = 'nonce-harness-wake-01'
  const bodyHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', body)))
  const canonical = wakeCanonical('POST', signedPath, String(timestamp), nonce, bodyHash, WAKE_DEPLOYMENT_ID, WORKSPACE_ID)
  const hmacKey = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  )
  const signature = hex(new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(canonical))))
  const request = new Request('https://worker.test.local' + path, {
    method: 'POST',
    body,
    headers: {
      'X-Firmngin-Timestamp': String(timestamp),
      'X-Firmngin-Nonce': nonce,
      'X-Firmngin-Deployment-ID': WAKE_DEPLOYMENT_ID,
      'X-Firmngin-Workspace-ID': WORKSPACE_ID,
      'X-Firmngin-Body-SHA256': bodyHash,
      'X-Firmngin-Signature': `v1=${signature}`,
    },
  })
  return await (worker as any).fetch(request, {
    ...env,
    WORKER_BASE_URL: 'https://worker.test.local',
    // The default object executes every claim: these tests are about the turn, not
    // about the fence. A test that needs a real fence passes its own in `env`.
    WORKSPACE_AGENT: env.WORKSPACE_AGENT ?? wakeNamespaceStub(),
  }, {})
}

/**
 * The Durable Object methods the wake gate and the turn's durable half call, plus
 * their bookkeeping. The journal answers `execute` for every claim, which is what a
 * healthy object does for a first send: these tests are about the turn, not about
 * the fence (tests/tool-journal.test.ts and tests/steer-turn.test.ts own that).
 *
 * `overrides` replaces one method, so a test can make a single object call fail
 * (`{ completeWake, releaseWake }`) without restating the whole surface.
 */
export function wakeNamespaceStub(overrides: Record<string, any> = {}) {
  const object: Record<string, any> = {
    authorizeWake: async () => ({ accepted: true, duplicate: false, duplicate_completed: false, rate_limited: false }),
    getPendingReport: async () => null,
    completeWake: async () => {},
    releaseWake: async () => {},
    recordPendingReport: async () => {},
    openSteerTurn: async () => ({ opened: false }),
    getApprovalCheckpoint: async () => null,
    parkApprovalCheckpoint: async () => {},
    clearApprovalCheckpoint: async () => {},
    drainSteers: async () => ({ items: [] }),
    closeSteerTurn: async () => {},
    cancelSteerTurn: async () => {},
    readRunJournal: async () => null,
    claimToolEffect: async () => ({ action: 'execute' }),
    pinToolRequestId: async (input: { request_id: string }) => ({ request_id: input.request_id }),
    recordToolOutcome: async () => {},
    recordRunProgress: async () => {},
    markRunCancelled: async () => {},
    // A stub with no persistent state: the memo cache is enabled but always
    // empty, so existing turn tests behave exactly as before.
    getRunModelCache: async () => null,
    recordRunModelStep: async () => {},
    clearRunModelCache: async () => {},
  }
  return { getByName: () => ({ ...object, ...overrides }) }
}

/**
 * Opt-in Durable Object whose journal is the real `RunJournalStorage` over in-memory
 * storage, so a test watches genuine claim/outcome round trips — and the decision the
 * fence actually took — instead of scripting what a claim answers. Everything else the
 * object does (wake admission, steer intake) is the harness stub.
 *
 * Pass it in `env.WORKSPACE_AGENT` to `runWake`: two wakes with the same `run_id` then
 * share one journal, which is exactly the crash-and-re-dispatch the fence defends.
 *
 * `memoryTxn`-style `get` clones, so a test cannot pass by mutating a value it read
 * instead of writing it back; the real object serialises its transactions, which is
 * what this stands in for.
 *
 * `options.modelCache` (default false) backs the per-step model memo with the same
 * in-memory store using the real `model-cache` state helpers. It is opt-in because
 * the default object answers no cache: a test about a second wake calling the
 * provider for a changed step must not silently replay the first attempt instead.
 */
export function journalBackedObject(options: { modelCache?: boolean } = {}): {
  namespace: { getByName: (name: string) => Record<string, any> }
  /** Every journal RPC, with the decision a claim was answered with. */
  calls: Array<{ method: string, input: any, decision?: any }>
  /** The object's storage, so a test can read a record it did not write. */
  store: Map<string, unknown>
} {
  const store = new Map<string, unknown>()
  const calls: Array<{ method: string, input: any, decision?: any }> = []
  const modelCacheEnabled = options.modelCache === true
  const txn: JournalTxn = {
    async get<T>(key: string): Promise<T | undefined> {
      return store.has(key) ? structuredClone(store.get(key)) as T : undefined
    },
    async put(key: string, value: unknown): Promise<void> {
      store.set(key, structuredClone(value))
    },
    async delete(key: string): Promise<boolean> {
      return store.delete(key)
    },
  }
  const storage = () => new RunJournalStorage(txn)
  const object: Record<string, any> = {
    async authorizeWake() {
      return { accepted: true, duplicate: false, duplicate_completed: false, rate_limited: false }
    },
    async getPendingReport() {
      return null
    },
    async completeWake() {},
    async releaseWake() {},
    async recordPendingReport() {},
    async openSteerTurn() {
      return { opened: false }
    },
    async getApprovalCheckpoint() {
      return null
    },
    async parkApprovalCheckpoint() {},
    async clearApprovalCheckpoint() {},
    async drainSteers() {
      return { items: [] }
    },
    async closeSteerTurn() {},
    async cancelSteerTurn() {},
    async readRunJournal(input: any) {
      calls.push({ method: 'readRunJournal', input })
      return await storage().read(String(input?.run_id || ''), Date.now())
    },
    async claimToolEffect(input: any) {
      const claim = { ...input, run_id: String(input?.run_id || '') }
      const decision = await storage().claim(claim, Date.now())
      calls.push({ method: 'claimToolEffect', input: claim, decision })
      return decision
    },
    async pinToolRequestId(input: any) {
      calls.push({ method: 'pinToolRequestId', input })
      return await storage().pinRequestId({ ...input, run_id: String(input?.run_id || '') }, Date.now())
    },
    async recordToolOutcome(input: any) {
      calls.push({ method: 'recordToolOutcome', input })
      await storage().outcome(input, Date.now())
    },
    async recordRunProgress(input: any) {
      calls.push({ method: 'recordRunProgress', input })
      await storage().progress(input, Date.now())
    },
    async markRunCancelled(input: any) {
      calls.push({ method: 'markRunCancelled', input })
      await storage().cancel(input, Date.now())
    },
    async getRunModelCache(input: any) {
      calls.push({ method: 'getRunModelCache', input })
      if (!modelCacheEnabled) return null
      const runId = String(input?.run_id || '')
      return liveRunModelCache(await txn.get<RunModelCacheState>(runModelCacheKey(runId)), Date.now())
    },
    async recordRunModelStep(input: any) {
      calls.push({ method: 'recordRunModelStep', input })
      if (!modelCacheEnabled) return
      const runId = String(input?.run_id || '')
      if (!runId) return
      const key = runModelCacheKey(runId)
      const current = await txn.get<RunModelCacheState>(key)
      const next = recordModelStepState(current, runId, { digest: String(input?.digest || ''), message: input?.message }, Date.now())
      if (next) await txn.put(key, next)
    },
    async clearRunModelCache(input: any) {
      calls.push({ method: 'clearRunModelCache', input })
      const runId = String(input?.run_id || '')
      if (runId) await txn.delete(runModelCacheKey(runId))
    },
  }
  return { namespace: { getByName: () => object }, calls, store }
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
}

/**
 * In-memory `CHAT_FILES` bucket: enough of the R2 surface for attachments and
 * image delivery (`put`, `get`, `delete`, `list`), so a test asserts the exact
 * stored bytes and key without a network or Miniflare.
 */
export function memoryChatFiles(): {
  bucket: Record<string, any>
  files: Map<string, Uint8Array>
} {
  const files = new Map<string, Uint8Array>()
  const bucket: Record<string, any> = {
    async put(key: string, value: Uint8Array) {
      files.set(key, new Uint8Array(value))
      return { key, size: value.length, uploaded: new Date().toISOString() }
    },
    async get(key: string) {
      const bytes = files.get(key)
      if (!bytes) return null
      return {
        key,
        size: bytes.length,
        uploaded: new Date().toISOString(),
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
        },
        body: new Response(bytes).body,
      }
    },
    async delete(key: string | string[]) {
      for (const one of Array.isArray(key) ? key : [key]) files.delete(one)
    },
    async list(options: { prefix?: string, limit?: number } = {}) {
      const prefix = options.prefix || ''
      const objects = [...files.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ key, size: files.get(key)?.length || 0, uploaded: new Date().toISOString() }))
      return { objects, truncated: false }
    },
  }
  return { bucket, files }
}
