/**
 * Python on the host's own data: one `run_python` call runs the model's code in
 * a child Node process that hosts Pyodide (CPython on wasm) with numpy, pandas,
 * scipy and statsmodels, and reads this agent's datasets through pandas.
 *
 * Isolation layers:
 *   - a fresh child process per call, SIGKILLed on timeout or abort;
 *   - Node's permission model: read only the Pyodide assets and this call's
 *     staged dataset hardlinks, no write, no child process, no worker, no addon;
 *   - string code generation disallowed (no Function constructor);
 *   - `process.binding` stubbed to fs constants (Pyodide's NODEFS needs it);
 *   - network: net/dgram/dns/tls/http/https/http2 throw, global fetch/XHR gone;
 *   - an empty child environment; user code over stdin, never argv;
 *   - inside Python `js` and `pyodide_js` cannot be imported;
 *   - the wasm heap is capped by `--wasm-max-mem-pages` (about 1 GiB).
 *
 * Not promised: this is not a separate OS user or container, so a Node/wasm
 * bug could escape the layer, and `/dev/urandom` stays readable.
 */
import { spawn } from 'node:child_process'
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import { RUN_PYTHON_TOOL, type PythonHost, type PythonSource } from '../../worker-cf/src/runtime/python.ts'
import { clipToolResult } from '../../worker-cf/src/runtime/context-budget.ts'
import { holdDatasets, resolveDatasetFile } from './datasets.ts'
import { MAX_ATTACHMENT_FILE_BYTES, loadAttachmentBytes, resolveAttachmentTarget, type AttachmentScope } from '../../worker-cf/src/runtime/attachment-tools.ts'

const MAX_CODE_CHARS = 32 * 1024
const MAX_INPUT_CHARS = 256 * 1024
const MAX_DATASET_IDS = 5
/** Attachments staged for one call, and their total bytes (kept well under the memory bound). */
const MAX_ATTACHMENT_FILES = 10
const MAX_ATTACHMENT_STAGE_BYTES = 32 * 1024 * 1024
const WALL_CLOCK_MS = 60_000
const MAX_STDOUT_CHARS = 32 * 1024
const MAX_RESULT_ROWS = 200
/** Far above what the model is shown, so only a runaway answer meets it. */
const MAX_RESULT_CHARS = 20_000
/** One frame: stdout and result at their bounds, JSON-escaped twice, still fit. */
const MAX_FRAME_CHARS = 1024 * 1024
const WASM_MAX_MEM_PAGES = 16384
const LIBRARY_NAMES = ['numpy', 'pandas', 'scipy', 'statsmodels'] as const

export interface PythonLimits {
  timeoutMs?: number
  maxStdoutChars?: number
  maxResultRows?: number
  /** Override where the Pyodide assets live; absent resolves beside the module. */
  assetsDir?: string
}

/** Locates the fetched Pyodide assets: beside the bundle (Docker) or under this package. */
export function pyodideAssetsDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url))
  for (const candidate of [join(here, 'pyodide'), join(here, '..', 'pyodide'), join(here, '..', '..', 'pyodide')]) {
    if (existsSync(join(candidate, 'pyodide.mjs')) && existsSync(join(candidate, 'pyodide-lock.json'))) return candidate
  }
  return null
}

