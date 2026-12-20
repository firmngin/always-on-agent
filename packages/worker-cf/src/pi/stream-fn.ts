/**
 * pi StreamFn adapter over the Worker's own BYOK model providers.
 *
 * The provider adapters (OpenAI chat completions + Anthropic Messages
 * streaming) speak the provider wire protocols with the user's own key. On
 * top of them this module implements pi's StreamFn contract
 * (@earendil-works/pi-agent-core): given a normalized pi transcript, call the
 * provider and emit the exact AssistantMessageEvent protocol the pi agent loop
 * expects — `start` first, partial updates, then a terminal
 * `done`/`error` carrying the final AssistantMessage.
 *
 * StreamFn contract (never throws): every request/model/runtime failure is
 * encoded in the returned stream as stopReason "error" + errorMessage on the
 * final AssistantMessage. When the failure is a template ApiError (status +
 * error code), it is additionally preserved as a message diagnostic so the
 * engine can rethrow an equivalent error and runTurn reports the same
 * error_code.
 *
 * BYOK: the provider key lives only in Worker secrets and the current
 * turn binding; it is never logged and never
 * sent anywhere except the model provider endpoint itself.
 */

import {
	contentText,
	createAssistantMessageEventStream,
	getCurrentTools,
	type Api,
	type AssistantMessage,
	type JsonObject,
	type Message,
	type Model,
	type StopReason,
	type TextContent,
	type ThinkingContent,
	type ToolCall,
	type TranscriptContext,
	type Usage,
} from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import { safeJson, type McpTool } from './tools'
import { publicToolName } from './agent-tools'
import { contextMaxTokens } from '../runtime/context-budget'
import { fetchWithBudget, isSubrequestBudgetSpent, SUBREQUEST_BUDGET_ERROR_CODE, type SubrequestBudget } from '../runtime/subrequest-budget'
import { isPlaceholderToken } from '../runtime/endpoints'
import { logDebug } from '../runtime/log'
import { modelRequestDigest } from '../runtime/model-cache'

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly errorCode = '') {
    super(message)
  }
}

export type Role = 'system' | 'user' | 'assistant' | 'tool'

/** One image attached to a user message, as the provider wire protocol carries it. */
export interface ChatImage {
  media_type: string
  data: string
}

export interface ChatMessage {
  role: Role
  content: string
  /** Image blocks on a user message (base64 bytes + media type). */
  images?: ChatImage[]
  tool_calls?: Array<{ id: string, type: 'function', function: { name: string, arguments: string } }>
  tool_call_id?: string
  name?: string
}

export async function* sseDataLines(response: Response, signal?: AbortSignal): AsyncGenerator<string> {
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    if (signal?.aborted) {
      await reader.cancel(signal.reason).catch(() => {})
      throw signal.reason instanceof Error ? signal.reason : new Error('Request aborted')
    }
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line.startsWith('data:')) yield line.slice(5).trim()
    }
  }
}

interface ToolCallAccumulator {
  id: string
  name: string
  arguments: string
}

export interface ModelTurnUsage {
  /** Prompt tokens the provider billed for this request. */
  input: number
  /** Completion tokens it generated. */
  output: number
}

export interface ModelTurnResult {
  content: string
  /** `index` is the provider's own position for the call within the response. */
  toolCalls: Array<{ index: number, id: string, name: string, arguments: string }>
  /** Provider-reported token counts; zeroed when the provider did not report them. */
  usage: ModelTurnUsage
  /** Answer window: first content token -> last, so the dashboard can show tokens/second. */
  generationMs: number
}

export type ModelProtocol = 'openai' | 'anthropic'

/**
 * Raw JSON-argument text the model is still writing, handed to the caller in
 * batches instead of one event per fragment: a provider that streams a call one
 * character at a time must not cost one event per character.
 */
export const TOOL_CALL_DELTA_MIN_CHARS = 32

export interface ToolCallDelta {
  /** The provider's own index for this call within the response. */
  index: number
  id: string
  name: string
  /** A slice of the raw JSON argument text, exactly as the model wrote it. */
  argumentsDelta: string
}

/**
 * Buffers the argument fragments of each tool call and hands them on once they
 * add up to a readable chunk, or when the response closes. One sink per model
 * request, shared by both protocols so every call emits the same batches.
 */
