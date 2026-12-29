/**
 * The local MCP server (Streamable HTTP, JSON-RPC over POST /mcp).
 *
 * An external MCP client (Claude, ChatGPT, ...) calls `run_agent` on this
 * runtime and the turn runs locally through the channel intake: the same
 * provider, history and SQLite the /chats console uses, with no Firmngin
 * backend and no outbound MCP. Stateless: no session id, no server-initiated
 * stream, so GET/HEAD answer 405 as the transport allows.
 */

import { randomUUID } from 'node:crypto'
import { readBoundedRequestBody, RequestBodyTooLargeError } from '../../../worker-cf/src/runtime/bounded-body.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import type { ChannelAgentConfig } from './config.ts'
import type { ChannelIntake } from './intake.ts'

const APP = 'mcp'
const THREAD = /^[a-zA-Z0-9_-]{1,80}$/
const MESSAGE_ID = /^[a-zA-Z0-9_-]{1,80}$/
const BODY_LIMIT = 32 * 1024
const PROTOCOL_VERSION = '2025-03-26'

const TOOLS = [
  {
    name: 'run_agent',
    description: 'Send one message to the always-on agent and return its answer. Omit `thread` to use the default conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The message for the agent.' },
        thread: { type: 'string', description: 'Optional thread id ([a-zA-Z0-9_-], up to 80 chars).' },
        id: { type: 'string', description: 'Optional client message id for retries ([a-zA-Z0-9_-], up to 80 chars).' },
      },
      required: ['prompt'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: 'list_agents',
    description: 'List the local agents an MCP client can send work to.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
]

export interface LocalMcpOptions {
  db: D1DatabaseLike
  intake: ChannelIntake
  getConfig: () => ChannelAgentConfig
  token: string
  log?: (line: string) => void
}

export function createLocalMcp(options: LocalMcpOptions): (request: Request) => Promise<Response> {
  const { intake, getConfig } = options

  const json = (payload: unknown, status = 200) => Response.json(payload, {
    status,
    headers: { 'cache-control': 'no-store' },
  })
  const rpcResult = (id: unknown, result: unknown) => json({ jsonrpc: '2.0', id, result })
  const rpcError = (id: unknown, code: number, message: string) => json({ jsonrpc: '2.0', id, error: { code, message } })

  async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string, isError?: boolean }> {
    if (name === 'list_agents') {
      const config = getConfig()
      return {
        text: JSON.stringify([{ id: config.id, name: config.name, model: config.model, provider: config.provider ?? null }]),
      }
    }
    if (name !== 'run_agent') return { text: `Unknown tool: ${name}`, isError: true }
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
    if (!prompt) return { text: 'prompt must be a non-empty string', isError: true }
    const thread = args.thread === undefined ? 'default' : args.thread
    if (typeof thread !== 'string' || !THREAD.test(thread)) {
      return { text: 'thread must match [a-zA-Z0-9_-]{1,80}', isError: true }
    }
    const messageId = args.id === undefined ? randomUUID() : args.id
    if (typeof messageId !== 'string' || !MESSAGE_ID.test(messageId)) {
      return { text: 'id must match [a-zA-Z0-9_-]{1,80}', isError: true }
    }
    const result = await intake.handle({
      app: APP,
      channelId: JSON.stringify([thread]),
      messageId,
      text: prompt,
    })
    if (result.status === 'duplicate') return { text: 'Duplicate message id: no new answer.' }
    if (result.status === 'skipped') return { text: 'Empty message.', isError: true }
    return { text: result.text, ...(result.status === 'answered' ? {} : { isError: true }) }
  }

  return async function handle(request: Request): Promise<Response> {
    const method = (request.method || 'GET').toUpperCase()
    if (method !== 'POST') {
      return new Response(JSON.stringify({ error: 'METHOD_NOT_ALLOWED', message: 'Use POST /mcp' }), {
        status: 405,
        headers: { allow: 'POST', 'content-type': 'application/json', 'cache-control': 'no-store' },
      })
    }
    const auth = request.headers.get('authorization') || ''
    if (auth !== `Bearer ${options.token}`) {
      return new Response(JSON.stringify({ error: 'UNAUTHORIZED', message: 'Expected Authorization: Bearer <MCP_TOKEN>' }), {
        status: 401,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'www-authenticate': 'Bearer realm="always-on-mcp"',
        },
      })
    }
    let body: any
    try {
      body = JSON.parse(new TextDecoder().decode(await readBoundedRequestBody(request, BODY_LIMIT)))
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return new Response(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE', message: 'Body must be at most 32 KiB' }), {
          status: 413, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        })
      }
      return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400)
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.method !== 'string') {
      return rpcError(body?.id ?? null, -32600, 'Invalid Request')
    }
    // A notification (no id) is acknowledged with an empty 202 per Streamable HTTP.
    if (body.id === undefined || body.id === null) {
      return new Response(null, { status: 202, headers: { 'cache-control': 'no-store' } })
    }
    const id = body.id
    const params = body.params && typeof body.params === 'object' ? body.params as Record<string, unknown> : {}
    switch (body.method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' && params.protocolVersion
          ? params.protocolVersion
          : PROTOCOL_VERSION
        return rpcResult(id, {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: { name: 'always-on-local-mcp', version: '1.0.0' },
        })
      }
      case 'ping':
        return rpcResult(id, {})
      case 'tools/list':
        return rpcResult(id, { tools: TOOLS })
      case 'tools/call': {
        if (typeof params.name !== 'string' || !params.name) return rpcError(id, -32602, 'name is required')
        const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? params.arguments as Record<string, unknown>
          : {}
        if (!TOOLS.some((tool) => tool.name === params.name)) {
          return rpcError(id, -32602, `Unknown tool: ${params.name}`)
        }
        try {
          const result = await callTool(params.name, args)
          return rpcResult(id, {
            content: [{ type: 'text', text: result.text }],
            ...(result.isError ? { isError: true } : {}),
          })
        } catch (error) {
          options.log?.(`mcp tool ${params.name} failed: ${error instanceof Error ? error.message : String(error)}`)
          return rpcResult(id, {
            content: [{ type: 'text', text: 'The agent could not answer that just now.' }],
            isError: true,
          })
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${body.method}`)
    }
  }
}
