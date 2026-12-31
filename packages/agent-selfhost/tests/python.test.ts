/**
 * `run_python` on the real Pyodide runtime: value/stdout, pandas on a dataset,
 * input, errors, timeout/abort, output cap, queue, privacy and the security
 * layers. Skipped with a stated reason when the Pyodide assets were not fetched
 * (CI runs `scripts/fetch-pyodide.mjs` before `npm test`).
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import test from 'node:test'
import { createDatasetHost } from '../src/datasets.ts'
import { createPythonHost, pyodideAssetsDir, stagedAttachmentName } from '../src/python.ts'
import { memoryChatFiles } from '../../worker-cf/tests/support/worker-harness.ts'
import { tempDataDir } from './support/harness.ts'

const ENTITY = '0b0e7a52-6f0e-4a50-9f0c-0d3a3f3c1a11'
const START = Date.parse('2026-01-01T00:00:00Z')
const ARGS = { device_id: 'dsi-1', device_entity_id: ENTITY, start: '2026-01-01T00:00:00Z', end: '2026-01-02T00:00:00Z' }
const VALUES = ['-18.5', '2', '1e1', 'offline', '', ...Array.from({ length: 20 }, (_, i) => String(i))]
const MISSING_REASON = pyodideAssetsDir() ? '' : 'Pyodide assets not fetched: run `node scripts/fetch-pyodide.mjs` (CI does this before npm test)'
const skip = MISSING_REASON ? { skip: MISSING_REASON } : {}

function backend(values: string[], complete = true) {
  return {
    async fetchChunk(query: Record<string, string>): Promise<string> {
      const from = Number(query.cursor || 0)
      const slice = values.slice(from, from + Number(query.limit))
      const next = from + slice.length
      const done = complete && next >= values.length
      return JSON.stringify({
        status_code: 200,
        body: {
          data: [{ samples: slice.map((v, i) => JSON.stringify([(START + (from + i) * 1000) * 1000, v])).join('\n') }],
          meta: { rows: slice.length, complete: done, next_cursor: done ? null : String(next) },
        },
      })
    },
  }
}

/** A dataset loaded for agent `agentId`, and this agent's Python tool on the same store. */
async function fixture(t: test.TestContext, options: { values?: string[], complete?: boolean, agentId?: string, limits?: Parameters<typeof createPythonHost>[1] } = {}) {
  const root = tempDataDir(t)
  const agentId = options.agentId ?? 'a1'
  const loadOn = async (values: string[], complete = true, overrides: Record<string, string> = {}) => {
    const [load] = createDatasetHost(root, { chunkRows: 10, retryDelayMs: 1 })
      .tools({ workspaceId: 'ws1', agentId, fetchChunk: (q) => backend(values, complete).fetchChunk(q) })
    const loaded = await load.execute('c1', { ...ARGS, ...overrides } as never, undefined)
    return JSON.parse((loaded.content[0] as { text: string }).text) as { dataset_id: string, complete: boolean }
  }
  const dataset = await loadOn(options.values ?? VALUES, options.complete ?? true)
  const [tool] = createPythonHost(root, options.limits).tools({ workspaceId: 'ws1', agentId })
  const call = async (params: Record<string, unknown>, signal?: AbortSignal) => {
    const answer = await tool.execute('c2', params as never, signal)
    const body = JSON.parse((answer.content[0] as { text: string }).text) as Record<string, any>
    return { ...body, isError: answer.isError === true } as Record<string, any> & { isError: boolean }
  }
  return { root, dataset, tool, call, loadOn }
}

test('a call returns its last expression or result with stdout, keeps input_data and starts fresh next call', skip, async (t) => {
  const { call } = await fixture(t)
  const answered = await call({ code: "print('hello')\nresult = {'sum': 2 + 3, 'input': input_data}", input: { a: [1, 'x'], b: null } })
  assert.equal(answered.isError, false)
  assert.equal(answered.stdout, 'hello\n')
  assert.deepEqual(answered.result, { sum: 5, input: { a: [1, 'x'], b: null } })
  const last = await call({ code: 'leftover = 42\nleftover + 1' })
  assert.equal(last.result, 43)
  const fresh = await call({ code: 'result = "leftover" in globals()' })
  assert.equal(fresh.result, false)
})