function createToolCallDeltaSink(emit?: (delta: ToolCallDelta) => Promise<void>) {
  const pending = new Map<number, { id: string, name: string, text: string }>()
  const flush = async (index: number): Promise<void> => {
    const entry = pending.get(index)
    if (!entry || !entry.text || !emit) return
    const argumentsDelta = entry.text
    entry.text = ''
    await emit({ index, id: entry.id, name: entry.name, argumentsDelta })
  }
  return {
    async push(index: number, id: string, name: string, fragment: string): Promise<void> {
      if (!emit || !fragment) return
      // The first fragment of a call is announced at once: it is what creates the
      // call (and its block) in the order the model declared it, whatever the
      // sizes are that follow. Only the text after it is batched by size.
      const opening = !pending.has(index)
      const entry = pending.get(index) ?? { id: '', name: '', text: '' }
      if (id) entry.id = id
      if (name) entry.name = name
      entry.text += fragment
      pending.set(index, entry)
      if (opening || entry.text.length >= TOOL_CALL_DELTA_MIN_CHARS) await flush(index)
    },
    /** Whatever is left of every call, in the order the model declared them. */
    async flushAll(): Promise<void> {
      for (const index of [...pending.keys()].sort((left, right) => left - right)) await flush(index)
    },
  }
}

const ANTHROPIC_PROTOCOL_PROVIDERS = new Set(['anthropic', 'claude-compatible', 'claude'])

/** Model-provider subset of the Worker env binding; applied per invocation. */
export interface ModelRuntimeEnv {
  /** Preferred name. Written by a deploy as a placeholder until the user pastes a key. */
  PROVIDER_MODEL_API_KEY?: string
  /** Legacy name. Still read so a deployment made before the rename keeps working. */
  MODEL_API_KEY?: string
  MODEL_PROVIDER?: string
  MODEL_BASE_URL?: string
  MODEL_MAX_TOKENS?: string
  /** Tokens one provider request may carry (default 24000, clamped). */
  CONTEXT_MAX_TOKENS?: string
}

/**
 * The provider key the runtime may use, or "" when none is configured. A
 * placeholder is not a key: the deploy pre-creates PROVIDER_MODEL_API_KEY so the
 * user only pastes a value, and until they do, `configured` must stay false.
 */
export function resolveModelApiKey(env: ModelRuntimeEnv): string {
  const preferred = String(env.PROVIDER_MODEL_API_KEY || '').trim()
  if (preferred && !isPlaceholderToken(preferred)) return preferred
  const provider = deployedProvider(env)
  if (pinnedProviders.has(provider) || (provider && preferred)) return ''
  const legacy = String(env.MODEL_API_KEY || '').trim()
  return isPlaceholderToken(legacy) ? '' : legacy
}

export interface ModelConnection {
  readonly protocol: ModelProtocol
  readonly baseUrl: string
  readonly apiKey: string
  readonly maxTokens: number
  /** Canonical thinking budget (low|medium|high|xhigh); '' = provider default. */
  readonly reasoningEffort: string
  /** Ceiling on what one provider request may carry (see runtime/context-budget). */
  readonly contextMaxTokens?: number
}

// Hosted providers introduced after legacy deployments require an explicit
// deployment choice and their own PROVIDER_MODEL_API_KEY.
const pinnedProviders = new Map([
  ['netra', 'https://api.netraruntime.com/v1'],
  ['sumopod', 'https://ai.sumopod.com/v1'],
  ['commandcode', 'https://api.commandcode.ai/provider/v1'],
  ['opencode', 'https://opencode.ai/zen/v1'],
])
const pinnedHosts = new Set(Array.from(pinnedProviders.values(), base => new URL(base).hostname))
const providerBases = new Map([
  ...pinnedProviders,
  ['openrouter', 'https://openrouter.ai/api/v1'],
  ['openai-compatible', 'https://api.openai.com/v1'],
  ['claude-compatible', 'https://api.anthropic.com'],
])

export function deployedProvider(env: ModelRuntimeEnv): string {
  const id = String(env.MODEL_PROVIDER || '').trim().toLowerCase()
  return providerBases.has(id) ? id : ''
}

function invalidProvider(): never {
  throw new ApiError(400, 'Check the deployed model provider and the agent provider in Firmngin.', 'MODEL_PROVIDER_INVALID')
}

function compatibleBase(raw: string): string {
  let url: URL
  try { url = new URL(raw) } catch { return invalidProvider() }
  if (url.protocol !== 'https:' || url.username || url.password || raw.includes('?') || raw.includes('#')) {
    invalidProvider()
  }
  return trimSlash(url.href)
}

