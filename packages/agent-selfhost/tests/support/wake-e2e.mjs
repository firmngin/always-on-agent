/**
 * End-to-end wake against the REAL self-host entrypoint.
 *
 *   node packages/agent-selfhost/tests/support/wake-e2e.mjs
 *
 * What runs here (nothing is mocked inside the runtime):
 *   - `src/main.ts` is spawned exactly as an operator runs it, from a temp
 *     DATA_DIR, with fake WORKER_TOKEN / URL_SERVICES / MODEL_PROVIDER /
 *     PROVIDER_MODEL_API_KEY,
 *   - a local HTTPS server plays BOTH sides the runtime talks to: the Firmngin
 *     backend (claim + report) and the model provider (SSE chat completions). It
 *     is self-signed, so the child runs with NODE_TLS_REJECT_UNAUTHORIZED=0: the
 *     only fake here is the network peer, not the runtime,
 *   - `POST /v1/wake` is signed the way the backend signs it (mirroring
 *     `packages/worker-cf/tests/chat-storage.test.ts`),
 *   - the provider is scripted to call `recall_thread` first, so the turn writes
 *     a real run-journal entry through the object before it answers.
 *
 * The script prints what each checkpoint saw and exits non-zero when one is
 * missing. It is a driver, not a test: `npm test` globs `tests/*.test.ts`.
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const REPO_ROOT = join(PACKAGE_ROOT, '..', '..')

// The deployment's fake credentials. The token is only a Bearer to the stub
// backend and the seed of the wake signing key.
const WORKER_TOKEN = 'fng_aow_selfhost_e2e_token_0123456789abcdef'
const MODEL_API_KEY = 'sk-selfhost-e2e-model-key'
const MODEL_PROVIDER = 'openai-compatible'
const WAKE_SIGNING_KEY_DOMAIN = 'firmngin/data-agent/wake-signing-key/v1'

const WORKSPACE_ID = randomUUID()
const DEPLOYMENT_ID = randomUUID()
const AGENT_ID = randomUUID()
const CONVERSATION_ID = randomUUID()
const RUN_ID = randomUUID()
const MESSAGE_ID = 4242

const interest = []
function note(label, value) {
  interest.push({ label, value })
  console.log(`\n== ${label} ==\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`)
}

function die(message) {
  console.error(`\nE2E FAILED: ${message}`)
  process.exitCode = 1
}

function hex(buffer) {
  return Buffer.from(buffer).toString('hex')
}

/** `deriveWakeSigningKey` (worker-cf/src/runtime/wake-auth.ts), verifiable. */
function signingKey(token) {
  return createHmac('sha256', token).update(WAKE_SIGNING_KEY_DOMAIN).digest('hex')
}

/** The headers the backend puts on a wake (see tests/chat-storage.test.ts). */
function signedWake(body) {
  const path = '/v1/wake'
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonce = randomUUID().replace(/-/g, '')
  const bodyHash = hex(createHash('sha256').update(body).digest())
  const canonical = ['POST', path, timestamp, nonce, bodyHash, DEPLOYMENT_ID, WORKSPACE_ID].join('\n')
  const signature = hex(createHmac('sha256', signingKey(WORKER_TOKEN)).update(canonical).digest())
  return {
    'content-type': 'application/json',
    'x-firmngin-timestamp': timestamp,
    'x-firmngin-nonce': nonce,
    'x-firmngin-deployment-id': DEPLOYMENT_ID,
    'x-firmngin-workspace-id': WORKSPACE_ID,
    'x-firmngin-body-sha256': bodyHash,
    'x-firmngin-signature': `v1=${signature}`,
  }
}

function claim() {
  return {
    message: { id: MESSAGE_ID, content: 'What temperature was the vending machine at?', created_at: new Date().toISOString() },
    run_id: RUN_ID,
    conversation_id: CONVERSATION_ID,
    history: [{ role: 'user', content: 'What temperature was the vending machine at?', id: 4241 }],
    lane: 'interactive',
    task_prompt: 'Answer the owner in one sentence.',
    platform_prompt: 'You are a test agent.',
    agent_name: 'E2E Agent',
    model: 'e2e-model',
    provider: MODEL_PROVIDER,
    config_revision: 1,
  }
}