/** The child program: reads one JSON request on stdin, writes one JSON frame on stdout. */
const CHILD_PROCESS = String.raw`
const request = await new Promise((resolve, reject) => {
  let raw = ''
  process.stdin.setEncoding('utf8').on('data', (part) => { raw += part }).on('end', () => {
    try { resolve(JSON.parse(raw)) } catch (error) { reject(error) }
  })
})
const assets = String(request.assets).endsWith('/') ? request.assets : request.assets + '/'
const writeFrame = process.stdout.write.bind(process.stdout)
process.stdout.write = process.stderr.write.bind(process.stderr)
const realExit = process.exit.bind(process)
const sdk = require('node:fs')

;(async () => {
  const fail = (message) => { writeFrame(JSON.stringify({ error: String(message) })); realExit(0) }
  const deny = (what) => () => { throw new Error('network disabled: ' + what) }
  const net = require('node:net')
  net.Socket.prototype.connect = deny('net.Socket.connect')
  net.connect = net.createConnection = deny('net.connect')
  net.Server.prototype.listen = deny('net.Server.listen')
  const dgram = require('node:dgram')
  dgram.createSocket = deny('dgram.createSocket')
  const dns = require('node:dns')
  for (const key of Object.keys(dns)) if (/^(lookup|resolve|reverse)/.test(key) && typeof dns[key] === 'function') dns[key] = deny('dns.' + key)
  for (const key of Object.keys(dns.promises)) if (/^(lookup|resolve|reverse)/.test(key)) dns.promises[key] = deny('dns.promises.' + key)
  const tls = require('node:tls'); tls.connect = deny('tls.connect')
  const http = require('node:http'); http.request = http.get = deny('http.request')
  const https = require('node:https'); https.request = https.get = deny('https.request')
  const http2 = require('node:http2'); http2.connect = deny('http2.connect')
  for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']) {
    try { delete globalThis[name] } catch {}
    try { globalThis[name] = undefined } catch {}
  }
  process.binding = () => ({ fs: sdk.constants })
  delete globalThis.require

  let loadPyodide, py
  try {
    ;({ loadPyodide } = await import(assets + 'pyodide.mjs'))
    py = await loadPyodide({
      indexURL: assets,
      packageBaseUrl: assets,
      lockFileContents: sdk.readFileSync(assets + 'pyodide-lock.json', 'utf8'),
      jsglobals: Object.create(null),
      env: {},
      fullStdLib: true,
      stdout: () => {},
      stderr: () => {},
    })
  } catch (error) {
    fail(error && (error.message + " :: " + (error.stack || "")).slice(0, 800) || error)
    return
  }
  try {
    await py.runPythonAsync(request.setup)
    // The permission model does not cover signals; nothing below needs these.
    process.kill = deny('process.kill')
    process.getBuiltinModule = deny('process.getBuiltinModule')
    const answer = await py.runPythonAsync(request.run)
    writeFrame(JSON.stringify({ ok: true, answer: String(answer) }))
  } catch (error) {
    fail(error && error.message || error)
  }
  realExit(0)
})().catch((error) => {
  writeFrame(JSON.stringify({ error: String(error && error.message || error) }))
  realExit(0)
})
`