// Resolve once per turn before connecting to MCP. The endpoint and key stay
// together even while another invocation or sub-agent is streaming.
export function modelConnection(env: ModelRuntimeEnv, claim: {
  provider?: string, model_protocol?: string, model_base_url?: string, reasoning_effort?: string
}): ModelConnection {
  const provider = String(claim.provider || '').trim().toLowerCase()
  const pin = deployedProvider(env)
  const custom = String(env.MODEL_BASE_URL || '').trim()
  let protocol: ModelProtocol
  let baseUrl: string
  if (String(env.MODEL_PROVIDER || '').trim()) {
    if (!pin || provider !== pin) invalidProvider()
    protocol = pin === 'claude-compatible' ? 'anthropic' : 'openai'
    baseUrl = custom && (pin === 'openai-compatible' || pin === 'claude-compatible')
      ? compatibleBase(custom)
      : providerBases.get(pin)!
  } else {
    // Legacy installations predate deployment-level selection. Never send
    // their stored key to a newly supported host on a claim alone.
    if (pinnedProviders.has(provider)) invalidProvider()
    const wire = String(claim.model_protocol || '').trim().toLowerCase()
    const legacy = trimSlash(claim.model_base_url || custom)
    if (legacy && legacy !== trimSlash(custom)) {
      let host: string
      try { host = new URL(legacy).hostname.toLowerCase().replace(/\.$/, '') } catch { return invalidProvider() }
      if (pinnedHosts.has(host)) invalidProvider()
    }
    if (wire === 'anthropic' || wire === 'openai') {
      protocol = wire
    } else {
      protocol = ANTHROPIC_PROTOCOL_PROVIDERS.has(provider) || legacy.includes('anthropic') ? 'anthropic' : 'openai'
    }
    baseUrl = legacy || (protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://openrouter.ai/api/v1')
  }
  const parsed = Number(env.MODEL_MAX_TOKENS)
  const maxTokens = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 8192
  return {
    baseUrl,
    protocol,
    apiKey: resolveModelApiKey(env),
    maxTokens,
    reasoningEffort: normalizeEffort(claim.reasoning_effort),
    contextMaxTokens: contextMaxTokens(env.CONTEXT_MAX_TOKENS),
  }
}

// The backend validates the value; this guard only keeps an unexpected claim
// (or an older backend) from sending a field every provider would reject.
function normalizeEffort(raw: unknown): string {
  const effort = String(raw || '').trim().toLowerCase()
  return effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh' ? effort : ''
}

function trimSlash(value: string): string {
  return String(value || '').replace(/\/+$/, '')
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * One line per stream when a chunk cannot be parsed. A broken provider stream
 * repeats the same failure for every chunk, so only the first one is logged per
 * stream, and the chunk is never logged: it carries the model's own content.
 */
function logDroppedChunk(protocol: ModelProtocol, runId: string | undefined, chunkIndex: number, error: unknown): void {
  console.warn({
    event: 'run.stage', run_id: runId, stage: 'provider_stream_chunk_dropped',
    protocol, chunk_index: chunkIndex,
    reason: (error instanceof Error ? error.message : String(error)).slice(0, 120),
  })
}

export async function callModel(
  budget: SubrequestBudget,
  model: string,
  messages: ChatMessage[],
  tools: McpTool[],
  onDelta: (text: string) => Promise<void>,
  connection: ModelConnection,
  signal?: AbortSignal,
  runId?: string,
  // Provider reasoning deltas (DeepSeek/OpenRouter `reasoning`, Anthropic
  // `thinking_delta`). Optional: a provider that does not reason never calls it.
  onReasoning?: (text: string) => Promise<void>,
  // Raw tool-call argument text while the model writes it, batched.
  onToolCallDelta?: (delta: ToolCallDelta) => Promise<void>,
): Promise<ModelTurnResult> {
  if (connection.protocol === 'anthropic') {
    return callAnthropicModel(budget, model, messages, tools, onDelta, connection, signal, runId, onReasoning, onToolCallDelta)
  }
  return callOpenAIModel(budget, model, messages, tools, onDelta, connection, signal, runId, onReasoning, onToolCallDelta)
}

async function callOpenAIModel(  budget: SubrequestBudget,
  model: string,
  messages: ChatMessage[],
  tools: McpTool[],
  onDelta: (text: string) => Promise<void>,
  connection: ModelConnection,
  signal?: AbortSignal,
  runId?: string,
  onReasoning?: (text: string) => Promise<void>,
  onToolCallDelta?: (delta: ToolCallDelta) => Promise<void>,
): Promise<ModelTurnResult> {
  const base = connection.baseUrl
  // include_usage makes the provider close the stream with a token-count chunk.
  // A host that ignores it simply never reports usage and the count stays 0.
  const body: Record<string, unknown> = { model, messages: toOpenAIMessages(messages), stream: true, stream_options: { include_usage: true } }
  if (connection.reasoningEffort) {
    // OpenRouter-style hosts take the `reasoning` object; OpenAI itself rejects
    // it and takes the top-level `reasoning_effort` field instead.
    if (hostOf(base) === 'api.openai.com') body.reasoning_effort = connection.reasoningEffort
    else body.reasoning = { effort: connection.reasoningEffort }
  }
  if (tools.length) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description || '', parameters: tool.inputSchema || { type: 'object' } },
    }))
  }

  const requestStartedAt = Date.now()
  const response = await fetchWithBudget(budget, `${base}/chat/completions`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${connection.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  }, 'essential')
  if (!response.ok) {
    // Provider diagnostics can echo the key or submitted prompt.
    await response.body?.cancel().catch(() => {})
    const message = `Model provider returned ${response.status}`
    if (response.status === 401 || response.status === 403) {
      throw new ApiError(response.status, message, 'MODEL_AUTH_FAILED')
    }
    throw new ApiError(response.status, message, 'MODEL_REQUEST_FAILED')
  }

  let content = ''
  const calls = new Map<number, ToolCallAccumulator>()
  const toolDeltas = createToolCallDeltaSink(onToolCallDelta)
  const usage: ModelTurnUsage = { input: 0, output: 0 }
  let firstDeltaAt = 0
  // The usage window spans every kind of output (reasoning, answer text, tool
  // arguments): the completion count covers all of them.
  let outputStartedAt = 0
  let outputEndedAt = 0
  const markOutput = () => {
    const now = Date.now()
    if (!outputStartedAt) outputStartedAt = now
    outputEndedAt = now
  }
  let chunkIndex = 0
  let dropped = 0
  for await (const data of sseDataLines(response, signal)) {
    chunkIndex += 1
    if (!data || data === '[DONE]') continue
    let chunk: any
    try {
      chunk = JSON.parse(data)
    } catch (error) {
      dropped += 1
      if (dropped === 1) logDroppedChunk('openai', runId, chunkIndex, error)
      continue
    }
    // The usage chunk closes the stream and carries no choices, so it is read
    // before the delta check.
    if (chunk?.usage) {
      usage.input = Number(chunk.usage.prompt_tokens || 0) || 0
      usage.output = Number(chunk.usage.completion_tokens || 0) || 0
    }
    const delta = chunk?.choices?.[0]?.delta
    if (!delta) continue
    if (typeof delta.content === 'string' && delta.content.length) {
      if (!firstDeltaAt) {
        firstDeltaAt = Date.now()
        logDebug({
          event: 'run.stage',
          run_id: runId,
          stage: 'provider_first_delta',
          duration_ms: firstDeltaAt - requestStartedAt,
        })
      }
      markOutput()
      content += delta.content
      await onDelta(delta.content)
    }
    // Reasoning models stream their thinking on a side channel that never
    // reaches `content`; forward it only when the caller asked for it.
    const reasoning = delta.reasoning_content ?? delta.reasoning
    if (typeof reasoning === 'string' && reasoning.length) markOutput()
    if (onReasoning && typeof reasoning === 'string' && reasoning.length) {
      await onReasoning(reasoning)
    }
    for (const call of delta.tool_calls || []) {
      markOutput()
      const index = Number(call.index ?? 0)
      const current = calls.get(index) || { id: '', name: '', arguments: '' }
      if (call.id) current.id = call.id
      if (call.function?.name) current.name += call.function.name
      if (call.function?.arguments) current.arguments += call.function.arguments
      calls.set(index, current)
      // The arguments are announced while the model is still writing them.
      await toolDeltas.push(index, current.id, current.name, String(call.function?.arguments || ''))
    }
  }
  await toolDeltas.flushAll()
  return {
    content,
    toolCalls: [...calls.entries()].filter(([, call]) => call.name).map(([index, call]) => ({ index, ...call })),
    usage,
    generationMs: outputStartedAt && outputEndedAt ? Math.max(0, outputEndedAt - outputStartedAt) : 0,
  }
}