function sseChunk(delta, finish = null) {
  return { id: 'chatcmpl-e2e', object: 'chat.completion.chunk', created: 0, model: 'e2e-model', choices: [{ index: 0, delta, finish_reason: finish }] }
}

/** What the stub saw, in order: this is the evidence of each checkpoint. */
const seen = { paired: false, claim: null, reports: [], providerRequests: [], other: [] }

function startStub(key, cert) {
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const url = new URL(request.url || '/', 'https://stub')
      const path = url.pathname
      if (request.method === 'POST' && path.endsWith('/worker/handshake')) {
        const registration = JSON.parse(raw)
        seen.paired = registration.wake_url === 'https://selfhost.example.test/v1/wake' && Boolean(registration.wake_secret)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: { status: 'connected' } }))
        return
      }

      if (request.method === 'POST' && path.endsWith(`/inbox/${MESSAGE_ID}/claim`)) {
        seen.claim = { path, headers: { authorization: request.headers.authorization, claim_token: request.headers['x-claim-token'] } }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: claim() }))
        return
      }
      if (request.method === 'PATCH' && path.endsWith(`/runs/${RUN_ID}`)) {
        seen.reports.push({ path, body: JSON.parse(raw || '{}') })
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: true }))
        return
      }
      if (request.method === 'POST' && path === '/v1/chat/completions') {
        const body = JSON.parse(raw || '{}')
        const offered = (body.tools || []).map((tool) => tool.function?.name)
        seen.providerRequests.push({ model: body.model, stream: body.stream, tools: offered, messages: body.messages?.length })
        response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
        const alreadyCalled = seen.providerRequests.some((entry) => entry.answeredWithToolCall)
        if (offered.includes('recall_thread') && !alreadyCalled) {
          seen.providerRequests[seen.providerRequests.length - 1].answeredWithToolCall = true
          response.write(`data: ${JSON.stringify(sseChunk({ tool_calls: [{ index: 0, id: 'call_e2e_1', type: 'function', function: { name: 'recall_thread', arguments: '{"words":"vending temperature"}' } }] }))}\n\n`)
          response.write(`data: ${JSON.stringify(sseChunk({}, 'tool_calls'))}\n\n`)
        } else {
          response.write(`data: ${JSON.stringify(sseChunk({ content: 'The vending machine was at 4 °C.' }))}\n\n`)
          response.write(`data: ${JSON.stringify(sseChunk({}, 'stop'))}\n\n`)
        }
        response.end('data: [DONE]\n\n')
        return
      }
      seen.other.push({ method: request.method, path, body: raw.slice(0, 200) })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true }))
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