/** Python setup: mount datasets, helpers, output cap, import gate; runs before user code. */
const PYTHON_SETUP = String.raw`
import builtins as _builtins, json as _json, math as _math, sqlite3 as _sqlite3, sys as _sys
import datetime as _datetime, decimal as _decimal, io as _io, importlib.util as _importlib_util

_ALIASES = __DATASET_ALIASES__
_IDS = __DATASET_IDS__
_LIBRARIES = __LIBRARY_NAMES__
_ALLOWED = __ALLOWED_IMPORTS__

class _OutputCap(_io.TextIOBase):
    def __init__(self, limit):
        self._parts = []
        self._size = 0
        self._limit = limit
        self.truncated = False
    def write(self, text):
        text = str(text)
        room = self._limit - self._size
        if len(text) > room:
            if room > 0:
                self._parts.append(text[:room])
                self._size += room
            self.truncated = True
            raise RuntimeError('stdout exceeded %d characters; print only what the answer needs' % self._limit)
        self._parts.append(text)
        self._size += len(text)
        return len(text)
    def flush(self):
        pass
    def text(self):
        return ''.join(self._parts)

def _norm(value, depth=0):
    try:
        import numpy as _np
    except Exception:
        _np = None
    try:
        import pandas as _pd
    except Exception:
        _pd = None
    if depth > 12:
        return str(value)[:200]
    if value is None or isinstance(value, (str, bool)):
        return value
    if _np is not None and isinstance(value, _np.bool_):
        return bool(value)
    if isinstance(value, int) or (_np is not None and isinstance(value, _np.integer)):
        return int(value)
    if isinstance(value, (float, _decimal.Decimal)) or (_np is not None and isinstance(value, _np.floating)):
        number = float(value)
        if _math.isnan(number) or _math.isinf(number):
            return None
        return number
    if isinstance(value, (_datetime.datetime, _datetime.date, _datetime.time)) or (_pd is not None and isinstance(value, _pd.Timestamp)):
        return value.isoformat()
    if _pd is not None and isinstance(value, _pd.DataFrame):
        total = int(len(value))
        cut = total > __MAX_RESULT_ROWS__
        head = value.head(__MAX_RESULT_ROWS__)
        rows = []
        for index, row in head.iterrows():
            entry = {'index': _norm(index, depth + 1)}
            for column in head.columns:
                entry[str(column)] = _norm(row[column], depth + 1)
            rows.append(entry)
        return {'columns': [str(column) for column in head.columns], 'rows': rows, 'total_rows': total, 'truncated': cut}
    if _pd is not None and isinstance(value, _pd.Series):
        return _norm(value.to_frame(name='value' if value.name is None else value.name), depth)
    if isinstance(value, dict):
        return {str(key): _norm(item, depth + 1) for key, item in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_norm(item, depth + 1) for item in list(value)]
    if _np is not None and isinstance(value, _np.ndarray):
        return _norm(value.tolist(), depth + 1)
    if hasattr(value, 'tolist'):
        try:
            return _norm(value.tolist(), depth + 1)
        except Exception:
            pass
    if isinstance(value, type(_sys)):
        return '<module ' + str(getattr(value, '__name__', '')) + '>'
    if callable(value):
        return '<function ' + str(getattr(value, '__name__', 'callable')) + '>'
    return str(value)

_connection = None
def _attach():
    global _connection
    if _connection is None:
        _connection = _sqlite3.connect(':memory:', uri=True)
        _connection.execute('PRAGMA query_only = ON')
        for name, path in _ALIASES.items():
            _connection.execute('ATTACH DATABASE ? AS ' + name, ('file:' + path + '?mode=ro&immutable=1',))
    return _connection

import io as _io2
_real_open = _builtins.open
def _guard_open(file, mode='r', *args, **kwargs):
    flag = str(mode)
    if any(ch in flag for ch in 'wax+'):
        raise PermissionError('run_python is read-only: writing files is disabled')
    return _real_open(file, mode, *args, **kwargs)
_builtins.open = _guard_open
_io2.open = _guard_open

def _resolve_name(identifier):
    if not isinstance(identifier, str) or not identifier.strip():
        raise ValueError('load() needs a dataset id from load_dataset')
    text = identifier.strip()
    if text in _ALIASES:
        return text
    if text in _IDS:
        return _IDS[text]
    raise ValueError('Unknown dataset ' + text[:40] + '; pass a dataset_id from load_dataset, one of this call datasets')

def load(identifier=None, sql=None):
    import pandas as _pd
    if identifier is None:
        if len(_ALIASES) == 1:
            identifier = next(iter(_ALIASES))
        else:
            raise ValueError('load() needs a dataset id or one of ' + str(list(_ALIASES)))
    name = _resolve_name(identifier)
    connection = _attach()
    if sql is not None:
        if not isinstance(sql, str) or not sql.strip():
            raise ValueError('sql must be a non-empty SELECT or WITH statement')
        if not sql.lstrip().lower().startswith(('select', 'with')):
            raise ValueError('Only one SELECT or WITH statement is allowed')
        return _pd.read_sql_query(sql.replace('{dataset}', name), connection, params=None)
    frame = _pd.read_sql_query('SELECT ts, num, value FROM ' + name + '.samples ORDER BY ts', connection)
    frame['ts'] = _pd.to_datetime(frame['ts'], unit='ms', utc=True)
    return frame.set_index('ts')

def query(sql):
    import pandas as _pd
    if not isinstance(sql, str) or not sql.strip():
        raise ValueError('query() needs a non-empty SELECT or WITH statement')
    if not sql.lstrip().lower().startswith(('select', 'with')):
        raise ValueError('Only one SELECT or WITH statement is allowed')
    return _pd.read_sql_query(sql, _attach())
`