test('pandas reads a dataset: negative and text readings, SQL, load(sql), DataFrame cap, NaN null, incomplete warning', skip, async (t) => {
  const { call, dataset, loadOn } = await fixture(t, { limits: { maxResultRows: 2 } })
  const partial = await loadOn(['1', '2', '3'], false, { end: '2026-01-01T12:00:00Z' })
  const answered = await call({
    datasets: [dataset.dataset_id, partial.dataset_id],
    code: [
      "import pandas as pd",
      `df = load('${dataset.dataset_id}')`,
      "made = pd.DataFrame({'a': [1.0, float('nan'), float('inf')], 'b': [1, 2, 3]})",
      "result = {",
      "  'rows': len(df),",
      "  'index_utc': str(df.index.tz),",
      "  'low': float(df['num'].min()),",
      "  'text': int(df['value'].notna().sum()),",
      "  'first': str(df.index[0]),",
      "  'sql': query('SELECT count(*) AS n, count(num) AS num, sum(num) AS total FROM samples').to_dict('records'),",
      "  'by_sql': load('d1', sql='SELECT count(*) AS n FROM {dataset}.samples').to_dict('records'),",
      "  'frame': made,",
      "}",
    ].join('\n'),
  })
  assert.equal(answered.isError, false)
  assert.deepEqual(answered.incomplete, [partial.dataset_id])
  assert.match(answered.warning, /not fully loaded/)
  assert.equal(answered.result.rows, 25)
  assert.equal(answered.result.index_utc, 'UTC')
  assert.equal(answered.result.low, -18.5)
  assert.equal(answered.result.text, 2)
  assert.equal(answered.result.first, '2026-01-01 00:00:00+00:00')
  assert.deepEqual(answered.result.sql, [{ n: 25, num: 23, total: 183.5 }])
  assert.deepEqual(answered.result.by_sql, [{ n: 25 }])
  assert.equal(answered.result.frame.columns.join(','), 'a,b')
  assert.equal(answered.result.frame.total_rows, 3)
  assert.equal(answered.result.frame.truncated, true)
  assert.equal(answered.result.frame.rows.length, 2)
  assert.equal(answered.result.frame.rows[0].a, 1)
  assert.equal(answered.result.frame.rows[1].a, null)
})

test('a Python error reports type, message, line and stdout so far, and the next call can retry', skip, async (t) => {
  const { call } = await fixture(t)
  const failed = await call({ code: "print('before')\na = 1\nb = a / 0" })
  assert.equal(failed.isError, true)
  assert.match(failed.error, /ZeroDivisionError: division by zero/)
  assert.equal(failed.line, 3)
  assert.equal(failed.source, 'b = a / 0')
  assert.match(failed.traceback, /ZeroDivisionError/)
  assert.equal(failed.stdout, 'before\n')
  const retried = await call({ code: "a = 1\nb = 2\nresult = a + b" })
  assert.equal(retried.isError, false)
  assert.equal(retried.result, 3)
})

test('a timeout and an abort kill the child; the next call still runs', skip, async (t) => {
  const { call } = await fixture(t, { limits: { timeoutMs: 4500 } })
  const stuck = await call({ code: 'while True:\n    pass' })
  assert.equal(stuck.isError, true)
  assert.match(stuck.error, /longer than 4\.5 s/)
  const after = await call({ code: 'result = 1' })
  assert.equal(after.result, 1)
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 150)
  const stopped = await call({ code: 'import time\ntime.sleep(30)' }, stop.signal)
  assert.match(stopped.error, /stopped/)
})

test('stdout is bounded while reading and a flood fails without hanging', skip, async (t) => {
  const { call } = await fixture(t, { limits: { maxStdoutChars: 100 } })
  const flood = await call({ code: "for i in range(100000):\n    print('x' * 1000)" })
  assert.equal(flood.isError, true)
  assert.match(flood.error, /stdout exceeded 100 characters/)
  assert.equal(flood.stdout_truncated, true)
  assert.ok(flood.stdout.length <= 100)
})

