/**
 * web_search / web_fetch through OpenRouter's server tools (Beta).
 *
 * OpenRouter exposes web search and web fetch as server tools on its Responses
 * API (`POST {base}/responses`): the request names the tool in `tools` as
 * `{ type: 'openrouter:web_search' }` or `{ type: 'openrouter:web_fetch' }`, and
 * the non-streaming answer carries an `output` array whose last `message` item
 * holds `output_text` content parts. The nested call is billed by the workspace's
 * own provider key, like any other provider request, and is charged to the turn's
 * essential subrequest budget.
 *
 * Only the engine decides whether these tools exist: they are offered only when
 * the agent's provider is OpenRouter AND the owner's `web_tools_enabled` switch
 * is on. Every response body is treated as untrusted: a non-ok status is reported
 * by status code alone (never the body), and the extracted text is bounded.
 */

import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import { WEB_FETCH_TOOL, WEB_SEARCH_TOOL } from './agent-tools'
import { providerIsOpenRouter } from './image-generation'
import { fetchWithBudget, type SubrequestBudget } from '../runtime/subrequest-budget'
import type { ModelConnection } from './stream-fn'

/** One web tool call may wait this long before it is aborted. */
export const WEB_TOOL_TIMEOUT_MS = 45_000
/** Characters of the nested model's answer kept for the tool result. */
export const WEB_TOOL_RESULT_LIMIT = 16_000
export const WEB_SEARCH_MAX_QUERY_CHARS = 500

export interface WebToolsOptions {
  connection: ModelConnection
  provider?: string
  baseUrl: string
  model: string
  budget: SubrequestBudget
  signal?: AbortSignal
}

/** Both OpenRouter server tools, offered together when the switch is on. */
export function createWebTools(options: WebToolsOptions): AgentTool[] {
  return [
    {
      name: WEB_SEARCH_TOOL,
      label: WEB_SEARCH_TOOL,
      description:
        'Search the web for current information, recent events or live facts through OpenRouter\'s web search server tool. ' +
        'Use it when the answer depends on what is on the web now; cite the source URLs in your answer.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: `What to search the web for (max ${WEB_SEARCH_MAX_QUERY_CHARS} characters).`,
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = (params ?? {}) as { query?: unknown }
        const query = typeof input.query === 'string' ? input.query.trim() : ''
        if (!query) throw new Error(`${WEB_SEARCH_TOOL} needs a non-empty search query`)
        if (query.length > WEB_SEARCH_MAX_QUERY_CHARS) {
          throw new Error(`${WEB_SEARCH_TOOL} query is too long (max ${WEB_SEARCH_MAX_QUERY_CHARS} characters)`)
        }
        const text = await callResponses(
          options,
          'openrouter:web_search',
          `Use the web_search tool to search the web for the query below and return a grounded, factual summary of the results, including the source URLs you used.\n\nQuery: ${query}`,
          'Web search',
        )
        return { content: [{ type: 'text', text }], details: {} }
      },
    },
    {
      name: WEB_FETCH_TOOL,
      label: WEB_FETCH_TOOL,
      description:
        'Fetch a web page through OpenRouter\'s web fetch server tool and return its extracted main content. ' +
        'Use it when the owner gives a URL to read or a search result needs the full page; cite the source URL in your answer.',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The http or https URL to fetch.',
          },
        },
        required: ['url'],
        additionalProperties: false,
      },
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = (params ?? {}) as { url?: unknown }
        const raw = typeof input.url === 'string' ? input.url.trim() : ''
        if (!raw) throw new Error(`${WEB_FETCH_TOOL} needs a URL`)
        let parsed: URL
        try {
          parsed = new URL(raw)
        } catch {
          throw new Error(`${WEB_FETCH_TOOL} needs a valid http or https URL`)
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`${WEB_FETCH_TOOL} only fetches http or https URLs`)
        }
        if (parsed.username || parsed.password) {
          throw new Error(`${WEB_FETCH_TOOL} does not accept URLs with credentials`)
        }
        const text = await callResponses(
          options,
          'openrouter:web_fetch',
          `Use the web_fetch tool to fetch the URL below and return the extracted main content.\n\nURL: ${raw}`,
          'Web fetch',
        )
        return { content: [{ type: 'text', text }], details: {} }
      },
    },
  ]
}

async function callResponses(
  options: WebToolsOptions,
  serverTool: 'openrouter:web_search' | 'openrouter:web_fetch',
  input: string,
  failureLabel: string,
): Promise<string> {
  const base = String(options.baseUrl || options.connection.baseUrl || '').trim().replace(/\/+$/, '')
  if (!base || !providerIsOpenRouter(options.provider, base)) {
    throw new Error(`${failureLabel} is not available: this agent's provider is not OpenRouter`)
  }
  const timeout = AbortSignal.timeout(WEB_TOOL_TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const response = await fetchWithBudget(options.budget, `${base}/responses`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${options.connection.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: options.model,
      input,
      tools: [{ type: serverTool }],
    }),
    signal,
  }, 'essential')
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`${failureLabel} failed (HTTP ${response.status})`)
  }
  const body = await response.json().catch(() => null)
  const text = outputText(body)
  if (!text) throw new Error(`${failureLabel} returned no answer`)
  return capText(text)
}

/** The last `message` output item's `output_text` parts, joined. */
function outputText(body: unknown): string {
  const output = (body as { output?: unknown } | null)?.output
  if (!Array.isArray(output)) return ''
  const message = [...output].reverse().find((item) => (item as { type?: unknown } | null)?.type === 'message') as
    | { content?: unknown }
    | undefined
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => (part as { type?: unknown } | null)?.type === 'output_text' && typeof (part as { text?: unknown }).text === 'string')
    .map((part) => String((part as { text: string }).text))
    .join('\n')
    .trim()
}

function capText(text: string): string {
  return text.length > WEB_TOOL_RESULT_LIMIT ? `${text.slice(0, WEB_TOOL_RESULT_LIMIT)}\n…[truncated]` : text
}