// ---------------------------------------------------------------------------
// Anthropic Messages adapter
// ---------------------------------------------------------------------------

// Anthropic's Messages API is a different wire protocol from OpenAI chat
// completions: x-api-key auth, a required max_tokens, the system prompt as a
// top-level parameter, tool calls as content blocks, and its own SSE events.
// The internal ChatMessage shape stays OpenAI-ish; these helpers translate in
// both directions so neither engine needs protocol awareness.

function anthropicEndpoint(base: string): string {
  return base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`
}

/**
 * ChatMessage -> the chat-completions request shape. A user message with image
 * blocks travels as a content-parts array (`image_url` data URLs), which is the
 * one shape every OpenAI-compatible vision host reads; every other message
 * stays a plain string and carries no `images` field.
 */
function toOpenAIMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    const wire: Record<string, unknown> = { role: message.role, content: message.content }
    if (message.tool_calls) wire.tool_calls = message.tool_calls
    if (message.tool_call_id) wire.tool_call_id = message.tool_call_id
    if (message.name) wire.name = message.name
    if (message.role === 'user' && message.images?.length) {
      wire.content = [
        ...(message.content ? [{ type: 'text', text: message.content }] : []),
        ...message.images.map((image) => ({
          type: 'image_url',
          image_url: { url: `data:${image.media_type};base64,${image.data}` },
        })),
      ]
    }
    return wire
  })
}

interface AnthropicContentBlock {
  type: string
  text?: string
  id?: string
  name?: string
  input?: Record<string, unknown>
  tool_use_id?: string
  content?: string | Array<{ type: string, text?: string }>
  source?: { type: string, media_type?: string, data?: string }
}

export function toAnthropicMessages(messages: ChatMessage[]): { system: string, messages: Array<{ role: string, content: string | AnthropicContentBlock[] }> } {
  const systemParts: string[] = []
  const out: Array<{ role: string, content: string | AnthropicContentBlock[] }> = []

  for (const message of messages) {
    if (message.role === 'system') {
      if (message.content) systemParts.push(message.content)
      continue
    }
    if (message.role === 'tool') {
      // A tool result must arrive as a user turn holding tool_result blocks.
      // Consecutive tool results merge into one user turn, which is exactly
      // how the OpenAI loop emits them (one per executed call).
      const block: AnthropicContentBlock = {
        type: 'tool_result',
        tool_use_id: message.tool_call_id || '',
        content: message.content || '',
      }
      const previous = out[out.length - 1]
      if (previous && previous.role === 'user' && Array.isArray(previous.content)) {
        previous.content.push(block)
      } else {
        out.push({ role: 'user', content: [block] })
      }
      continue
    }
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const blocks: AnthropicContentBlock[] = []
      if (message.content) blocks.push({ type: 'text', text: message.content })
      for (const call of message.tool_calls) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.function.name,
          input: safeJson(call.function.arguments),
        })
      }
      out.push({ role: 'assistant', content: blocks })
      continue
    }
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    if (role === 'user' && message.images?.length) {
      const blocks: AnthropicContentBlock[] = []
      if (message.content) blocks.push({ type: 'text', text: message.content })
      for (const image of message.images) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: image.media_type, data: image.data },
        })
      }
      out.push({ role, content: blocks })
      continue
    }
    if (message.content) out.push({ role, content: message.content })
  }
  return { system: systemParts.join('\n\n'), messages: out }
}

async function callAnthropicModel(
  budget: SubrequestBudget,
  model: string,
  messages: ChatMessage[],
  tools: McpTool[],
  onDelta: (text: string) => Promise<void>,
  connection: ModelConnection,
  signal?: AbortSignal,
  runId?: string,
  onReasoning?: (text: string) => Promise<void>,
  onToolCallDelta?: (delta: ToolCallDelta) => Promise<void>,
): Promise<ModelTurnResult> {
  const { system, messages: anthropicMessages } = toAnthropicMessages(messages)
  const body: Record<string, unknown> = {
    model,
    max_tokens: connection.maxTokens,
    stream: true,
    messages: anthropicMessages,
  }
  if (system) {
    // Anthropic prompt caching: the system prompt is a cacheable text block, and
    // the last tool definition carries the other breakpoint so the tool list is
    // cached too. A cache marker is only a hint; the request is otherwise unchanged.
    body.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
  }
  if (tools.length) {
    body.tools = tools.map((tool, index) => ({
      name: tool.name,
      description: tool.description || '',
      input_schema: tool.inputSchema || { type: 'object' },
      ...(index === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }))
  }

  const requestStartedAt = Date.now()
  const response = await fetchWithBudget(budget, anthropicEndpoint(connection.baseUrl), {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'x-api-key': connection.apiKey,
      'anthropic-version': '2023-06-01',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal,
  }, 'essential')
  if (!response.ok) {
    // Provider diagnostics can echo the key or submitted prompt.
    await response.body?.cancel().catch(() => {})
    const message = `Model provider returned ${response.status}`
    if (response.status === 401 || response.status === 403) {
      throw new ApiError(response.status, message, 'MODEL_AUTH_FAILED')
    }
    throw new ApiError(response.status, message, 'MODEL_REQUEST_FAILED')
  }

  let content = ''
  // tool_use blocks stream their arguments as input_json_delta fragments, so
  // each accumulator holds the growing JSON string until its block stops.
  const calls = new Map<number, ToolCallAccumulator>()
  const toolDeltas = createToolCallDeltaSink(onToolCallDelta)
  const usage: ModelTurnUsage = { input: 0, output: 0 }
  let activeToolIndex = -1
  let firstDeltaAt = 0
  // The usage window spans every kind of output (reasoning, answer text, tool
  // arguments): the completion count covers all of them.
  let outputStartedAt = 0
  let outputEndedAt = 0
  const markOutput = () => {
    const now = Date.now()
    if (!outputStartedAt) outputStartedAt = now
    outputEndedAt = now
  }
  let chunkIndex = 0
  let dropped = 0
  for await (const data of sseDataLines(response, signal)) {
    chunkIndex += 1
    if (!data) continue
    let chunk: any
    try {
      chunk = JSON.parse(data)
    } catch (error) {
      dropped += 1
      if (dropped === 1) logDroppedChunk('anthropic', runId, chunkIndex, error)
      continue
    }
    if (chunk?.type === 'message_start') {
      // Prompt tokens are known up front; output arrives with message_delta.
      usage.input = Number(chunk?.message?.usage?.input_tokens || 0) || 0
      usage.output = Number(chunk?.message?.usage?.output_tokens || 0) || 0
      continue
    }
    if (chunk?.type === 'message_delta') {
      const output = Number(chunk?.usage?.output_tokens || 0) || 0
      if (output) usage.output = output
      continue
    }
    if (chunk?.type === 'content_block_start') {
      const block = chunk?.content_block
      if (block?.type === 'tool_use') {
        activeToolIndex = Number(chunk.index ?? 0)
        calls.set(activeToolIndex, {
          id: block.id || `tool_${activeToolIndex}`,
          name: block.name || '',
          arguments: '',
        })
      }
      continue
    }
    if (chunk?.type === 'content_block_delta') {
      const delta = chunk?.delta
      if (delta?.type === 'text_delta' && delta.text) {
        if (!firstDeltaAt) {
          firstDeltaAt = Date.now()
          logDebug({
            event: 'run.stage',
            run_id: runId,
            stage: 'provider_first_delta',
            duration_ms: firstDeltaAt - requestStartedAt,
          })
        }
        content += delta.text
        markOutput()
        await onDelta(delta.text)
      } else if (delta?.type === 'thinking_delta' && delta.thinking) {
        markOutput()
        if (onReasoning) await onReasoning(delta.thinking)
      } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
        markOutput()
        const current = calls.get(activeToolIndex)
        if (current) {
          current.arguments += delta.partial_json
          await toolDeltas.push(activeToolIndex, current.id, current.name, delta.partial_json)
        }
      }
      continue
    }
    if (chunk?.type === 'content_block_stop') {
      activeToolIndex = -1
      continue
    }
    if (chunk?.type === 'message_stop') break
  }
  await toolDeltas.flushAll()
  return {
    content,
    toolCalls: [...calls.entries()].filter(([, call]) => call.name).map(([index, call]) => ({ index, ...call })),
    usage,
    generationMs: outputStartedAt && outputEndedAt ? Math.max(0, outputEndedAt - outputStartedAt) : 0,
  }
}

// ---------------------------------------------------------------------------
// pi StreamFn (the pi agent loop calls this per assistant response)
// ---------------------------------------------------------------------------

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

/** One run's memoised model replies, keyed by the request digest. */
export interface ModelStepReplay {
  /** The cached reply for this request, when an earlier attempt recorded one. */
  lookup(digest: string): AssistantMessage | undefined
  /** Records a live success so a later attempt can replay it; never throws. */
  record(digest: string, message: AssistantMessage): Promise<void>
}

export interface StreamFnConfig {
  /** Invocation budget every provider request is charged to. */
  budget: SubrequestBudget
  connection: ModelConnection
  signal?: AbortSignal
  runId?: string
  /** Per-step response memoisation; null/absent disables it for this turn. */
  modelCache?: ModelStepReplay | null
}

/**
 * Capture the connection for this turn, including any child model calls.
 */
export function createStreamFn(config: StreamFnConfig): StreamFn {
  return (model, context) => {
    const stream = createAssistantMessageEventStream()
    void streamModelResponse(model, context, config, stream)
    return stream
  }
}

async function streamModelResponse(
  model: Model<Api>,
  context: TranscriptContext,
  config: StreamFnConfig,
  stream: ReturnType<typeof createAssistantMessageEventStream>,
): Promise<void> {
  const partial: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: EMPTY_USAGE,
    stopReason: 'pending',
    timestamp: Date.now(),
  }
  try {
    // pi puts the system prompt and tool declarations in the transcript's
    // system messages (normalizeContext / declareToolChanges); the declared
    // tools are what the model may call this response.
    const tools = getCurrentTools(context.messages).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: isRecord(tool.parameters) ? tool.parameters : { type: 'object' as const },
    }))
    // The transcript was already bounded by the loop's `transformContext` hook
    // (runtime/context-budget), so this only flattens pi's message shape back
    // to the wire shape.
    const messages = toChatMessages(context.messages)

    // Protocol: start always precedes partial updates.
    stream.push({ type: 'start', partial })

    // Per-step model memoisation: a re-dispatched run computes the same digest
    // for a request it already got an answer to, and replays that answer through
    // the same event protocol instead of paying the provider again.
    const cache = config.modelCache ?? null
    let digest = ''
    if (cache) {
      try {
        digest = await modelRequestDigest({
          model: model.id,
          protocol: config.connection.protocol,
          messages: context.messages,
          tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
        })
      } catch {
        digest = ''
      }
    }
    const cached = cache && digest ? cache.lookup(digest) : undefined
    if (cached && cached.role === 'assistant' && Array.isArray(cached.content)) {
      replayCachedResponse(stream, partial, cached)
      return
    }

    let textIndex = -1
    // Reasoning arrives before the answer on thinking models, so both block
    // indexes are allocated on demand instead of assuming position 0.
    let thinkingIndex = -1
    // Tool calls are streamed as they are written: the block is created on the
    // first argument fragment, so the loop (and the dashboard behind it) hears
    // about the call while the model is still writing its arguments.
    const streamed = new Map<number, { contentIndex: number, id: string, name: string, text: string }>()
    const result = await callModel(config.budget, model.id, messages, tools, async (text) => {
      if (textIndex < 0) {
        partial.content.push({ type: 'text', text: '' } as TextContent)
        textIndex = partial.content.length - 1
        stream.push({ type: 'text_start', contentIndex: textIndex, partial })
      }
      const block = partial.content[textIndex] as TextContent
      block.text += text
      stream.push({ type: 'text_delta', contentIndex: textIndex, delta: text, partial })
    }, config.connection, config.signal, config.runId, async (text) => {
      if (thinkingIndex < 0) {
        partial.content.push({ type: 'thinking', thinking: '' } as ThinkingContent)
        thinkingIndex = partial.content.length - 1
        stream.push({ type: 'thinking_start', contentIndex: thinkingIndex, partial })
      }
      const block = partial.content[thinkingIndex] as ThinkingContent
      block.thinking += text
      stream.push({ type: 'thinking_delta', contentIndex: thinkingIndex, delta: text, partial })
    }, async ({ index, id, name, argumentsDelta }) => {
      let entry = streamed.get(index)
      if (!entry) {
        // The same id the final block will carry, so `tool.call.delta`,
        // `tool.call` and `tool.result` name one call even when the provider
        // leaves the id out.
        const callId = id || `call_${index}_${name}`
        entry = { contentIndex: partial.content.length, id: callId, name, text: '' }
        streamed.set(index, entry)
        partial.content.push({ type: 'toolCall', id: callId, name, arguments: {} } as ToolCall)
        stream.push({ type: 'toolcall_start', contentIndex: entry.contentIndex, partial })
      }
      const open = partial.content[entry.contentIndex] as ToolCall
      if (id && open.id !== id) open.id = id
      entry.text += argumentsDelta
      stream.push({ type: 'toolcall_delta', contentIndex: entry.contentIndex, delta: argumentsDelta, partial })
    })
    if (thinkingIndex >= 0) {
      stream.push({
        type: 'thinking_end',
        contentIndex: thinkingIndex,
        content: (partial.content[thinkingIndex] as ThinkingContent).thinking,
        partial,
      })
    }
    if (textIndex >= 0) {
      stream.push({ type: 'text_end', contentIndex: textIndex, content: (partial.content[textIndex] as TextContent).text, partial })
    }

    // pi tool calls carry parsed argument objects; arguments that are not a
    // JSON object become argumentsError so the loop's validation fails the
    // call with a clear message the model can act on.
    result.toolCalls.forEach((call) => {
      const id = call.id || `call_${call.index}_${call.name}`
      let args: JsonObject = {}
      let argsError: string | undefined
      try {
        const parsed = JSON.parse(call.arguments || '{}')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed
        } else {
          argsError = 'The model\'s arguments were not a JSON object'
        }
      } catch (error) {
        argsError = error instanceof Error ? error.message : 'The model\'s arguments were not valid JSON'
      }
      const block: ToolCall = {
        type: 'toolCall',
        id,
        name: call.name,
        arguments: args,
        ...(argsError ? { argumentsError: argsError } : {}),
      }
      // A call whose arguments streamed already owns its block; one that streamed
      // nothing (an empty argument object) still gets its start here.
      const opened = streamed.get(call.index)
      if (opened) {
        partial.content[opened.contentIndex] = block
        stream.push({ type: 'toolcall_end', contentIndex: opened.contentIndex, toolCall: block, partial })
        return
      }
      const contentIndex = partial.content.length
      stream.push({ type: 'toolcall_start', contentIndex, partial })
      partial.content.push(block)
      stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial })
    })

    const stopReason: StopReason = result.toolCalls.length ? 'toolUse' : 'stop'
    partial.stopReason = stopReason
    // The provider's own token counts, when it reported them: the engine turns
    // them into the usage event the dashboard reads for tokens/second.
    partial.usage = {
      ...EMPTY_USAGE,
      input: result.usage.input,
      output: result.usage.output,
      totalTokens: result.usage.input + result.usage.output,
    }
    // Persist the completed reply before the loop sees it: if this invocation dies
    // during the tool batch that follows, the next attempt replays this step
    // instead of paying for it again. Best effort — a failed write is a cache
    // miss later, never a failed stream.
    if (cache && digest && !config.signal?.aborted) {
      try {
        await cache.record(digest, structuredClone(partial))
      } catch {
        // The reply is already complete; memoisation must not fail the turn.
      }
    }
    stream.push({ type: 'done', reason: stopReason === 'toolUse' ? 'toolUse' : 'stop', message: partial })
  } catch (error) {
    // StreamFn contract: never throw — encode the failure in the stream.
    const errorMessage = error instanceof Error ? error.message : String(error)
    partial.stopReason = 'error'
    partial.errorMessage = errorMessage
    if (error instanceof ApiError) {
      // Preserve status + error code for the engine to reconstruct, so runTurn
      // reports the same error_code.
      partial.diagnostics = [{
        type: 'model_request_failed',
        timestamp: Date.now(),
        error: { name: 'ApiError', message: errorMessage },
        details: { status: error.status, errorCode: error.errorCode },
      }]
    } else if (isSubrequestBudgetSpent(error)) {
      // Not a provider fault: this step could not be paid for. The code is what
      // lets the engine end the turn with the text it already has instead of
      // failing the whole run.
      partial.diagnostics = [{
        type: 'model_request_failed',
        timestamp: Date.now(),
        error: { name: 'SubrequestBudgetExhaustedError', message: errorMessage },
        details: { status: 0, errorCode: SUBREQUEST_BUDGET_ERROR_CODE },
      }]
    }
    stream.push({ type: 'error', reason: 'error', error: partial })
  }
}

/**
 * Replays a cached assistant message through the stream event protocol (`start`
 * is already pushed): one start/delta/end per content block in order, then
 * `done` with a fresh copy of the cached message. The loop and the engine's
 * event mapping therefore see the same events a live provider response gets.
 */
function replayCachedResponse(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  partial: AssistantMessage,
  cached: AssistantMessage,
): void {
  const message: AssistantMessage = structuredClone(cached)
  for (const block of message.content) {
    if (block.type === 'text') {
      const contentIndex = partial.content.length
      partial.content.push({ type: 'text', text: '' } as TextContent)
      stream.push({ type: 'text_start', contentIndex, partial })
      if (block.text) {
        ;(partial.content[contentIndex] as TextContent).text = block.text
        stream.push({ type: 'text_delta', contentIndex, delta: block.text, partial })
      }
      stream.push({ type: 'text_end', contentIndex, content: block.text, partial })
      continue
    }
    if (block.type === 'thinking') {
      const contentIndex = partial.content.length
      partial.content.push({ type: 'thinking', thinking: '' } as ThinkingContent)
      stream.push({ type: 'thinking_start', contentIndex, partial })
      if (block.thinking) {
        ;(partial.content[contentIndex] as ThinkingContent).thinking = block.thinking
        stream.push({ type: 'thinking_delta', contentIndex, delta: block.thinking, partial })
      }
      stream.push({ type: 'thinking_end', contentIndex, content: block.thinking, partial })
      continue
    }
    if (block.type === 'toolCall') {
      const contentIndex = partial.content.length
      partial.content.push({ type: 'toolCall', id: block.id, name: block.name, arguments: {} } as ToolCall)
      stream.push({ type: 'toolcall_start', contentIndex, partial })
      partial.content[contentIndex] = { ...block }
      stream.push({ type: 'toolcall_delta', contentIndex, delta: JSON.stringify(block.arguments ?? {}), partial })
      stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial })
    }
  }
  const hasToolCalls = message.content.some((block) => block.type === 'toolCall')
  const reason: Extract<StopReason, 'stop' | 'length' | 'toolUse'> = hasToolCalls || message.stopReason === 'toolUse'
    ? 'toolUse'
    : message.stopReason === 'length' ? 'length' : 'stop'
  message.stopReason = reason
  stream.push({ type: 'done', reason, message })
}

/** Flatten a pi transcript back into the OpenAI-ish ChatMessage shape both adapters speak. */
function toChatMessages(messages: Message[]): ChatMessage[] {
  const out: ChatMessage[] = []
  for (const message of messages) {
    if (message.role === 'system') {
      // A tool-delta system message carries the declarations pi compares against,
      // not prompt text: `getCurrentTools` replays them, and an empty system row
      // mid-conversation is what some OpenAI-compatible servers reject.
      const text = contentText(message.content)
      if (text) out.push({ role: 'system', content: text })
    } else if (message.role === 'user') {
      const images: ChatImage[] = []
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block?.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
            images.push({ media_type: block.mimeType, data: block.data })
          }
        }
      }
      out.push({ role: 'user', content: contentText(message.content), ...(images.length ? { images } : {}) })
    } else if (message.role === 'assistant') {
      const text = contentText(message.content)
      const toolCalls = message.content.filter((block): block is ToolCall => block.type === 'toolCall')
      if (toolCalls.length) {
        out.push({
          role: 'assistant',
          content: text,
          tool_calls: toolCalls.map((block) => ({
            id: block.id,
            type: 'function' as const,
            function: { name: publicToolName(block.name), arguments: JSON.stringify(block.arguments) },
          })),
        })
      } else if (text) {
        // Empty assistant turns are dropped: several providers reject them, and
        // the Anthropic adapter already skipped them.
        out.push({ role: 'assistant', content: text })
      }
    } else if (message.role === 'toolResult') {
      out.push({ role: 'tool', tool_call_id: message.toolCallId, content: contentText(message.content) })
    }
  }
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