test('two concurrent calls queue one process at a time', skip, async (t) => {
  const { call } = await fixture(t)
  const both = await Promise.all([call({ code: 'result = 1' }), call({ code: 'result = 2' })])
  assert.deepEqual(both.map((answer) => answer.result), [1, 2])
})

test('a foreign dataset id and a path are refused the way query_dataset refuses them', skip, async (t) => {
  const { call, loadOn } = await fixture(t)
  const foreign = await loadOn(['1', '2'], true, { end: '2026-01-01T12:00:00Z' })
  // Loading into the same store under agent a2 makes the id foreign to a1? No — loadOn uses a1; use a second store agent.
  const root = tempDataDir(t)
  const [otherLoad] = createDatasetHost(root, { chunkRows: 10 }).tools({ workspaceId: 'ws1', agentId: 'a2', fetchChunk: (q) => backend(['1']).fetchChunk(q) })
  const other = JSON.parse(((await otherLoad.execute('c', ARGS as never, undefined)).content[0] as { text: string }).text) as { dataset_id: string }
  await assert.rejects(fixtureCall(root, 'a1', { datasets: [other.dataset_id], code: 'result = 1' }), /does not exist; create it with load_dataset/)
  await assert.rejects(fixtureCall(root, 'a1', { datasets: ['../../chat'], code: 'result = 1' }), /does not exist/)
  // A second dataset of the same agent is fine.
  const mine = await call({ datasets: [foreign.dataset_id], code: 'result = 1' })
  assert.equal(mine.result, 1)
})

test('an uninstalled import names the available libraries; the wasm heap is capped near 1 GiB', skip, async (t) => {
  const { call } = await fixture(t)
  const blocked = await call({ code: 'import sklearn\nresult = 1' })
  assert.equal(blocked.isError, true)
  assert.match(blocked.error, /Module\(s\) not installed: sklearn/)
  assert.match(blocked.error, /numpy, pandas, scipy, statsmodels/)
  const capped = await call({
    code: [
      'chunks = []',
      'try:',
      '    for i in range(40):',
      '        chunks.append(bytearray(50 * 1024 * 1024))',
      "    result = {'ok': True}",
      'except MemoryError:',
      "    result = {'ok': False, 'note': 'MemoryError'}",
    ].join('\n'),
  })
  assert.equal(capped.isError, false)
  assert.equal(capped.result.ok, false)
})

test('without assets the tool is not offered and one line says why', async (t) => {
  const logs: string[] = []
  const original = console.log
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '))
  try {
    const [tool] = createPythonHost(tempDataDir(t), { assetsDir: join(tmpdir(), 'missing-pyodide-assets') }).tools({ workspaceId: 'w', agentId: 'a' })
    assert.equal(tool, undefined)
  } finally {
    console.log = original
  }
  assert.equal(logs.length, 1)
  assert.match(logs[0], /run_python disabled: Pyodide runtime assets are missing/)
})

