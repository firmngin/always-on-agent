/**
 * In-isolate half of the parity harness.
 *
 * The Worker under test is the REAL bundle (`packages/worker-cf/src/index.ts`,
 * built by `fixture.ts`), so everything it calls has to be answered inside its
 * own isolate: `globalThis.fetch` is replaced here, exactly the seam
 * `packages/worker-cf/tests/support/worker-harness.ts` uses on the Node side.
 *
 * What the Worker calls is answered from the scenario's declared `replies`, one
 * script per kind consumed in declaration order. Every outbound request is also
 * appended to a raw log that `entry.mjs` exposes on `/__parity/trace`; the Node
 * side (`trace.ts`) owns the trace format — hashing, normalisation and the JSONL
 * line — so the format lives in one place and not in a worker isolate.
 *
 * Nothing here is a stand-in for Worker behaviour: there is no Durable Object
 * stub, no journal stub, and no turn stub. The claim, the journal fence, the
 * steer inbox and the DO itself are the real ones.
 */

/** Origins the scenario talks to. Injected by `fixture.ts` so both sides agree. */
let config = null
/** The process's own `fetch`, kept so `uninstallParityRuntime()` can put it back. */
let original = null

const records = []
let seq = 0
/** replies consumed per `step`, so each kind is served in declaration order. */
const cursor = Object.create(null)
/** Model requests whose body carried an accepted steer: the proof it was drained. */
const steerHits = []

export function installParityRuntime() {
  if (globalThis.__parityInstalled) return
  globalThis.__parityInstalled = true
  original ??= globalThis.fetch
  globalThis.fetch = parityFetch
}

/**
 * The Node-side replay half needs the opposite of a Worker isolate: one process
 * runs several scenarios, so the seam, the cached script and the log all have to
 * be given back between runs. A Worker isolate never calls this — it is disposed
 * with the isolate instead.
 */
export function uninstallParityRuntime() {
  if (!globalThis.__parityInstalled) return
  delete globalThis.__parityInstalled
  if (original) globalThis.fetch = original
  config = null
  resetRecords()
}

/** Called once per invocation by `entry.mjs`, before anything is delegated. */
export function configure(env) {
  if (config) return config
  config = {
    env,
    scenario: JSON.parse(String(env.PARITY_SCENARIO || '{}')),
    origins: JSON.parse(String(env.PARITY_ORIGINS || '{}')),
  }
  return config
}

/** Raw outbound log, in call order. `trace.ts` turns it into trace lines. */
export function rawRecords() {
  return records.map((entry) => ({ ...entry }))
}

/** Which model requests received a steer. Never the body itself. */
export function steerDeliveries() {
  return [...steerHits]
}

export function resetRecords() {
  records.length = 0
  seq = 0
  steerHits.length = 0
  for (const key of Object.keys(cursor)) delete cursor[key]
}

async function parityFetch(input, init = {}) {
  if (!config) throw new Error('parity: configure(env) must run before the Worker makes a request')
  const { scenario, origins } = config
  const url = typeof input === 'string' ? input : String(input?.url || input)
  const method = String(init?.method || input?.method || 'GET').toUpperCase()
  const body = bodyText(init?.body)
  const headers = headersObject(init?.headers || input?.headers)
  records.push({ seq: ++seq, method, url, headers, body })

  if (url.startsWith(origins.model)) return serveModel(scenario, seq, method, body)
  if (url.startsWith(origins.mcp)) return serveMcp(scenario, body)
  if (url.startsWith(origins.api)) return serveBackend(scenario, origins, method, url.slice(origins.api.length))
  throw new Error(`parity: unexpected outbound request ${method} ${url}`)
}

// ---------------------------------------------------------------- model

async function serveModel(scenario, seq, method, body) {
  if (method !== 'POST') return json({ error: { message: 'mock provider: POST only' } }, 405)
  // A steer reaches the model only if the run drained it; looking for it in the
  // request the model is about to read is the only proof that it did.
  for (const reply of scenario.replies || []) {
    if (reply.steer && body.includes(reply.steer.content)) steerHits.push(seq)
  }
  const reply = nextReply(scenario, 'model')
  if (!reply) {
    // A turn that asks for one completion more than the scenario declared is the
    // scenario being wrong, not the Worker: fail loudly instead of hanging.
    return json({ error: { message: 'parity: scenario ran out of model replies' } }, 500)
  }
  // A steer is accepted mid-turn, which is what "steered" means here: the model
  // is already being asked, intake is open, and the item is drained at the next
  // loop boundary. Doing it from the provider seat is what makes it deterministic.
  if (reply.steer) await acceptSteer(scenario, reply.steer)
  return new Response(completion(reply), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

async function acceptSteer(scenario, steer) {
  const wake = scenario.wake || {}
  const namespace = config.env.WORKSPACE_AGENT
  const name = `w:${wake.workspace_id}:a:${wake.agent_id}`
  const result = await namespace.getByName(name).acceptSteer({
    workspace_id: wake.workspace_id,
    agent_id: wake.agent_id,
    conversation_id: wake.conversation_id,
    run_id: wake.run_id,
    client_message_id: steer.client_message_id,
    content: steer.content,
  })
  if (result && result.accepted === false) {
    throw new Error(`parity: the steer was refused (${result.error})`)
  }
}

/** One OpenAI chat-completions SSE body: text, tool calls, or both. */
function completion(reply) {
  const frames = []
  if (reply.text) frames.push({ choices: [{ delta: { content: reply.text } }] })
  const calls = reply.tool_calls || []
  if (calls.length) {
    frames.push({
      choices: [{
        delta: {
          tool_calls: calls.map((call, index) => ({ index, id: call.id, function: { name: call.name, arguments: '' } })),
        },
      }],
    })
    for (const [index, call] of calls.entries()) {
      frames.push({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: JSON.stringify(call.args || {}) } }] } }] })
    }
  }
  return sse(frames)
}

