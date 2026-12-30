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
/** How many replies of each kind were served, `when`-matched ones included. */
const consumed = Object.create(null)
/** Model requests whose body carried an accepted steer: the proof it was drained. */
const steerHits = []
/** Highest event seq the backend has accepted, per run: the real backend's dedupe. */
const lastEventSeq = new Map()
/**
 * What the real inbox answered to a steer posted outside a model request, by kind.
 * Used for the timing case: a steer that arrives once the turn has no boundary
 * left must be refused, so the relay can queue it as its own turn.
 */
const steerVerdicts = []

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

/** The inbox's verdict on each late steer, in arrival order. */
export function steerRefusals() {
  return steerVerdicts.map((entry) => ({ ...entry }))
}

export function resetRecords() {
  records.length = 0
  seq = 0
  steerHits.length = 0
  steerVerdicts.length = 0
  lastEventSeq.clear()
  for (const key of Object.keys(cursor)) delete cursor[key]
  for (const key of Object.keys(consumed)) delete consumed[key]
  for (const reply of (config?.scenario?.replies || [])) delete reply.__served
}

async function parityFetch(input, init = {}) {
  if (!config) throw new Error('parity: configure(env) must run before the Worker makes a request')
  const { scenario, origins } = config
  const url = typeof input === 'string' ? input : String(input?.url || input)
  const method = String(init?.method || input?.method || 'GET').toUpperCase()
  const body = bodyText(init?.body)
  const headers = headersObject(init?.headers || input?.headers)
  records.push({ seq: ++seq, method, url, headers, body })

  if (url.startsWith(origins.model)) return serveModel(scenario, seq, method, body, url)
  if (origins.traces && url.startsWith(origins.traces)) return json({})
  if (url.startsWith(origins.mcp)) return serveMcp(scenario, body)
  if (url.startsWith(origins.api)) return await serveBackend(scenario, origins, method, url.slice(origins.api.length), body)
  throw new Error(`parity: unexpected outbound request ${method} ${url}`)
}

// ---------------------------------------------------------------- model