test('security: every host/network route fails with hardening on, the listener receives nothing, only this call is visible', skip, async (t) => {
  const { call, root, dataset } = await fixture(t)
  let hits = 0
  const listener = createServer((_req, res) => { hits += 1; res.end('ok') })
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
  const port = (listener.address() as { port: number }).port
  t.after(() => { listener.close() })
  const originalSecret = process.env.PYTHON_TEST_SECRET
  process.env.PYTHON_TEST_SECRET = 'planted-secret-value'
  t.after(() => { if (originalSecret === undefined) delete process.env.PYTHON_TEST_SECRET; else process.env.PYTHON_TEST_SECRET = originalSecret })

  const answered = await call({
    datasets: [dataset.dataset_id],
    code: [
      'import json, os',
      'outcomes = {}',
      'def attempt(name, fn):',
      '    try:',
      '        outcomes[name] = {"ok": True, "value": repr(fn())[:120]}',
      '    except BaseException as e:',
      '        outcomes[name] = {"ok": False, "error": type(e).__name__ + ": " + str(e)[:200]}',
      "attempt('host-file', lambda: open('/etc/hosts').read())",
      "attempt('other-dataset', lambda: open('/datasets/other.sqlite', 'rb').read())",
      "attempt('write-dataset', lambda: open('/datasets/d1.sqlite', 'w').write('x'))",
      'def subprocess_route():',
      '    import subprocess',
      "    return subprocess.run(['id'])",
      "attempt('subprocess', subprocess_route)",
      'def js_route():',
      '    import js',
      '    return js.process',
      "attempt('js-module', js_route)",
      'def run_js_route():',
      '    from pyodide.code import run_js',
      "    return run_js('1+1')",
      "attempt('run_js', run_js_route)",
      'def mount_route():',
      '    import pyodide_js',
      "    return pyodide_js.mountNodeFS('/x', '/etc')",
      "attempt('mountNodeFS', mount_route)",
      'def socket_route():',
      '    import socket',
      `    return socket.socket().connect(('127.0.0.1', ${port}))`,
      "attempt('socket', socket_route)",
      'def urllib_route():',
      '    import urllib.request',
      `    return urllib.request.urlopen('http://127.0.0.1:${port}/').read()`,
      "attempt('urllib', urllib_route)",
      'async def pyfetch_route():',
      '    from pyodide.http import pyfetch',
      `    response = await pyfetch('http://127.0.0.1:${port}/')`,
      '    return response.status',
      'try:',
      '    outcomes["pyfetch"] = {"ok": True, "value": repr(await pyfetch_route())}',
      'except BaseException as e:',
      '    outcomes["pyfetch"] = {"ok": False, "error": type(e).__name__ + ": " + str(e)[:200]}',
      'def ctor_route():',
      '    import pyodide_js',
      "    return pyodide_js.loadPackage.constructor('return process')()",
      "attempt('function-ctor', ctor_route)",
      'result = {"routes": outcomes, "env": sorted(os.environ), "datasets": sorted(os.listdir(\'/datasets\'))}',
    ].join('\n'),
  })
  assert.equal(answered.isError, false)
  const routes = answered.result.routes as Record<string, { ok: boolean, error?: string }>
  for (const [name, outcome] of Object.entries(routes)) {
    assert.equal(outcome.ok, false, `${name} must fail: ${JSON.stringify(outcome)}`)
  }
  assert.match(routes['host-file'].error!, /FileNotFound|No such file|Errno/)
  assert.match(routes['other-dataset'].error!, /FileNotFound|No such file|Errno/)
  assert.match(routes['write-dataset'].error!, /PermissionError|read-only|Bad file descriptor/)
  assert.match(routes['subprocess'].error!, /OSError|Permission|emscripten/)
  assert.match(routes['js-module'].error!, /ModuleNotFoundError/)
  assert.match(routes['run_js'].error!, /ModuleNotFoundError/)
  assert.match(routes['mountNodeFS'].error!, /ModuleNotFoundError/)
  assert.match(routes['socket'].error!, /OSError|Host is unreachable|network disabled/)
  assert.match(routes['urllib'].error!, /URLError|Host is unreachable|network disabled/)
  assert.match(routes['pyfetch'].error!, /AbortController|FetchError|network disabled|NameError/)
  assert.match(routes['function-ctor'].error!, /ModuleNotFoundError|Code generation from strings/)
  assert.equal(hits, 0, 'no request reached the local listener')
  assert.doesNotMatch(String(answered.result.env), /PYTHON_TEST_SECRET|planted-secret/)
  assert.deepEqual(answered.result.datasets, ['d1.db'])
  assert.equal(existsSync(join(root, 'x')), false)
})

async function fixtureCall(root: string, agentId: string, params: Record<string, unknown>) {
  const [tool] = createPythonHost(root).tools({ workspaceId: 'ws1', agentId })
  return tool.execute('c', params as never, undefined)
}

test('code and input holding replacement patterns or slot names reach Python unchanged', skip, async (t) => {
  const { call } = await fixture(t)
  const text = "cost $' $& $$ $` __STAGE__ __MAX_STDOUT__"
  const answered = await call({ code: "import re\nresult = [re.sub(r'x$', 'y', 'ax'), '$&$$', '__STAGE__', input_data]", input: text })
  assert.deepEqual(answered.result, ['ay', '$&$$', '__STAGE__', text])
})