function sse(frames) {
  return `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`
}

// ---------------------------------------------------------------- MCP

function serveMcp(scenario, body) {
  const payload = body ? JSON.parse(body) : {}
  if (payload.method === 'initialize') {
    return json({ jsonrpc: '2.0', id: payload.id, result: { protocolVersion: '2025-03-26', capabilities: {} } })
  }
  if (payload.method === 'notifications/initialized') return new Response(null, { status: 202 })
  if (payload.method === 'tools/list') {
    const reply = nextReply(scenario, 'mcp_tools') || { tools: [] }
    return json({ jsonrpc: '2.0', id: payload.id, result: { tools: reply.tools || [] } })
  }
  if (payload.method === 'tools/call') {
    const reply = nextReply(scenario, 'tool')
    if (!reply) {
      return json({ jsonrpc: '2.0', id: payload.id, error: { message: 'parity: scenario ran out of tool replies' } })
    }
    if (reply.error) return json({ jsonrpc: '2.0', id: payload.id, error: { message: reply.error } })
    const name = String(payload.params?.name || '')
    return json({ jsonrpc: '2.0', id: payload.id, result: { content: [{ type: 'text', text: String(reply.result ?? name) }] } })
  }
  return json({ jsonrpc: '2.0', id: payload.id, error: { message: `parity: unknown MCP method ${payload.method}` } })
}

// ---------------------------------------------------------------- backend

function serveBackend(scenario, origins, method, path) {
  if (path.startsWith('/api/v1/agent-runtime/worker/heartbeat')) {
    return json({ data: { workspace_id: scenario.wake.workspace_id, last_heartbeat_at: new Date().toISOString() } })
  }
  if (path.startsWith('/api/v1/agent-runtime/worker/handshake')) {
    return json({ data: { workspace_id: scenario.wake.workspace_id } })
  }
  if (path.startsWith('/api/v1/agent-runtime/worker/deployment/config')) {
    return json({ data: { workspace_id: scenario.wake.workspace_id, agents: [] } })
  }
  if (path.startsWith('/api/v1/agent-runtime/worker/inbox')) return json({ data: [] })
  if (/\/inbox\/\d+\/claim$/.test(path)) {
    const reply = nextReply(scenario, 'claim')
    if (!reply) return json({ error: 'parity: scenario declares no claim' }, 404)
    return json({ data: reply.claim })
  }
  if (path.endsWith('/mcp-token')) {
    return json({ data: { access_token: 'mcp-test-token', mcp_url: origins.mcp } })
  }
  if (path.endsWith('/events')) {
    const reply = nextReply(scenario, 'events') || { accepted: 0 }
    return json({ data: { accepted: reply.accepted ?? 0, ...(reply.cancel ? { cancel: true } : {}) } })
  }
  if (method === 'POST' && /\/runs\/[^/]+\/tools\/[A-Za-z0-9_]+$/.test(path)) {
    const reply = nextReply(scenario, 'paid_tool') || { answer: 'ok' }
    return json({ data: { answer: reply.answer ?? 'ok' } })
  }
  if (method === 'POST' && /\/runs\/[^/]+\/title$/.test(path)) {
    return json({ data: { title: 'Device check' } })
  }
  if (method === 'PATCH' && path.startsWith('/api/v1/agent-runtime/worker/agents/')) {
    const reply = nextReply(scenario, 'finalize') || {}
    return json({ data: { status: reply.status || 'completed' } })
  }
  return json({ error: 'parity: unexpected backend request', path }, 404)
}

// ---------------------------------------------------------------- helpers

/** The next declared reply of one kind, in declaration order. */
function nextReply(scenario, step) {
  const used = cursor[step] || 0
  const matching = (scenario.replies || []).filter((reply) => reply.step === step)
  cursor[step] = used + 1
  return matching[used]
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function bodyText(body) {
  if (body === undefined || body === null) return ''
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  return String(body)
}

function headersObject(headers) {
  if (!headers) return {}
  if (typeof headers.entries === 'function') return Object.fromEntries([...headers.entries()].map(([k, v]) => [k.toLowerCase(), String(v)]))
  if (Array.isArray(headers)) return Object.fromEntries(headers.map(([k, v]) => [String(k).toLowerCase(), String(v)]))
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]))
}
