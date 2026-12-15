/**
 * The runtime half of `contracts/runtime-contract.json`.
 *
 * Three repos agree on the same stream event types, payload fields and run
 * error codes, and nothing checked them together: `thinking.delta` and `usage`
 * shipped from this repo and the backend rejected them as "unsupported event
 * type". This test pins the runtime's own side of that contract from both
 * directions:
 *
 *   1. statically — every event type and reportable error code the source can
 *      emit must be declared in the contract, and every event the contract says
 *      this runtime emits must exist in the source (a stale contract entry is a
 *      contract that no longer describes anyone);
 *   2. through the harness — a real turn (both engines) is captured as the
 *      backend receives it, so a payload field renamed in one engine and not the
 *      other fails here rather than in a dashboard that silently draws nothing.
 *
 * The sibling repos run the other two halves; the contract is the only shared
 * file, so it has to be checked in the repo that owns it.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  completionReasoningText,
  completionText,
  completionToolCalls,
  installMockBackend,
  runWake,
} from './support/worker-harness.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '../../..')
const contractPath = path.join(repoRoot, 'contracts', 'runtime-contract.json')
const srcDir = path.join(repoRoot, 'packages', 'worker-cf', 'src')

interface ContractEvent {
  content: 'empty' | 'text' | 'json'
  fields: string[]
  terminal: boolean
  emitted_by: string[]
}

interface Contract {
  version: number
  stream_events: Record<string, ContractEvent>
  run_error_codes: Record<string, { reported_by: string }>
  runtime_to_backend: Array<{ method: string, path: string, error_codes: string[] }>
  backend_to_runtime: Array<{ method: string, path: string, error_codes: string[] }>
}

async function readContract(): Promise<Contract> {
  const raw = await readFile(contractPath, 'utf8')
  return JSON.parse(raw) as Contract
}

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...(await sourceFiles(full)))
    else if (entry.name.endsWith('.ts')) files.push(full)
  }
  return files
}

/**
 * The event types the source can put on the wire. `pushAndFlush` carries the
 * whole-event types; `pushStreamed` is the one both delta helpers go through, so
 * reading these two call sites is reading every emit.
 */