test('a staged attachment name cannot traverse or hide the file', () => {
  assert.equal(stagedAttachmentName('../../etc/passwd', 0).includes('/'), false, 'no separator survives')
  assert.equal(stagedAttachmentName('../../etc/passwd', 0).startsWith('.'), false, 'no hidden file')
  assert.equal(stagedAttachmentName('a/b\\c.txt', 0), 'c.txt')
  assert.equal(stagedAttachmentName('..', 3), 'attachment_4')
  assert.equal(stagedAttachmentName('.hidden', 0), 'hidden')
  assert.ok(stagedAttachmentName('x'.repeat(200), 0).length <= 80)
})

test('run_python stages text and binary attachments under /attachments and refuses oversize', skip, async (t) => {
  const root = tempDataDir(t)
  const bucket = memoryChatFiles()
  const WORKSPACE_ID = 'aaaaaaaa-0000-4000-8000-000000000001'
  const AGENT_ID = 'aaaaaaaa-0000-4000-8000-000000000002'
  const CONVERSATION_ID = 'aaaaaaaa-0000-4000-8000-000000000003'
  const PREFIX = `chat/${WORKSPACE_ID}/${AGENT_ID}/${CONVERSATION_ID}/`
  const textId = '00000000-0000-4000-8000-000000000001'
  const binaryId = '00000000-0000-4000-8000-000000000002'
  const bigId = '00000000-0000-4000-8000-000000000003'
  await bucket.bucket.put(`${PREFIX}file:${textId}`, new TextEncoder().encode('name,value\npump,42\n'))
  await bucket.bucket.put(`${PREFIX}file:${binaryId}`, new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x0a]))
  await bucket.bucket.put(`${PREFIX}file:${bigId}`, new TextEncoder().encode('x'.repeat(40 * 1024 * 1024)))
  const twinA = '00000000-0000-4000-8000-000000000004'
  const twinB = '00000000-0000-4000-8000-000000000005'
  await bucket.bucket.put(`${PREFIX}file:${twinA}`, new TextEncoder().encode('one'))
  await bucket.bucket.put(`${PREFIX}file:${twinB}`, new TextEncoder().encode('two'))
  const files = bucket.files
  const scope = {
    bucket: {
      async get(key: string) {
        const bytes = files.get(key)
        if (!bytes) return null
        return { async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer } }
      },
    },
    prefix: PREFIX,
    current: [
      { id: textId, name: '../../pump.csv', media_type: 'text/csv' },
      { id: binaryId, name: 'manual.pdf', media_type: 'application/pdf' },
      { id: bigId, name: 'huge.txt', media_type: 'text/plain' },
      { id: twinA, name: 'same.txt', media_type: 'text/plain' },
      { id: twinB, name: 'same.txt', media_type: 'text/plain' },
    ],
  }
  const [tool] = createPythonHost(root).tools({ workspaceId: 'ws1', agentId: 'a1', attachmentScope: scope })
  const call = async (params: Record<string, unknown>) => {
    const answer = await tool.execute('c', params as never, undefined)
    return { ...JSON.parse((answer.content[0] as { text: string }).text), isError: answer.isError === true }
  }
  const staged = await call({ code: "import os\nresult = [os.listdir('/attachments'), open('/attachments/pump.csv').read()]" , attachments: ['../../pump.csv'] })
  assert.equal(staged.isError, false, JSON.stringify(staged))
  assert.deepEqual(staged.result, [['pump.csv'], 'name,value\npump,42\n'])
  assert.deepEqual(staged.attachments, ['/attachments/pump.csv'])
  assert.deepEqual(readdirSync(join(root, '.python')), [], 'the staged copy was removed afterwards')
  const binary = await call({ code: "result = list(open('/attachments/manual.pdf', 'rb').read(5))", attachments: ['manual.pdf'] })
  assert.deepEqual(binary.result, [0x25, 0x50, 0x44, 0x46, 0x2d])
  const zipped = await call({ code: 'import zipfile\nresult = zipfile.is_zipfile("/attachments/manual.pdf")', attachments: ['manual.pdf'] })
  assert.equal(zipped.result, false, 'zipfile is importable for docx and xlsx')
  const twins = await call({ code: "import os\nresult = [open('/attachments/' + n).read() for n in sorted(os.listdir('/attachments'))]", attachments: [twinA, twinB] })
  assert.deepEqual(twins.result.sort(), ['one', 'two'], 'two files with one name are both staged')
  const oversized = await call({ code: 'result = 1', attachments: ['huge.txt'] })
  assert.equal(oversized.isError, true)
  assert.match(oversized.error, /staged attachment limit/)
  const unknown = await call({ code: 'result = 1', attachments: ['00000000-0000-4000-8000-000000000099'] })
  assert.equal(unknown.isError, false)
  assert.deepEqual(unknown.attachments_missing, ['00000000-0000-4000-8000-000000000099'])
})

