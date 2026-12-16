/**
 * spawn_subagent: the model decides when a piece of work is better split off.
 *
 * Depth is one — the sub-agent gets the parent's tools (the MCP scopes are
 * read-only, so the clone is read-only too) but NOT this tool, so it cannot
 * spawn a third level. Each spawn costs real model calls, so a run may spawn
 * `maxCalls` times and each sub-agent may run `maxTurns` assistant turns; both
 * spend from the same invocation subrequest budget as the parent.
 *
 * The nested loop is injected (`runTask`) so the tool contract — limits,
 * validation, truncation — is testable without a provider.
 */

import {
  runAgentLoop,
  type AgentLoopConfig,
  type AgentTool,
  type AgentToolResult,
} from '@earendil-works/pi-agent-core'
import { contentText, type Api, type AssistantMessage, type Message, type Model } from '@earendil-works/pi-ai'
import { createStreamFn, type ModelConnection } from './stream-fn'
import { withSkillUnlocks, type SkillDefinition, type SkillUnlockTable } from './skills'
import { publicToolName, sameStepUnlockText, unresolvedToolText } from './agent-tools'
import { boundTranscriptMessages } from '../runtime/context-budget'
import type { SubrequestBudget } from '../runtime/subrequest-budget'

/** One spawn may run this many assistant turns before the loop is cut. */
export const SUBAGENT_MAX_TURNS = 3
/** Spawns allowed per run (each one is a whole nested conversation). */
export const SUBAGENT_MAX_CALLS = 2
/** The parent gets a summary, not the sub-agent's transcript. */
export const SUBAGENT_RESULT_LIMIT = 4000

export type SubagentRunner = (task: string, onProgress?: (text: string) => void) => Promise<string>

export interface SpawnSubagentOptions {
  runTask: SubagentRunner
  maxCalls?: number
}

export interface SubagentRunnerOptions {
  /** Parent system prompt: the sub-agent inherits the same platform + owner rules. */
  systemPrompt: string
  /**
   * The parent's delegable tools, UNWRAPPED. `wrapTool` journals them for the
   * child's own scope: a spawn holds a slot of the parent's scope for its whole
   * lifetime, so the child may not take slots from it (that is a deadlock at the
   * cap), and it must still be fenced by the same journal.
   */
  tools: AgentTool[]
  /** Journals a tool for one spawn and gates it through that spawn's own scope. */
  wrapTool?: (tool: AgentTool) => AgentTool
  /**
   * The skills a spawn may load, and the paid tools each unlocks. A spawn builds its
   * own `load_skill` over its own list, so a child's unlock reaches neither the
   * parent nor another spawn.
   */
  skills?: SkillDefinition[]
  unlocks?: SkillUnlockTable
  /** Paid tools, unwrapped: each spawn wraps them around its own scope. */
  locks?: ReadonlyMap<string, AgentTool>
  model: Model<Api>
  connection: ModelConnection
  budget: SubrequestBudget
  runId?: string
  signal?: AbortSignal
  maxTurns?: number
}

const SPAWN_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    task: {
      type: 'string',
      description:
        'A self-contained instruction for the sub-agent: what to find out, over which device/entity/time range, and what to report back. The sub-agent does not see this conversation.',
    },
  },
  required: ['task'],
  additionalProperties: false,
})

export function createSpawnSubagentTool(options: SpawnSubagentOptions): AgentTool[] {
  const maxCalls = Math.max(1, Math.floor(Number(options.maxCalls ?? SUBAGENT_MAX_CALLS) || SUBAGENT_MAX_CALLS))
  let spawned = 0

  const tool: AgentTool = {
    name: 'spawn_subagent',
    label: 'spawn_subagent',
    description:
      `Delegate a self-contained read-only task to a sub-agent (max ${maxCalls} per run, ${SUBAGENT_MAX_TURNS} turns each). ` +
      'Use it when independent lookups can run separately, then combine the answers yourself.',
    parameters: SPAWN_PARAMETERS,
    async execute(
      _toolCallId: string,
      params: unknown,
      _signal?: AbortSignal,
      onUpdate?: (partial: AgentToolResult<unknown>) => void,
    ): Promise<AgentToolResult<unknown>> {
      const task = isRecord(params) && typeof params.task === 'string' ? params.task.trim() : ''
      if (!task) {
        throw new Error('The "task" argument must describe the work the sub-agent should do')
      }
      if (spawned >= maxCalls) {
        throw new Error(`Sub-agent limit reached (${maxCalls} per run). Do the remaining work yourself.`)
      }
      spawned += 1
      // The child's own activity is the parent's progress: the spawn call is doing
      // exactly what the child is doing, and the parent's reader is watching it.
      const result = await options.runTask(task, onUpdate
        ? (text: string) => onUpdate({ content: [{ type: 'text', text }], details: {} })
        : undefined)
      return {
        content: [{ type: 'text', text: truncate(result || 'The sub-agent returned no answer.', SUBAGENT_RESULT_LIMIT) }],
        details: {},
      }
    },
  }
  return [tool]
}

