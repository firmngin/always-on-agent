/**
 * MCP tools mapped into pi AgentTool[], plus the shared tool-output helpers
 * (safeJson / summarize, moved here from src/index.ts — the loop and the
 * stream adapter share them).
 *
 * pi's Tool.parameters accepts ANY JSON Schema object (pi-schema validates
 * plain JSON Schema directly, with coercion), so MCP tool
 * inputSchema maps through as-is — no TypeBox conversion needed. Argument
 * validation/coercion happens in pi's loop before execute() runs; thrown errors become isError tool results the model
 * can react to.
 *
 * The McpClient itself stays in src/index.ts (existing MCP-over-HTTP client);
 * this module only wraps it, so it imports the client as a type only.
 */

import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import type { McpClient } from '../index'
import type { ToolEvidenceLedger } from '../runtime/tool-evidence'

export interface McpTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  /** MCP tool annotations (hints; `destructiveHint` is used to require approval). */
  annotations?: Record<string, unknown>
}

/** Parse a JSON argument string; non-object or invalid JSON becomes {} (same semantics as before). */
export function safeJson(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value || '{}')
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** One-line capped preview of a tool output for the tool.result event payload. */
export function summarize(value: string): string {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  return text.length > 240 ? `${text.slice(0, 240)}…` : text
}

/**
 * Map every MCP tool the client listed into a pi AgentTool. execute() resolves
 * through mcp.call: thrown MCP errors (including isError results) propagate to
 * pi's loop, which turns them into isError tool results.
 *
 * Every outcome is recorded in the turn's evidence ledger, including failures: a
 * monitor that reports a gap has to prove it actually attempted the read, and an
 * observation only counts when its value came from a success.
 */
export function mapMcpTools(client: McpClient, evidence?: ToolEvidenceLedger): AgentTool[] {
  return client.tools.map((tool): AgentTool => {
    const name = tool.name
    // A destructive tool announces itself as such (an untrusted hint, believed
    // only in the safe direction): its calls run one at a time and the engine
    // asks the owner before one runs.
    const destructive = tool.annotations?.destructiveHint === true
    return {
      name,
      label: name,
      description: tool.description || '',
      parameters: isRecord(tool.inputSchema) ? tool.inputSchema : { type: 'object' },
      ...(destructive ? { executionMode: 'sequential' as const } : {}),
      async execute(
        _toolCallId: string,
        params: unknown,
        _signal?: AbortSignal,
        onUpdate?: (partial: AgentToolResult<any>) => void,
      ): Promise<AgentToolResult<any>> {
        try {
          // The server's own progress notifications become the running call's
          // `tool.progress` text: they are the only thing this tool knows while it
          // waits. `callRich` is the real client's method; a minimal fake that
          // only implements the plain text `call` keeps working.
          const args = isRecord(params) ? params : {}
          const progress = onUpdate
            ? (text: string) => onUpdate({ content: [{ type: 'text', text }], details: {} })
            : undefined
          const rich = typeof client.callRich === 'function'
            ? await client.callRich(name, args, progress)
            : { text: await client.call(name, args, progress), images: [] as Array<{ mimeType: string, data: string }> }
          const output = rich.images.length
            ? [rich.text, ...rich.images.map((image) => `[image: ${image.mimeType}]`)].filter(Boolean).join('\n')
            : rich.text
          evidence?.record(name, 'success', output)
          return {
            content: [
              { type: 'text' as const, text: output },
              ...rich.images.map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType })),
            ],
            details: {},
          }
        } catch (error) {
          evidence?.record(name, 'failure', error instanceof Error ? error.message : String(error))
          throw error
        }
      },
    }
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