test('a Series keeps its index and an oversized result comes back cut, saying so', skip, async (t) => {
  const { call } = await fixture(t)
  const series = await call({ code: "import pandas as pd\nresult = pd.Series([1.5, None], index=pd.to_datetime(['2026-01-01', '2026-01-02']))" })
  assert.deepEqual(series.result.rows, [
    { index: '2026-01-01T00:00:00', value: 1.5 },
    { index: '2026-01-02T00:00:00', value: null },
  ])
  const { tool } = await fixture(t)
  const big = await tool.execute('c', { code: 'result = list(range(30000))' } as never, undefined)
  assert.notEqual(big.isError, true)
  assert.match((big.content[0] as { text: string }).text, /^\{"result_truncated":"The result was \d+ characters/)
})

test('a queued call answers a stop at once', skip, async (t) => {
  const { call } = await fixture(t)
  const running = call({ code: 'import time\ntime.sleep(2)\nresult = 1' })
  const stop = new AbortController()
  const queued = call({ code: 'result = 2' }, stop.signal)
  let settledFirst = ''
  void running.then(() => { settledFirst ||= 'running' })
  void queued.then(() => { settledFirst ||= 'queued' })
  stop.abort()
  assert.match((await queued).error, /stopped/)
  assert.equal(settledFirst || 'queued', 'queued')
  assert.equal((await running).result, 1)
})

test('staging stays beside the datasets, is cleaned up, and never touches the originals', skip, async (t) => {
  const { root, call, dataset } = await fixture(t)
  const answered = await call({ datasets: [dataset.dataset_id], code: "import os\nresult = [os.listdir('/datasets'), len(load())]" })
  assert.deepEqual(answered.result, [['d1.db'], 25])
  assert.deepEqual(readdirSync(join(root, '.python')), [])
  assert.equal((await call({ datasets: [dataset.dataset_id], code: 'result = len(load())' })).result, 25)
})

test('code that reaches the host bridge anyway still cannot leave the process', skip, async (t) => {
  const { call, root } = await fixture(t)
  let hits = 0
  const listener = createServer((_, response) => { hits++; response.end('x') })
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
  t.after(() => listener.close())
  const port = (listener.address() as { port: number }).port
  const bridge = "import gc\nbridge = next((o for o in gc.get_objects() if type(o).__name__ == 'JsProxy' and hasattr(o, 'loadPackage')), None)\nif bridge is None:\n    import sys, _pyodide_core\n    bridge = getattr(_pyodide_core, 'pyodide_js', None)\n"
  const answers = await Promise.all([
    call({ code: bridge + "result = 'no bridge' if bridge is None else str(await bridge.loadPackage.constructor('return process')())" }),
    call({ code: bridge + `if bridge is None:\n    raise RuntimeError('no bridge')\nbridge.FS.mkdir('/h')\nbridge.mountNodeFS('/h', '${root}')\nimport os\nresult = os.listdir('/h')` }),
    call({ code: `import socket\ns = socket.create_connection(('127.0.0.1', ${port}), 3)\ns.sendall(b'GET / HTTP/1.0\\r\\n\\r\\n')\nresult = s.recv(10)` }),
  ])
  for (const answer of answers) assert.ok(answer.isError || answer.result === 'no bridge', JSON.stringify(answer))
  assert.equal(hits, 0)
})
