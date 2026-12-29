/**
 * Code mode: one tool that runs a short JavaScript script inside a sandbox,
 * where the script calls the turn's own tools itself. Intermediate tool results
 * never enter the model's context — only the script's return value, its
 * `console` output and a call summary do.
 *
 * The sandbox itself is injected (`CodemodeHost`): this module holds the policy
 * (limits, tool bridge, output shape) and knows nothing about QuickJS, so the
 * Worker bundle stays free of wasm while the self-host runner supplies the VM.
 */

import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import {
  agentToolText,
  CLAIRIC_MODEL_TOOL,
  CLAIRIC_TOOL,
  FINISH_WITHOUT_REPORT_TOOL,
  FOLLOWUP_TOOL,
  GENERATE_IMAGE_TOOL,
  JEV_MODEL_TOOL,
  JEV_TOOL,
  MONITOR_TOOL,
  RESUME_TOOL,
  canonicalToolName,
} from './agent-tools'
import { LOAD_SKILL_TOOL } from './skills'
import { clipToolResult, TOOL_RESULT_MAX_CHARS } from '../runtime/context-budget'

export const CODEMODE_TOOL = 'codemode'

/** `codemode` is a write tool — its script may write — so pi must not overlap it. */
export const CODEMODE_EXECUTION_MODE = 'sequential' as const

/** Heaviest script a model may send: a parser limit, not a context one. */
export const MAX_CODEMODE_CODE_BYTES = 16 * 1024
/**
 * Tool calls one script may make. A script is one model step, so this is what
 * keeps that step from spending the turn's subrequest budget or filling the run
 * journal (`MAX_JOURNAL_CALLS`), which the turn's later calls still need.
 */
export const MAX_CODEMODE_CALLS = 20
/** Wall clock for one script, tool calls included. */
export const CODEMODE_TIMEOUT_MS = 20_000
/** 32 MB: the VM's own allocation ceiling, well under a Worker isolate's. */
export const CODEMODE_MEMORY_LIMIT_BYTES = 32 * 1024 * 1024

/** One tool as the sandbox sees it: args and result cross a JSON boundary. */
export interface CodemodeSandboxTool {
  name: string
  description?: string
  inputSchema?: unknown
  execute(args: unknown, context: { signal: AbortSignal }): Promise<unknown>
}

export interface CodemodeSandboxOutput {
  type: 'text' | 'image'
  text?: string
  console?: boolean
  mimeType?: string
}

export interface CodemodeSandboxCall {
  name: string
  status: string
}

export type CodemodeSandboxResult =
  | { ok: true, value: unknown, output: CodemodeSandboxOutput[], calls: CodemodeSandboxCall[] }
  | {
    ok: false
    error: { kind: string, name?: string, message: string }
    output: CodemodeSandboxOutput[]
    calls: CodemodeSandboxCall[]
  }

/** A sandbox that runs one script against the tools handed to it. */
export interface CodemodeHost {
  run(
    code: string,
    tools: CodemodeSandboxTool[],
    options: { signal?: AbortSignal, timeoutMs: number, memoryLimitBytes: number },
  ): Promise<CodemodeSandboxResult>
}

export interface CodemodeToolOptions {
  host: CodemodeHost
  /** The tools a script may call, UNWRAPPED: `wrapTool` fences each call. */
  tools: AgentTool[]
  /**
   * Fences one inner call the way the outer call is fenced, around a scope of
   * its own: the script's outer call holds a slot of the turn's scope for its
   * whole lifetime, so an inner call taking a slot from that same scope would
   * wait for the call that is waiting for it — the deadlock a sub-agent avoids
   * the same way.
   */
  wrapTool?: (tool: AgentTool) => AgentTool
}

/**
 * Tools a script may call: the turn's own, minus the ones that cannot run
 * unattended or that a script cannot pay for. The excluded set is fixed here —
 * approval (a park has no point inside a script), the paid tools (the owner's
 * credit is not a script's decision), image generation (its picture would need
 * the outer call's delivery) — plus any name the caller excludes.
 */
export function codemodeTools(
  tools: AgentTool[],
  excluded: ReadonlySet<string> = new Set(),
): AgentTool[] {
  return tools.filter((tool) => {
    const name = canonicalToolName(tool.name)
    return !excluded.has(name) && !CODEMODE_EXCLUDED.has(name)
  })
}