/** The user-code runner: import gate, stdout cap, last expression or `result`, errors with user line. */
const PYTHON_RUN = String.raw`
import builtins as _b, sys as _s, traceback as _t, json as _j
from pyodide.code import eval_code_async as _eval_code_async, find_imports as _find_imports

_real_import = _b.__import__
def _guard_import(name, globals=None, locals=None, fromlist=(), level=0):
    top = name.split('.')[0]
    if top in ('js', 'pyodide_js'):
        raise ModuleNotFoundError("No module named '" + top + "': network and host access are disabled")
    return _real_import(name, globals, locals, fromlist, level)
_b.__import__ = _guard_import
_s.modules['js'] = None
_s.modules['pyodide_js'] = None
_s.meta_path[:] = [finder for finder in _s.meta_path if 'importhook' not in type(finder).__module__]

async def _run():
    _missing = []
    for _module in _find_imports(__USER_CODE__):
        _top = _module.split('.')[0]
        if _top in ('js', 'pyodide_js') or _top in _ALLOWED:
            continue
        if _importlib_util.find_spec(_top) is not None:
            continue
        _missing.append(_module)
    if _missing:
        return _j.dumps({'ok': False, 'error': {
            'type': 'ModuleNotFoundError',
            'message': 'Module(s) not installed: ' + ', '.join(sorted(set(_missing))) + '. Installed libraries: ' + ', '.join(_LIBRARIES) + ' (plus the Python standard library); no other package can be installed because the sandbox has no network.',
            'line': None,
            'traceback': '',
        }, 'stdout': '', 'stdout_truncated': False})
    _real_out = _s.stdout
    _real_err = _s.stderr
    _cap = _OutputCap(__MAX_STDOUT__)
    _s.stdout = _cap
    _s.stderr = _cap
    _globals = {'__name__': '__main__', '__builtins__': _b, 'input_data': _j.loads(__INPUT_JSON__), 'load': load, 'query': query}
    try:
        _value = await _eval_code_async(__USER_CODE__, globals=_globals, filename='user.py')
        if _value is None and 'result' in _globals:
            _value = _globals['result']
        _result = _norm(_value)
        _text = _j.dumps(_result)
        _answer = {'ok': True, 'result': _result, 'stdout': _cap.text(), 'stdout_truncated': _cap.truncated}
        if len(_text) > __MAX_RESULT__:
            _answer['result'] = _text[:__MAX_RESULT__]
            _answer['result_truncated'] = 'The result was %d characters; this is only its beginning, as text. Return a summary instead.' % len(_text)
    except BaseException as _error:
        _frames = _t.extract_tb(_error.__traceback__)
        _user = [frame for frame in _frames if frame.filename == 'user.py']
        _line = _user[-1].lineno if _user else getattr(_error, 'lineno', None)
        _tail = _t.format_exception_only(type(_error), _error)[-1].strip()
        _source = None
        _lines = __USER_CODE__.split(chr(10))
        if isinstance(_line, int) and 1 <= _line <= len(_lines):
            _source = _lines[_line - 1].strip()[:200]
        _answer = {'ok': False, 'error': {
            'type': type(_error).__name__,
            'message': (str(_error) or _tail)[:400],
            'line': _line,
            'source': _source,
            'traceback': ('user.py line ' + str(_line) + ' :: ' if _line else '') + _tail[:600],
            'frames': '/'.join([str(frame.filename) + ':' + str(frame.lineno) for frame in _frames[-4:]])[:300],
        }, 'stdout': _cap.text(), 'stdout_truncated': _cap.truncated}
    _s.stdout = _real_out
    _s.stderr = _real_err
    return _j.dumps(_answer)

await _run()
`

/** Loads the packages, mounts the staged datasets, and lets go of the host bridge. */
const PYTHON_MOUNT = String.raw`
import pyodide_js
await pyodide_js.loadPackagesFromImports(__IMPORTS__)
pyodide_js.FS.mkdir('/datasets')
pyodide_js.mountNodeFS('/datasets', __STAGE__)
if __HAS_ATTACHMENTS__:
    pyodide_js.FS.mkdir('/attachments')
    pyodide_js.mountNodeFS('/attachments', __STAGE__ + '/attachments')
del pyodide_js
`

/**
 * Fills `__NAME__` slots in one pass. User text goes through here, so it must
 * never be read as a replacement pattern ("$'") or as another slot.
 */
function fill(template: string, values: Record<string, string>): string {
  return template.replace(/__([A-Z_]+)__/g, (slot, name: string) => values[name] ?? slot)
}

/** Import names the packed libraries provide, from the filtered lockfile. */
function allowedImports(assets: string): { names: Set<string>, packages: string[] } {
  const lock = JSON.parse(readFileSync(join(assets, 'pyodide-lock.json'), 'utf8')) as { packages?: Record<string, { imports?: string[] }> }
  const names = new Set<string>()
  for (const [name, entry] of Object.entries(lock.packages ?? {})) {
    names.add(name)
    for (const imported of entry.imports ?? []) names.add(String(imported).split('.')[0])
  }
  return { names, packages: Object.keys(lock.packages ?? {}) }
}