function freePort() {
  // A port nothing is listening on: bind, read, release.
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
  })
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-selfhost-e2e-'))
  const dataDir = join(workDir, 'data')
  const keyPath = join(workDir, 'stub-key.pem')
  const certPath = join(workDir, 'stub-cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=127.0.0.1',
  ], { stdio: 'ignore' })

  const { server, port } = await startStub(keyPath, certPath)
  const stubUrl = `https://127.0.0.1:${port}`
  const appPort = await freePort()

  const child = spawn(process.execPath, ['--experimental-transform-types', join(PACKAGE_ROOT, 'src', 'main.ts')], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: String(appPort),
      WORKER_TOKEN,
      PROVIDER_MODEL_API_KEY: MODEL_API_KEY,
      MODEL_PROVIDER,
      MODEL_BASE_URL: `${stubUrl}/v1`,
      URL_SERVICES: stubUrl,
      WORKER_BASE_URL: 'https://selfhost.example.test',
      // The stub provider's certificate is self-signed; the peer is the only fake.
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const childLog = []
  const onLine = (chunk) => {
    const text = String(chunk)
    childLog.push(text)
    process.stdout.write(`  | ${text}`)
  }
  child.stdout.on('data', onLine)
  child.stderr.on('data', onLine)

  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  try {
    await waitFor(() => childLog.join('').includes('listening on'), 15_000, 'the server never logged "listening on"')

    await waitFor(() => seen.paired, 10_000, 'server did not pair automatically before the first wake')
    const body = JSON.stringify({
      event_id: randomUUID(),
      deployment_id: DEPLOYMENT_ID,
      workspace_id: WORKSPACE_ID,
      agent_id: AGENT_ID,
      run_id: RUN_ID,
      message_id: MESSAGE_ID,
      lane: 'interactive',
    })
    const response = await fetch(`http://127.0.0.1:${appPort}/v1/wake`, { method: 'POST', headers: signedWake(body), body })
    const streamed = await response.text()
    note('POST /v1/wake', `status: ${response.status}\ncontent-type: ${response.headers.get('content-type')}\nbody:\n${streamed}`)
    if (response.status !== 200) die(`the wake answered ${response.status}`)

    // Let the turn's tail (report, wake completion) land before shutdown.
    await waitFor(() => seen.reports.length > 0, 10_000, 'the turn never reported its terminal state')
    note('run claimed by the stub backend', seen.claim)
    note('model requests the stub provider saw', seen.providerRequests)
    note('terminal report the runtime PATCHed', seen.reports.map((entry) => ({ path: entry.path, status: entry.body?.status ?? entry.body?.outcome ?? null })))

    // The object's own storage: the journal fence, the wake gate and the steer
    // registration are durable rows, not memory.
    const dump = readObjectStorage(dataDir)
    note('object storage (journal fence / wake gate / steer inbox)', dump)

    const journalKeys = dump.keys.filter((key) => key.key.startsWith('run_journal'))
    if (!journalKeys.length) die('no run-journal key was written: the tool call was never fenced')

    if (!streamed.includes('"type":"accepted"')) die('the wake stream never emitted "accepted"')
    if (!streamed.includes('"type":"complete"')) die('the wake stream never emitted "complete"')
    if (!seen.claim) die('the run was never claimed')
    if (!seen.providerRequests.some((entry) => entry.answeredWithToolCall)) die('the tool call never reached the model')
  } finally {
    child.kill('SIGTERM')
    const outcome = await exited
    let lockReleased = false
    try {
      execFileSync(process.execPath, ['--experimental-transform-types', join(PACKAGE_ROOT, 'tests', 'support', 'lock-probe.mjs'), dataDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
      })
      lockReleased = true
    } catch {
      lockReleased = false
    }
    note('SIGTERM shutdown', { exit_code: outcome.code, signal: outcome.signal, lock_released: lockReleased })
    if (outcome.code !== 0) die(`SIGTERM exited ${outcome.code}`)
    if (!lockReleased) die('the instance lock was not released')
    if (!childLog.join('').includes('SIGTERM received: draining')) die('the drain line was never logged')
    server.close()
    rmSync(workDir, { recursive: true, force: true })
  }

  console.log(`\nE2E OK: ${interest.length} checkpoints recorded`)
}

/**
 * Reads the object storage and the schedule table straight out of the SQLite
 * file, with the flag `node:sqlite` needs. The server has exited by now, so this
 * is a read of a closed database.
 */
function readObjectStorage(dataDir) {
  const script = `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(process.argv[1])
    const keys = db.prepare('SELECT object_name, key FROM object_storage ORDER BY key').all()
    const schedules = db.prepare('SELECT callback, type, payload FROM cf_agents_schedules').all()
    console.log(JSON.stringify({ keys, schedules }, null, 2))
  `
  const raw = execFileSync(process.execPath, ['--experimental-sqlite', '-e', script, join(dataDir, 'chat.sqlite')], { encoding: 'utf8' })
  return JSON.parse(raw)
}

function waitFor(predicate, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() > deadline) return reject(new Error(message))
      setTimeout(tick, 25)
    }
    tick()
  })
}

await main().catch((error) => {
  die(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
