/**
 * The self-host Code Mode sandbox: `@earendil-works/pi-codemode`'s QuickJS
 * worker-thread sandbox, behind the host-agnostic `CodemodeHost` seam
 * (`worker-cf/src/pi/codemode.ts`).
 *
 * One sandbox per script: a sandbox holds the tool table its execution sees, so
 * two concurrent channel turns must not share one. The worker thread beneath it
 * is per execution too, which is what keeps a spinning script from poisoning the
 * next one.
 *
 * The package resolves its two runtime assets beside its own module: the worker
 * entry (`./worker.js`) and `quickjs-wasi/quickjs.wasm`. A bundled deploy has
 * neither — the Docker image ships `main.mjs` plus the two sibling files this
 * module names — so both are passed explicitly when present. The defaults stay
 * for a checkout, where node_modules holds them and the two siblings do not
 * exist (and `worker.js` beside the source would be a TypeScript file).
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CodemodeSandbox, loadQuickJSWasm } from '@earendil-works/pi-codemode'
import type {
  CodemodeHost,
  CodemodeSandboxResult,
  CodemodeSandboxTool,
} from '../../worker-cf/src/pi/codemode.ts'

/** The two files the Docker build emits beside `main.mjs`. */
export const CODEMODE_WORKER_FILE = 'codemode-worker.mjs'
export const CODEMODE_WASM_FILE = 'quickjs.wasm'

/** The bundled assets, when this process was bundled (Docker): both present beside the entry. */
function bundledAssets(): { workerUrl: URL, wasm: Promise<object> } | null {
  const here = dirname(fileURLToPath(import.meta.url))
  const worker = join(here, CODEMODE_WORKER_FILE)
  const wasm = join(here, CODEMODE_WASM_FILE)
  if (!existsSync(worker) || !existsSync(wasm)) return null
  return { workerUrl: pathToFileURL(worker), wasm: loadQuickJSWasm(wasm) }
}

export function createQuickJSCodemodeHost(): CodemodeHost {
  const assets = bundledAssets()
  // Read and compile the wasm at boot, not on the first script: the load is
  // memoised per path, and a turn should not pay for it.
  void assets?.wasm.catch(() => undefined)
  return {
    async run(code, tools, options): Promise<CodemodeSandboxResult> {
      const sandbox = new CodemodeSandbox({
        timeoutMs: options.timeoutMs,
        memoryLimitBytes: options.memoryLimitBytes,
        tools: tools.map(toSandboxTool),
        ...(assets ? { workerUrl: assets.workerUrl, wasm: assets.wasm } : {}),
      })
      try {
        const result = await sandbox.execute(code, {
          ...(options.signal ? { signal: options.signal } : {}),
          timeoutMs: options.timeoutMs,
        })
        return {
          ...result,
          calls: result.calls.map((call) => ({ name: call.name, status: call.status })),
        } as CodemodeSandboxResult
      } finally {
        await sandbox.close().catch(() => undefined)
      }
    },
  }
}

function toSandboxTool(tool: CodemodeSandboxTool) {
  return {
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema as never } : {}),
    execute: (args: unknown, context: { signal: AbortSignal }) => tool.execute(args, context),
  }
}