function result(payload: Record<string, unknown>, isError = false): AgentToolResult<unknown> {
  return {
    content: [{ type: 'text', text: clipToolResult(JSON.stringify(payload)) }],
    details: { python: isError ? 'failed' : 'ok' },
    ...(isError ? { isError: true } : {}),
  }
}

/** One child process, killed on timeout or abort; request over stdin, one JSON frame back. */
function runChild(options: {
  assets: string
  /** Where this call's private view of its datasets is built. */
  stageRoot: string
  code: string
  datasets: Array<{ alias: string, id?: string, path: string, incomplete: boolean }>
  attachments: Array<{ name: string, bytes: Uint8Array }>
  input: unknown
  allowed: Set<string>
  libraries: string[]
  limits: { timeoutMs: number, maxStdoutChars: number, maxResultRows: number }
  signal?: AbortSignal
}): Promise<{ payload: Record<string, unknown> }> {
  const assets = options.assets.endsWith('/') ? options.assets : options.assets + '/'
  // Beside the datasets: the container's root filesystem is read-only, and a hard
  // link cannot cross volumes.
  mkdirSync(options.stageRoot, { recursive: true })
  const stage = realpathSync(mkdtempSync(join(options.stageRoot, 'call-')))
  const staged: string[] = []
  const attachmentsDir = join(stage, 'attachments')
  try {
    for (const { alias, path, incomplete } of options.datasets) {
      // Not named .sqlite, which the store's sweep would count and delete.
      const target = join(stage, `${alias}.db`)
      try {
        // A dataset still being loaded changes under a link, and the child reads
        // without locks: it gets a snapshot instead.
        if (incomplete) throw new Error('snapshot')
        linkSync(path, target)
      } catch {
        // Also the way on filesystems without hard links (exFAT).
        copyFileSync(path, target, constants.COPYFILE_FICLONE)
      }
      staged.push(target)
    }
    const allow = [assets, stage, ...staged, ...(options.attachments.length ? [attachmentsDir] : [])]
    if (options.attachments.length) {
      mkdirSync(attachmentsDir, { recursive: true, mode: 0o700 })
      for (const file of options.attachments) writeFileSync(join(attachmentsDir, file.name), file.bytes, { mode: 0o444 })
    }
    const setup = fill(PYTHON_SETUP, {
      DATASET_ALIASES: JSON.stringify(Object.fromEntries(options.datasets.map((d) => [d.alias, `/datasets/${d.alias}.db`]))),
      DATASET_IDS: JSON.stringify(Object.fromEntries(options.datasets.filter((d) => d.id).map((d) => [d.id!, d.alias]))),
      LIBRARY_NAMES: JSON.stringify(options.libraries),
      ALLOWED_IMPORTS: JSON.stringify([...options.allowed]),
      MAX_RESULT_ROWS: String(options.limits.maxResultRows),
    })
    const run = fill(PYTHON_RUN, {
      MAX_STDOUT: String(options.limits.maxStdoutChars),
      MAX_RESULT: String(MAX_RESULT_CHARS),
      INPUT_JSON: JSON.stringify(JSON.stringify(options.input === undefined ? null : options.input)),
      USER_CODE: JSON.stringify(options.code),
    })
    const mount = fill(PYTHON_MOUNT, {
      IMPORTS: JSON.stringify(staticImports(options.code, options.allowed).join('\n')),
      STAGE: JSON.stringify(stage),
      HAS_ATTACHMENTS: options.attachments.length ? 'True' : 'False',
    })
    const payload = JSON.stringify({ assets, setup: mount + '\n' + setup, run, datasets: options.datasets })
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--permission',
        ...allow.map((path) => `--allow-fs-read=${path}`),
        '--disallow-code-generation-from-strings',
        `--wasm-max-mem-pages=${WASM_MAX_MEM_PAGES}`,
        '--disable-warning=ExperimentalWarning',
        '--input-type=module', '-e', `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); ${CHILD_PROCESS}`,
      ], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
      let stdout = ''
      let stopped = ''
      const stop = (reason: string) => {
        stopped ||= reason
        child.kill('SIGKILL')
      }
      const timer = setTimeout(() => stop(`The Python call ran longer than ${options.limits.timeoutMs / 1000} s and was stopped`), options.limits.timeoutMs)
      const abort = () => stop('The Python call was stopped')
      if (options.signal?.aborted) abort()
      else options.signal?.addEventListener('abort', abort, { once: true })
      child.stdout.setEncoding('utf8').on('data', (part: string) => {
        if (stdout.length <= MAX_FRAME_CHARS) stdout += part
      })
      child.stdin.on('error', () => undefined)
      child.on('error', (error) => { stopped ||= error.message })
      child.on('close', () => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', abort)
        if (stopped) { reject(new Error(stopped)); return }
        let frame: { error?: string, ok?: boolean, answer?: string } | undefined
        try { frame = JSON.parse(stdout.trim().split('\n').at(-1) ?? '') } catch { frame = undefined }
        if (!frame) { reject(new Error('The Python process ended without an answer; it may have run out of memory')); return }
        if (frame.error) { reject(new Error(String(frame.error))); return }
        let answer: { ok?: boolean, result?: unknown, result_truncated?: string, stdout?: string, stdout_truncated?: boolean, error?: { type?: string, message?: string, line?: number | null, source?: string | null, traceback?: string, frames?: string } }
        try { answer = JSON.parse(String(frame.answer ?? 'null')) } catch { reject(new Error('The Python process answered with unreadable output')); return }
        if (answer.ok) {
          resolve({ payload: {
            ...(answer.result_truncated ? { result_truncated: answer.result_truncated } : {}),
            result: answer.result ?? null,
            ...(answer.stdout ? { stdout: answer.stdout } : {}),
            ...(answer.stdout_truncated ? { stdout_truncated: true } : {}),
          } })
          return
        }
        const e = answer.error ?? {}
        resolve({ payload: {
          error: `${e.type ?? 'Error'}: ${e.message ?? 'failed'}`,
          ...(typeof e.line === 'number' && e.line > 0 ? { line: e.line } : {}),
          ...(e.source ? { source: e.source } : {}),
          ...(e.traceback ? { traceback: e.traceback } : {}),
          ...(e.frames ? { frames: e.frames } : {}),
          ...(answer.stdout ? { stdout: answer.stdout } : {}),
          ...(answer.stdout_truncated ? { stdout_truncated: true } : {}),
        } })
      })
      child.stdin.end(payload)
      // stage is removed once the child closes; a synchronous throw above cleaned it already.
      child.once('close', () => rmSync(stage, { recursive: true, force: true }))
    })
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw error
  }
}