async function emittedEventTypes(): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>()
  for (const file of await sourceFiles(srcDir)) {
    const source = await readFile(file, 'utf8')
    for (const match of source.matchAll(/push(?:AndFlush|Streamed)\(\s*['"]([a-z][a-z._]*)['"]/g)) {
      const type = match[1]!
      const at = found.get(type) || []
      at.push(path.relative(repoRoot, file))
      found.set(type, at)
    }
  }
  return found
}

/** `export const SUBREQUEST_BUDGET_ERROR_CODE = 'SUBREQUEST_BUDGET'` and friends. */
async function codeConstants(): Promise<Map<string, string>> {
  const constants = new Map<string, string>()
  for (const file of await sourceFiles(srcDir)) {
    const source = await readFile(file, 'utf8')
    for (const match of source.matchAll(/export const ([A-Z][A-Z0-9_]*) = '([A-Z][A-Z0-9_]*)'/g)) {
      constants.set(match[1]!, match[2]!)
    }
  }
  return constants
}

/**
 * Every error code that can end up in a terminal run report: the third argument
 * of an `ApiError` (the code the report copies), and every literal or constant
 * assigned to `error_code`. Codes that only shape an HTTP refusal for the
 * backend's own routes are not reports and are not collected here.
 */
async function reportableErrorCodes(): Promise<Set<string>> {
  const constants = await codeConstants()
  const codes = new Set<string>()
  for (const file of await sourceFiles(srcDir)) {
    const source = await readFile(file, 'utf8')
    for (const match of source.matchAll(/new ApiError\s*\(([\s\S]{0,300}?)\)/g)) {
      for (const code of match[1]!.matchAll(/['"]([A-Z][A-Z0-9_]{2,})['"]/g)) codes.add(code[1]!)
    }
    for (const match of source.matchAll(/error_code:\s*(?:'([A-Z][A-Z0-9_]*)'|([A-Za-z_][A-Za-z0-9_]*))/g)) {
      const literal = match[1] || constants.get(match[2]!)
      if (literal) codes.add(literal)
    }
  }
  return codes
}

test('the contract is readable and declares a version', async () => {
  const contract = await readContract()
  assert.equal(typeof contract.version, 'number')
  assert.ok(Object.keys(contract.stream_events).length > 0, 'the contract lists stream events')
})

test('every event type the runtime emits is in the contract', async () => {
  const contract = await readContract()
  const emitted = await emittedEventTypes()
  assert.ok(emitted.size > 0, 'the scan found the emit sites')

  const missing = [...emitted.keys()].filter((type) => !(type in contract.stream_events))
  assert.deepEqual(
    missing,
    [],
    [
      'these event types are emitted but absent from contracts/runtime-contract.json:',
      ...missing.map((type) => `  ${type} (${emitted.get(type)!.join(', ')})`),
      'a type the backend does not know is rejected wholesale, taking the whole batch with it.',
    ].join('\n'),
  )

  for (const [type, files] of emitted) {
    assert.ok(
      contract.stream_events[type]!.emitted_by.includes('runtime'),
      `${type} is emitted (${files.join(', ')}) but the contract says only ${contract.stream_events[type]!.emitted_by.join('/')} emits it`,
    )
  }
})

test('every event the contract attributes to the runtime is actually emitted', async () => {
  const contract = await readContract()
  const emitted = await emittedEventTypes()
  const stale = Object.entries(contract.stream_events)
    .filter(([, event]) => event.emitted_by.includes('runtime'))
    .map(([type]) => type)
    .filter((type) => !emitted.has(type))
  assert.deepEqual(stale, [], 'the contract promises these runtime events but no source emits them; drop them or implement them')
})

test('every error code a runtime report can carry is in the contract', async () => {
  const contract = await readContract()
  const codes = await reportableErrorCodes()
  assert.ok(codes.size > 0, 'the scan found reportable codes')

  const missing = [...codes].filter((code) => !(code in contract.run_error_codes))
  assert.deepEqual(
    missing,
    [],
    [
      'these run error codes can reach a run report but are not in contracts/runtime-contract.json:',
      `  ${missing.join(', ')}`,
      'the backend and dashboard both key their explanation on this code, so an undeclared one reaches the owner as a generic failure.',
    ].join('\n'),
  )

  for (const code of codes) {
    assert.ok(
      contract.run_error_codes[code]!.reported_by === 'runtime' || contract.run_error_codes[code]!.reported_by === 'both',
      `${code} is reported by the runtime but the contract attributes it to ${contract.run_error_codes[code]!.reported_by}`,
    )
  }
})

test('the contract declares the runtime -> backend endpoints the runtime calls', async () => {
  // The runtime builds its paths from a handful of template literals; the
  // contract is the readable list of what those paths mean, so a new call site
  // should arrive with its line in the contract too.
  const contract = await readContract()
  const declared = new Set(contract.runtime_to_backend.map((entry) => entry.path))
  const required = [
    '/agents/{agent_id}/inbox/{message_id}/claim',
    '/agents/{agent_id}/runs/{run_id}/events',
    '/agents/{agent_id}/runs/{run_id}',
    '/agents/{agent_id}/mcp-token',
    '/agents/{agent_id}/runs/{run_id}/title',
    '/agents/{agent_id}/scheduled-runs',
    '/agents/{agent_id}/schedules',
    '/agents/{agent_id}/runtime-binding',
  ]
  assert.deepEqual(required.filter((entry) => !declared.has(entry)), [], 'every runtime -> backend call is declared')
  for (const entry of contract.runtime_to_backend) {
    assert.ok(entry.method === 'GET' || entry.method === 'POST' || entry.method === 'PATCH', `${entry.path} has a method`)
    assert.ok(Array.isArray(entry.error_codes), `${entry.path} names the error codes it can answer`)
  }
})

test('the contract declares every route the backend can call on the runtime', async () => {
  const contract = await readContract()
  const routes = contract.backend_to_runtime
  const declared = new Set(routes.map((entry) => entry.path))
  assert.deepEqual(
    ['/v1/wake', '/v1/steer', '/v1/schedules', '/v1/chat-storage'].filter((route) => !declared.has(route)),
    [],
    'the backend calls exactly these ingress routes',
  )
  // A route without its refusal codes is the shape of the wizard bug: the
  // dashboard had nothing to render because nobody had listed what could fail.
  for (const route of routes) {
    assert.ok(route.error_codes.length > 0, `${route.path} lists its error codes`)
  }
})

/**
 * The harness records the events the Worker actually posted and the terminal
 * report it sent, so the payload shapes the contract promises are checked on the
 * wire instead of on the source that writes them.
 */
async function captureTurn(engine: 'pi' | 'builtin'): Promise<{
  events: Array<{ type: string, content: string }>
  report: Record<string, unknown>
}> {
  const mock = installMockBackend({
    engine,
    completions: [
      completionToolCalls([{ id: 'call_1', name: 'list_devices', args: { limit: 5 } }]),
      completionReasoningText('Read the device list first.', 'One device.', { prompt: 40, completion: 8 }),
    ],
    claimUsage: { prompt: 40, completion: 8 },
  })
  try {
    await runWake(mock.env)
    const report = mock.patches.at(-1)?.body || {}
    return { events: mock.events, report }
  } finally {
    mock.restore()
  }
}

function assertDeclaredFields(type: string, event: ContractEvent, content: string): void {
  const payload = JSON.parse(content) as Record<string, unknown>
  const declared = new Set(event.fields)
  const extra = Object.keys(payload).filter((key) => !declared.has(key))
  assert.deepEqual(extra, [], `${type} carries fields the contract does not declare: ${extra.join(', ')}`)
  const absent = event.fields.filter((field) => !(field in payload))
  // `tool.result` is the one event whose fields are alternatives: one of
  // summary/error, never both.
  const required = type === 'tool.result' ? [] : event.fields
  assert.deepEqual(absent.filter((field) => required.includes(field)), [], `${type} is missing a declared field`)
}

for (const engine of ['pi', 'builtin'] as const) {
  test(`${engine}: the turn's own events match their contract shape`, async () => {
    const contract = await readContract()
    const { events, report } = await captureTurn(engine)
    assert.ok(events.length > 0, `${engine}: the harness captured the posted events`)

    for (const event of events) {
      const declared = contract.stream_events[event.type]
      assert.ok(declared, `${engine}: ${event.type} is not in the contract, so the backend rejects the whole batch`)
      if (declared.content === 'json') assertDeclaredFields(event.type, declared, event.content)
      if (declared.content === 'empty') assert.equal(event.content, '', `${engine}: ${event.type} carries no content`)
      if (declared.terminal) {
        assert.ok(
          event.type === 'message.final' || event.type === 'error',
          `${engine}: ${event.type} is the terminal event of this turn`,
        )
      }
    }

    const terminal = events.filter((event) => contract.stream_events[event.type]?.terminal)
    assert.equal(terminal.length, 1, `${engine}: one terminal event closes the turn`)

    const code = typeof report.error_code === 'string' ? report.error_code : ''
    if (code) {
      assert.ok(contract.run_error_codes[code], `${engine}: the report's ${code} is in the contract`)
    }
    assert.ok(
      report.status === 'succeeded' || report.status === 'failed',
      `${engine}: the report carries the contract's status vocabulary`,
    )
  })
}

test('a failed turn reports a code the contract declares', async () => {
  // The model provider refusing the key is the cheapest real failure: it goes
  // through the same report path a budget cut or a worker fault does.
  const mock = installMockBackend({ completions: [completionText('unused')], modelStatus: 401 })
  try {
    await runWake(mock.env)
    const report = mock.patches.at(-1)?.body || {}
    assert.equal(report.status, 'failed')
    const contract = await readContract()
    assert.ok(
      contract.run_error_codes[String(report.error_code)],
      `a failed turn reported ${String(report.error_code)}, which the contract does not declare`,
    )
    const errorEvent = mock.events.find((event) => event.type === 'error')
    assert.ok(errorEvent, 'the streaming reader also learns the turn failed')
  } finally {
    mock.restore()
  }
})