/** Control and paid tools a script may never call, on either the id or the alias. */
export const CODEMODE_EXCLUDED: ReadonlySet<string> = new Set([
  CODEMODE_TOOL,
  LOAD_SKILL_TOOL,
  FINISH_WITHOUT_REPORT_TOOL,
  'spawn_subagent',
  CLAIRIC_TOOL,
  CLAIRIC_MODEL_TOOL,
  JEV_TOOL,
  JEV_MODEL_TOOL,
  RESUME_TOOL,
  GENERATE_IMAGE_TOOL,
  // Both carry an approval-gated destructive action, and a script cannot park.
  MONITOR_TOOL,
  FOLLOWUP_TOOL,
])

/** The `codemode` tool. */
export function createCodemodeTool(options: CodemodeToolOptions): AgentTool {
  const wrap = options.wrapTool ?? ((tool: AgentTool) => tool)
  const available = options.tools.map((tool) => tool.name)
  return {
    name: CODEMODE_TOOL,
    label: CODEMODE_TOOL,
    executionMode: CODEMODE_EXECUTION_MODE,
    description:
      'Run one JavaScript script in a sandbox that can call your other tools, so raw tool output never fills the conversation: only the value the script returns, its console output and a call summary come back. ' +
      'The script is an async function body — top-level `await` works and `return value` is the result. ' +
      'Call a tool as `await tools.<name>({...args})`; a JSON tool answer arrives parsed, any other as a string. A failed call throws, so `try/catch` works. ' +
      '`console.log(...)` lines come back as logs. No timers, fetch, require or modules. ' +
      `Available tools: ${available.length ? available.join(', ') : '(none)'}. ` +
      `At most ${MAX_CODEMODE_CALLS} tool calls and ${CODEMODE_TIMEOUT_MS / 1000} s per script; return only what you need (the answer is clipped to ${TOOL_RESULT_MAX_CHARS} characters).`,
    parameters: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: `The async function body to run, at most ${MAX_CODEMODE_CODE_BYTES} bytes.`,
        },
      },
      required: ['code'],
      additionalProperties: false,
    },
    async execute(toolCallId, params, signal): Promise<AgentToolResult<unknown>> {
      const code = (params as { code?: unknown } | null)?.code
      if (typeof code !== 'string' || !code.trim()) {
        throw new Error(`${CODEMODE_TOOL} needs a non-empty \`code\` string. Nothing ran.`)
      }
      if (new TextEncoder().encode(code).length > MAX_CODEMODE_CODE_BYTES) {
        throw new Error(`${CODEMODE_TOOL} code exceeds ${MAX_CODEMODE_CODE_BYTES} bytes. Nothing ran.`)
      }
      const interrupted = new AbortController()
      const abort = () => interrupted.abort(signal?.reason)
      if (signal?.aborted) interrupted.abort(signal.reason)
      else signal?.addEventListener('abort', abort, { once: true })

      let calls = 0
      // One wrap per outer call: the inner scope belongs to this script, never to
      // the turn, and no two calls of one script may address the same record.
      const inner = options.tools.map((tool) => wrap(tool))
      const tools: CodemodeSandboxTool[] = inner.map((tool) => ({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        ...(tool.parameters ? { inputSchema: tool.parameters as unknown } : {}),
        async execute(args) {
          calls += 1
          if (calls > MAX_CODEMODE_CALLS) {
            throw new Error(`tool call limit of ${MAX_CODEMODE_CALLS} reached`)
          }
          // The outer call's id seeds each inner call's id, so a duplicate
          // delivery of the same script meets its own journal records.
          const result = await tool.execute(`${toolCallId}#cm${calls}`, (args ?? {}) as object, interrupted.signal)
          const text = agentToolText(result)
          if (result.isError === true) throw new Error(text || `${tool.name} failed`)
          try {
            return JSON.parse(text)
          } catch {
            return text
          }
        },
      }))

      let outcome: CodemodeSandboxResult
      try {
        outcome = await options.host.run(code, tools, {
          ...(interrupted.signal ? { signal: interrupted.signal } : {}),
          timeoutMs: CODEMODE_TIMEOUT_MS,
          memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
        })
      } finally {
        signal?.removeEventListener('abort', abort)
      }

      const payload = {
        result: outcome.ok ? (outcome.value ?? null) : null,
        logs: outcome.output
          .map((item) => (item.type === 'text' ? item.text ?? '' : `[image: ${item.mimeType ?? 'image'}]`))
          .join('\n'),
        calls: outcome.calls.map((call) => `${call.name}:${call.status}`),
        ...(outcome.ok ? {} : { error: `${outcome.error.kind}: ${outcome.error.message}` }),
      }
      return {
        content: [{ type: 'text', text: clipToolResult(JSON.stringify(payload, null, 2)) }],
        details: { codemode: outcome.ok ? 'ok' : 'failed', calls: outcome.calls.length },
        ...(outcome.ok ? {} : { isError: true }),
      }
    },
  }
}