/** Import statements found in the user's code, resolved with Pyodide's own parser. */
function staticImports(code: string, allowed: Set<string>): string[] {
  const lines: string[] = []
  for (const match of code.matchAll(/^[ \t]*(?:import|from)[^\n]*/gm)) {
    const top = /^[ \t]*(?:import|from)\s+([A-Za-z_][\w.]*)/.exec(match[0])?.[1]?.split('.')[0] ?? ''
    if (allowed.has(top)) lines.push(match[0].trim())
  }
  // load() and query() return pandas objects, so pandas is needed even without an import line.
  if (/\b(?:load|query)\s*\(/.test(code) && allowed.has('pandas') && !lines.some((line) => /^import\s+pandas\b|^from\s+pandas\b/.test(line))) lines.push('import pandas')
  return lines
}

/** A safe in-sandbox file name: no path separators, no traversal, no hidden/dot names, truncated. */
export function stagedAttachmentName(raw: string, index: number): string {
  const base = (String(raw || '').split(/[\\/]/).pop() ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.{2,}/g, '.')
    .slice(0, 80)
  return base && base !== '.' && base !== '..' && !base.startsWith('.') ? base : `attachment_${index + 1}`
}

/**
 * Loads chosen attachments, text or binary, for the child process: read-only
 * copies named safely and staged under `stage/attachments/`. The bytes are only
 * ever parsed inside the sandbox. A repeated name gets a numeric prefix.
 */
async function loadAttachmentsForStage(scope: AttachmentScope | undefined, requested: unknown): Promise<{ files: Array<{ name: string, bytes: Uint8Array }>, missing: string[] }> {
  if (!Array.isArray(requested) || requested.length === 0) return { files: [], missing: [] }
  const ids = requested.map(String)
  if (ids.length > MAX_ATTACHMENT_FILES) throw new Error(`attachments may hold at most ${MAX_ATTACHMENT_FILES} ids`)
  if (!scope) throw new Error('No attachments are available in this turn')
  const files: Array<{ name: string, bytes: Uint8Array }> = []
  const missing: string[] = []
  let total = 0
  for (const [index, id] of ids.entries()) {
    let info: Awaited<ReturnType<typeof resolveAttachmentTarget>>
    try {
      info = await resolveAttachmentTarget(scope, id)
    } catch {
      missing.push(id.slice(0, 120))
      continue
    }
    const allowed = Math.min(MAX_ATTACHMENT_FILE_BYTES, MAX_ATTACHMENT_STAGE_BYTES - total)
    const loaded = await loadAttachmentBytes(scope, info.id, allowed + 1)
    if (!loaded) {
      missing.push(info.name)
      continue
    }
    if (loaded.bytes.length > allowed) {
      throw new Error(`attachments are longer than the ${MAX_ATTACHMENT_STAGE_BYTES / (1024 * 1024)} MiB staged attachment limit`)
    }
    let name = stagedAttachmentName(info.name || info.id, index)
    if (files.some((file) => file.name.toLowerCase() === name.toLowerCase())) name = `${index + 1}_${name}`
    total += loaded.bytes.length
    files.push({ name, bytes: loaded.bytes })
  }
  return { files, missing }
}

export function createPythonHost(root: string, limits: PythonLimits = {}): PythonHost {
  const timeoutMs = limits.timeoutMs ?? WALL_CLOCK_MS
  const maxStdoutChars = limits.maxStdoutChars ?? MAX_STDOUT_CHARS
  const maxResultRows = limits.maxResultRows ?? MAX_RESULT_ROWS
  /** One Pyodide process at a time (~550 MB RSS); the next call waits its turn. */
  let tail: Promise<unknown> = Promise.resolve()
  const assets = limits.assetsDir === undefined ? pyodideAssetsDir() : (existsSync(join(limits.assetsDir, 'pyodide.mjs')) && existsSync(join(limits.assetsDir, 'pyodide-lock.json')) ? limits.assetsDir : null)
  const stageRoot = join(root, '.python')
  // Left by a process that died mid-call.
  rmSync(stageRoot, { recursive: true, force: true })
  if (!assets) console.log('run_python disabled: Pyodide runtime assets are missing on this host (run node scripts/fetch-pyodide.mjs)')

  function serial<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(new Error('The Python call was stopped'))
    const slot = tail.then(async () => {
      if (signal?.aborted) throw new Error('The Python call was stopped')
      return await run()
    })
    tail = slot.catch(() => undefined)
    if (!signal) return slot
    // A call still waiting for its turn answers a stop at once.
    return new Promise<T>((resolve, reject) => {
      const stop = () => reject(new Error('The Python call was stopped'))
      signal.addEventListener('abort', stop, { once: true })
      slot.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
    })
  }

  return {
    tools(source: PythonSource): AgentTool[] {
      if (!assets) return []
      const tool: AgentTool = {
        name: RUN_PYTHON_TOOL,
        label: RUN_PYTHON_TOOL,
        description:
          "Run Python code on this host: numpy, pandas, scipy and statsmodels, plus this call's datasets as pandas DataFrames and any `attachments` you name read-only under /attachments/. " +
          "No network and no filesystem: data comes from load(dataset_id, sql=None) (the dataset's samples as a DataFrame indexed by UTC time, or one SELECT on it) and query(sql) (SELECT on the datasets: samples, d1.samples, ...), " +
          "from open('/attachments/<name>', 'rb' or 'r') for the staged attachments, text or binary such as docx and xlsx via zipfile (list them with os.listdir('/attachments')), with input_data holding the input JSON. " +
          'Everything is fresh each call: variables do not persist. ' +
          `Limits: ${MAX_CODE_CHARS} characters of code, ${MAX_INPUT_CHARS} characters of input, ${MAX_DATASET_IDS} datasets, ${timeoutMs / 1000} s wall clock, ${maxStdoutChars} characters of stdout, at most ${maxResultRows} DataFrame rows returned (truncated says it was cut), about 1 GiB wasm heap. ` +
          'Return a small answer: assign it to result or leave it as the last expression; it comes back as JSON (NaN and Infinity become null) with stdout. ' +
          'Example: import pandas as pd; df = load(dataset_id); result = df["num"].resample("1h").mean().round(2).to_dict()',
        parameters: {
          type: 'object',
          properties: {
            code: { type: 'string', description: `Python code, at most ${MAX_CODE_CHARS} characters. The last expression or the variable result is returned.` },
            datasets: {
              type: 'array',
              items: { type: 'string' },
              maxItems: MAX_DATASET_IDS,
              description: `Up to ${MAX_DATASET_IDS} dataset ids from load_dataset; they become d1..d${MAX_DATASET_IDS} and are reachable via load(id), query(sql) and tables d1.samples, ...`,
            },
            attachments: {
              type: 'array',
              items: { type: 'string' },
              maxItems: MAX_ATTACHMENT_FILES,
              description: `Up to ${MAX_ATTACHMENT_FILES} attachment ids or exact names from list_attachments; each is copied read-only under /attachments/ with a safe file name (ask list_attachments for the name, or list os.listdir('/attachments') inside the script). Total staged size at most ${MAX_ATTACHMENT_STAGE_BYTES / (1024 * 1024)} MiB.`,
            },
            input: { description: `JSON value exposed to the code as input_data (at most ${MAX_INPUT_CHARS} characters).` },
          },
          required: ['code'],
          additionalProperties: false,
        },
        async execute(_id, params, signal) {
          if (!assets) throw new Error('run_python is not available: the Pyodide runtime assets are missing on this host')
          const input = (params ?? {}) as { code?: unknown, datasets?: unknown, input?: unknown, attachments?: unknown }
          const code = typeof input.code === 'string' ? input.code : ''
          if (!code.trim()) throw new Error('run_python needs non-empty code')
          if (code.length > MAX_CODE_CHARS) throw new Error(`run_python code is longer than ${MAX_CODE_CHARS} characters`)
          const ids = Array.isArray(input.datasets) ? input.datasets.map(String) : []
          if (ids.length > MAX_DATASET_IDS) throw new Error(`datasets may hold at most ${MAX_DATASET_IDS} ids`)
          if (input.input !== undefined && JSON.stringify(input.input).length > MAX_INPUT_CHARS) {
            throw new Error(`input is longer than ${MAX_INPUT_CHARS} characters`)
          }
          const requestedAttachments = Array.isArray(input.attachments) ? input.attachments.map(String) : []
          if (requestedAttachments.length > MAX_ATTACHMENT_FILES) throw new Error(`attachments may hold at most ${MAX_ATTACHMENT_FILES} ids`)
          const held = new Set<string>()
          const incomplete: string[] = []
          const datasets = ids.map((id, index) => {
            const resolved = resolveDatasetFile(root, source, id, held)
            if (resolved.incomplete) incomplete.push(resolved.id)
            return { alias: 'd' + (index + 1), ...resolved }
          })
          const release = holdDatasets(held)
          try {
            const { names, packages } = allowedImports(assets!)
            const libraries = LIBRARY_NAMES.filter((name) => packages.includes(name))
            try {
              return await serial(async () => {
                try {
                  const loadedAttachments = await loadAttachmentsForStage(source.attachmentScope, requestedAttachments)
                  const answer = await runChild({ assets: assets!, stageRoot, code, datasets, attachments: loadedAttachments.files, input: input.input, allowed: names, libraries, signal, limits: { timeoutMs, maxStdoutChars, maxResultRows } })
                  const payload = answer.payload
                  return result({
                    ...(incomplete.length ? { warning: 'These datasets are not fully loaded, so this answer covers only part of their period', incomplete } : {}),
                    ...(loadedAttachments.missing.length ? { attachments_missing: loadedAttachments.missing } : {}),
                    ...(loadedAttachments.files.length ? { attachments: loadedAttachments.files.map((entry) => `/attachments/${entry.name}`) } : {}),
                    ...payload,
                  }, payload.error !== undefined)
                } catch (error) {
                  return result({ error: clipToolResult(error instanceof Error ? error.message : String(error), 2000) }, true)
                }
              }, signal)
            } catch (error) {
              return result({ error: clipToolResult(error instanceof Error ? error.message : String(error), 2000) }, true)
            }
          } finally {
            release()
          }
        },
      }
      return [tool]
    },
  }
}