async function serveModel(scenario, seq, method, body, url) {
  if (method !== 'POST') return json({ error: { message: 'mock provider: POST only' } }, 405)
  // OpenRouter's Responses API (web_search / web_fetch server tools): a nested
  // provider call answered directly, never consuming a declared model reply.
  if (url.endsWith('/responses')) {
    return json({
      output: [{
        type: 'message',
        content: [{ type: 'output_text', text: String(scenario.web_response || 'Grounded answer from the web.') }],
      }],
    })
  }
  // A steer reaches the model only if the run drained it; looking for it in the
  // request the model is about to read is the only proof that it did.
  for (const reply of scenario.replies || []) {
    for (const steer of steersOf(reply)) {
      if (body.includes(steer.content)) steerHits.push(seq)
    }
  }
  // Matched on the body alone: a child's request is found by the task it carries.
  // Name my thread, asked by the runtime before or during the turn: a scenario
  // that declares `title` replies keeps them off the turn's own script, so a turn
  // with several model calls (two sub-agents) is deterministic even though the
  // naming request may arrive between them.
  if (body.includes('You name chat threads')) {
    const titles = (scenario.replies || []).filter((entry) => entry.step === 'title')
    if (titles.length) {
      const title = nextReply(scenario, 'title')
      return new Response(completion(title || { text: 'Thread' }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
  }
  // Matched on the body alone: a child's request is found by the task it carries.
  const reply = nextReply(scenario, 'model', { body })
  if (!reply) {
    // A turn that asks for one completion more than the scenario declared is the
    // scenario being wrong, not the Worker: fail loudly instead of hanging.
    return json({ error: { message: 'parity: scenario ran out of model replies' } }, 500)
  }
  // A steer is accepted mid-turn, which is what "steered" means here: the model
  // is already being asked, intake is open, and the item is drained at the next
  // loop boundary. Doing it from the provider seat is what makes it deterministic.
  for (const steer of steersOf(reply)) await acceptSteer(scenario, steer)
  return new Response(completion(reply), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/**
 * The steers one reply declares: `steer` for the single case, `steers` for a
 * pair the inbox has to hold and release one boundary at a time.
 */
function steersOf(reply) {
  return [...(reply.steer ? [reply.steer] : []), ...(reply.steers || [])]
}

async function acceptSteer(scenario, steer, { strict = true } = {}) {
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
    if (!strict) return steerVerdicts.push({ accepted: false, error: result.error })
    throw new Error(`parity: the steer was refused (${result.error})`)
  }
  steerVerdicts.push({ accepted: true })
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
    const reply = nextReply(scenario, 'tool', { url: String(payload.params?.name || ''), body })
    if (!reply) {
      return json({ jsonrpc: '2.0', id: payload.id, error: { message: 'parity: scenario ran out of tool replies' } })
    }
    if (reply.error) return json({ jsonrpc: '2.0', id: payload.id, error: { message: reply.error } })
    const name = String(payload.params?.name || '')
    const content = [{ type: 'text', text: String(reply.result ?? name) }]
    if (reply.image?.base64) {
      content.push({ type: 'image', data: String(reply.image.base64), mimeType: String(reply.image.mime_type || 'image/png') })
    }
    return json({ jsonrpc: '2.0', id: payload.id, result: { content } })
  }
  return json({ jsonrpc: '2.0', id: payload.id, error: { message: `parity: unknown MCP method ${payload.method}` } })
}

// ---------------------------------------------------------------- backend

async function serveBackend(scenario, origins, method, path, body) {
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
    const reply = nextReply(scenario, 'claim', { url: path })
    if (!reply) return json({ error: 'parity: scenario declares no claim' }, 404)
    return json({ data: reply.claim })
  }
  if (method === 'GET' && /\/agents\/[^/]+\/schedules$/.test(path)) {
    return json({ data: scenario.schedules || [] })
  }
  if (method === 'POST' && /\/agents\/[^/]+\/scheduled-runs$/.test(path)) {
    return json({ data: { run_id: scenario.wake?.run_id || null, status: 'queued' } })
  }
  if (path.endsWith('/mcp-token')) {
    return json({ data: { access_token: 'mcp-test-token', mcp_url: origins.mcp } })
  }
  if (path.endsWith('/events')) {
    const reply = nextReply(scenario, 'events') || {}
    // The backend accepts events whose seq is above the run's last accepted seq
    // and reports how many it took: a retried approval.requested is answered
    // accepted: 0, which is what tells the runtime the owner approved.
    const parsed = JSON.parse(body || '{}')
    let accepted = 0
    for (const event of parsed.events || []) {
      const runId = String(event?.run_id || '')
      const last = lastEventSeq.get(runId) || 0
      if (typeof event?.seq === 'number' && event.seq <= last) continue
      accepted += 1
      if (typeof event?.seq === 'number') lastEventSeq.set(runId, Math.max(last, event.seq))
    }
    return json({ data: { accepted: reply.cancel ? 0 : accepted, ...(reply.cancel ? { cancel: true } : {}) } })
  }
  if (method === 'POST' && path.endsWith('/tools/delegate_task')) {
    const reply = nextReply(scenario, 'delegate')
    if (!reply) return json({ error: 'unexpected delegation' }, 400)
    return json({ data: {
      run_id: '44444444-2222-4333-8444-555555555555',
      agent_name: 'Device expert', status: 'succeeded', output: reply.result,
    } })
  }
  if (method === 'POST' && /\/runs\/[^/]+\/tools\/[A-Za-z0-9_]+$/.test(path)) {
    const reply = nextReply(scenario, 'paid_tool') || { answer: 'ok' }
    return json({ data: { answer: reply.answer ?? 'ok' } })
  }
  if (method === 'POST' && /\/runs\/[^/]+\/title$/.test(path)) {
    return json({ data: { title: 'Device check' } })
  }
  if (method === 'PATCH' && path.startsWith('/api/v1/agent-runtime/worker/agents/')) {
    const reply = nextReply(scenario, 'finalize', { url: path }) || {}
    // The terminal report is the turn's last act: the loop is over, so a steer
    // arriving now has no boundary left. `strict: false` records what the real
    // inbox answered instead of failing the scenario.
    for (const steer of steersOf(reply)) await acceptSteer(scenario, steer, { strict: false })
    return json({ data: { status: reply.status || 'completed' } })
  }
  return json({ error: 'parity: unexpected backend request', path }, 404)
}

// ---------------------------------------------------------------- helpers

/**
 * The next declared reply of one kind.
 *
 * Declaration order, except for a reply that declares `when`: a substring of the
 * request's URL or body. That is what keeps a scenario with two concurrent turns
 * (or two sub-agents) deterministic — each request gets the reply that was written
 * for it, whichever arrives first. A `when` reply is served at most once.
 */
function nextReply(scenario, step, context = {}) {
  const matching = (scenario.replies || []).filter((reply) => reply.step === step)
  const haystack = `${context.url || ''}\n${context.body || ''}`
  if (haystack.trim()) {
    const matched = matching.find((reply) => reply.when && !reply.__served && haystack.includes(reply.when))
    if (matched) {
      matched.__served = true
      consumed[step] = (consumed[step] || 0) + 1
      return matched
    }
  }
  const skip = new Set(matching.filter((reply) => reply.__served).map((reply) => matching.indexOf(reply)))
  let index = cursor[step] || 0
  while (skip.has(index)) index += 1
  cursor[step] = index + 1
  return matching[index]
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