/** The real nested loop: same model, tools and budget, one depth. */
export function createSubagentRunner(options: SubagentRunnerOptions): SubagentRunner {
  const maxTurns = Math.max(1, Math.floor(Number(options.maxTurns ?? SUBAGENT_MAX_TURNS) || SUBAGENT_MAX_TURNS))

  return async (task: string, onProgress?: (text: string) => void) => {
    let finalText = ''
    let turns = 0
    let last: AssistantMessage | undefined

    // One tool list per spawn. A sub-agent may load a skill and unlock its paid
    // tool for itself; the list it grows is this spawn's, so the parent's array and
    // a second spawn's array are untouched by it. The wrap is this spawn's too: its
    // own journal entry point and its own concurrency scope.
    const wrap = options.wrapTool ?? ((tool: AgentTool) => tool)
    const locked = options.locks
      ? new Map([...options.locks].map(([name, tool]): [string, AgentTool] => [name, wrap(tool)]))
      : undefined
    const tools = withSkillUnlocks([...options.tools].map(wrap), {
      skills: options.skills ?? [],
      unlocks: options.unlocks,
      locked,
    })

    // Same gate as the parent, one per spawn: the child loads a skill for itself,
    // and pi would otherwise let it call that tool in the very response that loaded
    // it. The snapshot is what the child's request offered, nothing more.
    const offered = { names: new Set<string>() }

    const config: AgentLoopConfig = {
      model: options.model,
      convertToLlm: (messages: Message[]) =>
        messages.filter(
          (message) =>
            message.role === 'system' ||
            message.role === 'user' ||
            message.role === 'assistant' ||
            message.role === 'toolResult',
        ),
      toolExecution: 'parallel',
      // The child's request is bounded with the same rules as the parent's.
      transformContext: (messages: Message[]) => Promise.resolve(
        boundTranscriptMessages(messages, { maxTokens: options.connection.contextMaxTokens }),
      ),
      prepareRequest: () => {
        offered.names = new Set(tools.map((tool) => tool.name))
      },
      beforeToolCall: async ({ toolCall }) =>
        offered.names.has(toolCall.name) ? undefined : { block: true, reason: sameStepUnlockText(publicToolName(toolCall.name)) },
      getSteeringMessages: async () => [],
      getFollowUpMessages: async () => [],
      finishTurn: (turn) => {
        turns += 1
        const message = turn.message as AssistantMessage
        last = message
        const usedTools = message.content.some((block) => block.type === 'toolCall')
        if (!usedTools) {
          const text = contentText(message.content)
          if (text) finalText = text
        }
        return turns >= maxTurns ? { action: 'end' } : undefined
      },
    }

    await runAgentLoop(
      [
        { role: 'system', content: subagentPrompt(options.systemPrompt), timestamp: Date.now() },
        { role: 'user', content: task, timestamp: Date.now() },
      ],
      { messages: [], tools },
      config,
      // Inner turns are not streamed: the parent's run shows one tool call and
      // one summary, which is what the reader needs. What the child is doing is
      // reported as that call's progress instead.
      async (event) => {
        // The loop's own "not found" result gets the sentence both engines give,
        // including for the transcript the child reads at its next step.
        if (event.type === 'tool_execution_end' && event.isError && !options.signal?.aborted) {
          const refusal = unresolvedToolText(event.toolName, tools)
          if (refusal !== undefined) event.result.content = [{ type: 'text', text: refusal }]
        }
        if (!onProgress) return
        if (event.type === 'tool_execution_start') onProgress(`calling ${publicToolName(event.toolName)}`)
        else if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') onProgress('writing answer')
      },
      options.signal,
      createStreamFn({
        budget: options.budget,
        connection: options.connection,
        signal: options.signal,
        runId: options.runId,
      }),
    )

    if (last && (last.stopReason === 'error' || last.stopReason === 'aborted')) {
      throw new Error(`The sub-agent stopped before answering (${last.stopReason}).`)
    }
    return finalText.trim()
  }
}

function subagentPrompt(parentSystemPrompt: string): string {
  const rules = [
    '# Sub-agent',
    'You are a sub-agent working on one delegated task. Finish it and reply with the result — never hand work back or ask what to do next.',
    'Your tools are read-only: report what you find, never change device state.',
  ].join('\n')
  return parentSystemPrompt ? `${parentSystemPrompt}\n\n${rules}` : rules
}

function truncate(text: string, limit: number): string {
  const value = String(text || '')
  return value.length > limit ? `${value.slice(0, limit)}\n…[truncated]` : value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
