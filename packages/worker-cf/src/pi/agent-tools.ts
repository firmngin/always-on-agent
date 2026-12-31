/**
 * Permanent internal tools: data reading and decision calls (paid), monitoring
 * tasks, follow-up tasks, deferred steps, thread naming and recall.
 *
 * These are runtime features, not user MCP configuration. The management tools are
 * registered whether or not the run connected MCP, because a run without MCP can
 * still need to rename a thread; the two paid tools are the exception — they are
 * created with this run's request seam but are **not offered** until a skill
 * unlocks them (see `SKILL_UNLOCKS` and ./skills.ts). The claim carries the owner's
 * switch as a skill, so a switch that is off is a tool that cannot be called.
 *
 * The tools travel on two paths, and the split is the point:
 *
 *   - **Data tools → MCP.** `manage_agent_monitors`, `manage_agent_followups` and
 *     `rename_thread` call the run's own MCP connection (`mcp.call`, the same seam
 *     the workspace MCP tools use) and the backend tools of the same name. The token
 *     that authenticated that connection is bound to this run, so the backend can
 *     refuse a write from a token that is not bound to a running interactive turn.
 *     The payload and the answer are the ones these tools have always carried.
 *   - **Paid tools → backend.** The two paid tools and `resume_deferred_step`
 *     reserve and settle AI credit, so they stay one authenticated request to the
 *     runtime of this run, under the **internal wire id**:
 *     POST /agents/:agent_id/runs/:run_id/tools/clairic_extract
 *     POST /agents/:agent_id/runs/:run_id/tools/jev_decide   { request_id, state, fields|questions }
 *     POST /agents/:agent_id/runs/:run_id/deferred-tools[/:deferral_id/resume]
 *     The model never reads those ids: it calls the public aliases (`data_reader`,
 *     `decision_assistant`), and the id is what the alias resolves to on the wire,
 *     in the journal and in the price catalogue.
 *
 * The backend owns workspace scope, permissions, approval, credit reservation and
 * billing; this module owns the request shape. That split is deliberate: a rule
 * the backend can refuse must be refused before the request is sent, and a value
 * the model must not choose (status, ids, timestamps) must never reach it.
 *
 * Four consequences of that split are pinned here:
 *
 *   - Only an interactive chat turn may change a monitoring task. A scheduled or
 *     background run gets the read actions, so the vocabulary the model is offered
 *     matches what the backend will accept. Naming a thread is standing work of the
 *     owner's too, so the same lane rule leaves `rename_thread` off that run's list
 *     entirely — there is no read action for it to keep.
 *   - Reporting evidence is collection, not authoring: an `external_tool` monitor is
 *     read by the run that has the credentials, which is usually the scheduled one,
 *     so `observe` is offered on every lane and the backend keeps it out of its
 *     mutate set.
 *   - A monitor write carries no idempotency key, so it is sent exactly once — a
 *     proposal that assigns a strategy version and one observation included. The
 *     data tools have no retry at all: a call that does not answer reaches the model
 *     as a tool error, and it must read the task or its strategy again instead of
 *     repeating the change.
 *   - The two paid tools are **not** part of a turn's tool list. The backend turns
 *     the owner's switch into a skill on the claim, and only loading that skill
 *     registers the tool (`SKILL_UNLOCKS`), under its public name; a sub-agent may
 *     do the same for itself, in its own spawn. That is the one delegation route to
 *     spending credit, and it is the owner's switch that opens it, not the model's
 *     choice. The registration lands in the turn's tool array, which is what a loop
 *     reads before each request: the tool is callable from the **next** step, never
 *     from the response that loaded it.
 */

import { LOAD_DATASET_TOOL, QUERY_DATASET_TOOL } from '../runtime/datasets'
import { RUN_PYTHON_TOOL } from '../runtime/python'
import { ATTACHMENT_TOOL_NAMES } from '../runtime/attachment-tools'
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core'
import type { McpClient } from '../index'
import { LOAD_SKILL_TOOL, type SkillUnlockTable } from './skills'
import { createSetExpressionTool, SET_EXPRESSION_TOOL } from './expression'
import { createReportFindingsTool, REPORT_FINDINGS_TOOL } from './findings'
import { ToolEvidenceLedger } from '../runtime/tool-evidence'
import { INTERACTIVE_LANE, normalizeLane } from '../runtime/turn'
import { recallLimit, recallThreads, RECALL_DEFAULT_LIMIT, RECALL_MAX_LIMIT, type AgentChatStore } from '../runtime/recall'
import {
  deleteMemory,
  getMemory,
  MEMORY_DEFAULT_NAMESPACE,
  MEMORY_MAX_KEY_CHARS,
  MEMORY_MAX_NAMESPACE_CHARS,
  MEMORY_MAX_VALUE_BYTES,
  MEMORY_SEARCH_DEFAULT_LIMIT,
  MEMORY_SEARCH_MAX_LIMIT,
  memoryNamespace,
  saveMemory,
  searchMemory,
} from '../runtime/memory'

// The internal wire ids: what the runtime endpoints, the price catalogue and the run
// journal key on. They are deliberately **not** renamed (plan decision 3) — a rename
// is a data migration — and they are not the names the model reads either.
export const CLAIRIC_TOOL = 'clairic_extract'
export const JEV_TOOL = 'jev_decide'
// The public, model-facing names of the same two tools (plan decision 2): the vendor
// is not in them, and neither is the wire id.
export const CLAIRIC_MODEL_TOOL = 'data_reader'
export const JEV_MODEL_TOOL = 'decision_assistant'
export const MONITOR_TOOL = 'manage_agent_monitors'
export const FOLLOWUP_TOOL = 'manage_agent_followups'
export const RESUME_TOOL = 'resume_deferred_step'
export const RECALL_TOOL = 'recall_thread'
export const RENAME_TOOL = 'rename_thread'
/** Deliberate long-term memory the model writes and reads across threads (runtime/memory.ts). */
export const MEMORY_TOOL = 'memory'
/** Ends a scheduled run with no chat message when the check has nothing to report. */
export const FINISH_WITHOUT_REPORT_TOOL = 'finish_without_report'
/** Text-to-image through the workspace's own provider (offered only where the protocol supports it). */
export const GENERATE_IMAGE_TOOL = 'generate_image'
/** OpenRouter server tools (web-tools.ts): offered only on OpenRouter with the owner's switch on. */
export const WEB_SEARCH_TOOL = 'web_search'
export const WEB_FETCH_TOOL = 'web_fetch'
/** What the tool answers when it really ran; a refusal or a spent budget answers differently. */
export const FINISH_WITHOUT_REPORT_TEXT = 'No report: the run ends here without a chat message.'
// The backend serves this one under another name: the model-facing tool says what it
// does, while the MCP tool is named for the thing it writes. Passing the local name
// to the MCP seam would call a tool that does not exist.
const RENAME_MCP_TOOL = 'set_conversation_title'
/** The orchestrator's local bot-management tools (./manage-bots), reserved like `delegate_task`. */
const CREATE_BOT_TOOL = 'create_bot'
const UPDATE_BOT_TOOL = 'update_bot'
const DELETE_BOT_TOOL = 'delete_bot'

/** internal wire id -> the name the model is offered and calls. */
const MODEL_TOOL_NAMES: Readonly<Record<string, string>> = {
  [CLAIRIC_TOOL]: CLAIRIC_MODEL_TOOL,
  [JEV_TOOL]: JEV_MODEL_TOOL,
}

/** the name the model is offered -> the internal wire id behind it. */
const WIRE_TOOL_NAMES: Readonly<Record<string, string>> = {
  [CLAIRIC_MODEL_TOOL]: CLAIRIC_TOOL,
  [JEV_MODEL_TOOL]: JEV_TOOL,
}

/** The internal ids as a word-bounded pattern, for the text a tool result carries. */
const INTERNAL_ID_PATTERN = new RegExp(`\\b(?:${Object.keys(MODEL_TOOL_NAMES).join('|')})\\b`, 'g')

/**
 * The internal id behind a name the model called. The journal keys every call on
 * this one and classifies the effect with it, so an alias is a name and nothing more: the
 * replay key of a paid call is the id it always was (`clairic_extract:<sha256>`),
 * the price catalogue still matches, and a run journaled before the alias existed
 * still finds its own fence instead of spending the owner's credit twice.
 */
export function canonicalToolName(name: string): string {
  return WIRE_TOOL_NAMES[name] ?? name
}

/**
 * Text the model reads, with internal ids replaced by the names it knows. A runtime
 * answer can echo the id it stored — a deferred step's `tool` field, an error from
 * the tool service — and the model has to read the name it can act on.
 */
export function publicToolText(text: string): string {
  return String(text ?? '').replace(INTERNAL_ID_PATTERN, (name) => publicToolName(name))
}

/** The name the model is offered for an internal id: the alias, or the id when it has none. */
export function publicToolName(name: string): string {
  return MODEL_TOOL_NAMES[name] ?? name
}

/** Every permanent tool, under the name the model is offered it. */
export const PERMANENT_TOOL_NAMES: readonly string[] = [
  CLAIRIC_MODEL_TOOL, JEV_MODEL_TOOL, MONITOR_TOOL, FOLLOWUP_TOOL, RESUME_TOOL, RENAME_TOOL, RECALL_TOOL,
  MEMORY_TOOL, SET_EXPRESSION_TOOL, REPORT_FINDINGS_TOOL, FINISH_WITHOUT_REPORT_TOOL,
]

/**
 * Tools whose effect must not overlap another call in the same step: the ones
 * `effectClassFor` can classify as a **write** — a monitoring task, a follow-up
 * plan, the thread's name, the agent's own memory. Their reads (`list`, `get`,
 * `events`) are the same tool, so a batch that calls one of them at all runs one
 * call at a time; the paid calls are settled by their own idempotency key and
 * stay parallel, and `list_devices` / `recall_thread` / `load_skill` only read.
 *
 * pi honors this through `executionMode: "sequential"` on the tool object (the
 * library's own rule: one sequential tool in the batch makes the batch
 * sequential). One list, so a tool marked here never overlaps another call.
 */
export const SEQUENTIAL_TOOLS: ReadonlySet<string> = new Set([MONITOR_TOOL, FOLLOWUP_TOOL, RENAME_TOOL, MEMORY_TOOL, 'write_file',
  CREATE_BOT_TOOL, UPDATE_BOT_TOOL, DELETE_BOT_TOOL])

/**
 * The tools a skill unlocks, by the **public** skill name the backend puts on the
 * claim: `data_reader` -> the data reader, `decision_assistant` -> the decision
 * assistant.
 *
 * The right-hand side is the name the model may call after loading the skill, which
 * is what `load_skill` registers into the turn's tool array. The wire id sits behind
 * that name (`canonicalToolName`) and does not follow it: the runtime endpoints, the
 * journal's replay key and the price catalogue all key on the id. A skill absent from
 * the claim (the owner's switch is off) is a tool this turn cannot call at all.
 */
export const SKILL_UNLOCKS: SkillUnlockTable = {
  data_reader: [CLAIRIC_MODEL_TOOL],
  decision_assistant: [JEV_MODEL_TOOL],
}

/**
 * Tools no turn holds until a skill unlocks them. They are built with this run's
 * request seam either way, so unlocking is only about being offered.
 */
export const LOCKED_TOOL_NAMES: readonly string[] = [CLAIRIC_MODEL_TOOL, JEV_MODEL_TOOL]

/**
 * pi's delegation tool, declared in ./subagent, which imports this module — so the
 * name is spelled out here rather than imported. Reserved: a workspace server may
 * never define `spawn_subagent`, and pi's own tool must win the lookup by first
 * refusal, not by order.
 */
const SPAWN_TOOL = 'spawn_subagent'

/**
 * Names a workspace MCP server may never take: every permanent tool, plus the skills
 * tool, plus the delegation tool, plus **both** names of each paid tool. Reserved even
 * while a tool waits for its skill, so a server can never answer for a tool this turn
 * was not granted — neither the alias the model learned to call nor the internal id a
 * historical journal keyed on.
 */
const RESERVED_TOOL_NAMES: readonly string[] = [...
  PERMANENT_TOOL_NAMES, LOAD_SKILL_TOOL, SPAWN_TOOL, CLAIRIC_TOOL, JEV_TOOL, GENERATE_IMAGE_TOOL,
  WEB_SEARCH_TOOL, WEB_FETCH_TOOL, 'codemode', 'delegate_task', LOAD_DATASET_TOOL, QUERY_DATASET_TOOL, RUN_PYTHON_TOOL,
  ...ATTACHMENT_TOOL_NAMES,
  CREATE_BOT_TOOL, UPDATE_BOT_TOOL, DELETE_BOT_TOOL,
]

/**
 * One state block this large is refused here instead of at the provider: Clairic
 * re-bills the whole state on every pass, so an oversized block is a cost bug, not
 * just a rejected request. Counted in UTF-8 **bytes**, which is how
 * services/data_agent_tool_service.go counts it (`ALWAYS_ON_TOOL_MAX_STATE_BYTES`,
 * 24,000): a character count let a non-ASCII block through to a refusal the owner
 * had already paid a round-trip for.
 */
export const MAX_STATE_BYTES = 24_000
/**
 * The cap services/data_agent_tool_service.go puts on one paid call
 * (`alwaysOnToolMaxRequestBytes`, 60,000). It is a sum, not a body size: the UTF-8
 * bytes of `state` plus the JSON bytes of `fields` or `questions`. The `request_id`,
 * the wrapper object and the JSON escaping of `state` are outside it — the body has
 * its own cap below for those.
 */
export const MAX_REQUEST_BYTES = 60_000
/**
 * The cap controller/data_agent_tool_controller.go reads the body under
 * (`dataAgentToolBodyLimit`, 64 KiB), counting every byte the Worker sends. A body
 * over it is refused before decoding, so sending one only buys a paid round trip
 * that fails on arrival — which is why it is refused here instead.
 */
export const MAX_BODY_BYTES = 64 << 10
/** Clairic answers each `text` field in its own pass; one request carries at most 12 fields. */
export const MAX_FIELDS = 12
/** A tool answer beyond this is cut: the model needs the values, not a transcript. */
export const TOOL_RESULT_LIMIT = 8_000
/**
 * A paid call is retried once: it carries its own request id, so a resend is
 * answered and billed once.
 */
const TOOL_ATTEMPTS = 2
/** A resume is never resent: an unanswered call could pay for the same answer twice. */
const CHANGE_ATTEMPTS = 1

/** Clairic field types (mirrors utils/forecast/clairic.go FieldType*). */
export const CLAIRIC_FIELD_TYPES = ['text', 'number', 'compute', 'enum', 'estimate', 'forecast', 'object'] as const
/** Jev question types (mirrors internal/jev TypeChoice/TypeNoul/TypeScore). */
export const JEV_QUESTION_TYPES = ['choice', 'noul', 'score'] as const
/** Device kinds: one entity of one device is read on its own timer. */
export const MONITOR_KINDS = ['availability', 'flapping', 'threshold', 'sustained', 'offline_reminder'] as const
/**
 * Stage 4 source kinds (models.AgentMonitorSourceKinds): the same persisted rule,
 * read from a workspace source instead of a device entity. A source rule carries
 * `source_config` where a device rule carries `device_id` and `entity_id`.
 */
export const MONITOR_SOURCE_KINDS = [
  'merchant_transaction', 'revenue', 'automation_failure', 'ai_credit', 'report', 'external_tool',
] as const
export const MONITOR_ALL_KINDS = [...MONITOR_KINDS, ...MONITOR_SOURCE_KINDS] as const
export const MONITOR_OPERATORS = ['gt', 'gte', 'lt', 'lte', 'eq', 'neq'] as const
/** models.AgentMonitorMaxConditions: how many entity comparisons one rule may combine. */
export const MONITOR_MAX_CONDITIONS = 4
/** models.AgentMonitorLogics: all = every condition holds, any = one of them does. */
export const MONITOR_LOGICS = ['all', 'any'] as const
export const MONITOR_ACTIONS = [
  'list', 'get', 'create', 'update', 'pause', 'resume', 'delete', 'events',
  'strategy', 'strategy_propose', 'strategy_activate', 'observe',
] as const
/** The actions that only read. list takes no id; the rest address one task. */
const MONITOR_READ_ACTIONS: readonly string[] = ['list', 'get', 'events', 'strategy']
/**
 * Reporting evidence leaves the rule untouched, so a scheduled or background run —
 * the one that holds the credentials and runs while nobody is watching — may do it.
 * Only the evidence the run actually collected is accepted; see
 * observationPayload() and runtime/tool-evidence.ts.
 */
const MONITOR_EVIDENCE_ACTIONS: readonly string[] = ['observe']

export const FOLLOWUP_ACTIONS = ['list', 'get', 'create', 'update', 'pause', 'resume', 'delete', 'runs'] as const
/** The actions that only read. list takes no id; the rest address one plan. */
const FOLLOWUP_READ_ACTIONS: readonly string[] = ['list', 'get', 'runs']
/** Actions that address one stored plan. */
const FOLLOWUP_ACTIONS_WITH_ID: readonly string[] = ['get', 'update', 'pause', 'resume', 'delete', 'runs']
/**
 * Words that would let an agent decide its own device write. They are refused
 * with their own sentence rather than answered as "unknown action": a decision on
 * a device control is the owner's, made in the dashboard, and no turn may stand in
 * for it.
 */
const FOLLOWUP_DECISION_ACTIONS: readonly string[] = ['approve', 'reject', 'decision', 'decide', 'approved', 'rejected']
/** Mirrors models.AgentFollowupOnMismatch*: no backward branch exists. */
const FOLLOWUP_MISMATCH_POLICIES = ['continue', 'stop', 'retry'] as const
/** The only action a plan performs: set a control to an absolute value. */
const FOLLOWUP_ACTION_KIND = 'control'
/** The only plan fields a model may set: everything else is the backend's or the owner's. */
const FOLLOWUP_FIELDS: readonly string[] = [
  'monitor_id', 'name', 'instruction', 'device_id', 'clear_device_id',
  'steps', 'expires_in_seconds', 'enabled', 'expected_version',
]
const FOLLOWUP_TEXT_FIELDS: readonly string[] = ['monitor_id', 'name', 'instruction', 'device_id']
/**
 * State the backend and the owner own. Naming them here turns "the model tried to
 * approve its own plan" into a refusal instead of a silently dropped field.
 */
const FOLLOWUP_OWNED_FIELDS: readonly string[] = [
  'id', 'status', 'version', 'workspace_id', 'agent_id', 'user_id',
  // A mandate is the owner's approval, given in the dashboard. A tool payload that
  // carries one is refused rather than trimmed: chat is never the approval.
  'mandate', 'action_targets', 'controls', 'max_actions',
  'approved_by', 'approved_at', 'rejected_by', 'rejected_at', 'approval', 'approved', 'decision',
  'created_at', 'updated_at', 'expires_at',
]
/**
 * Why a field the owner or the backend owns is refused instead of dropped: a silently
 * ignored `approved_by` would leave the model believing it had approved its own plan.
 */
const FOLLOWUP_OWNED_NOTE =
  'the backend stores the id, its status and its revision, and an approval comes only from the owner in the ' +
  'authenticated dashboard, never from this turn. Send only the definition itself and read the stored state back from the answer.'
const FOLLOWUP_STEP_FIELDS: readonly string[] = [
  'name', 'wait_seconds', 'recheck_seconds', 'max_attempts',
  'entity_key', 'operator', 'value', 'action', 'on_mismatch',
]
const FOLLOWUP_ACTION_FIELDS: readonly string[] = ['kind', 'entity_key', 'value']
/**
 * The bounds the runtime enforces at write time (services/agent_followup_plan.go),
 * repeated here so an impossible plan is refused before it costs a request.
 */
const FOLLOWUP_LIMITS = {
  steps: 8,
  waitSeconds: 86_400,
  recheckSeconds: [60, 86_400],
  attempts: [1, 10],
} as const

/** Actions that address one stored task. */
const MONITOR_ACTIONS_WITH_ID: readonly string[] = [
  'get', 'update', 'pause', 'resume', 'delete', 'events', 'strategy', 'strategy_propose', 'strategy_activate', 'observe',
]
/** What a list row shows: enough to pick a task and address it without the long prose. */
const MONITOR_LIST_FIELDS: readonly string[] = ['id', 'name', 'kind', 'status', 'enabled', 'version']
/** Same for a plan list row: the id, its parent task and its state. */
const FOLLOWUP_LIST_FIELDS: readonly string[] = ['id', 'monitor_id', 'name', 'status', 'enabled', 'version', 'approval_required']
/** The only task fields a model may set. `id`, `status` and the timestamps are the backend's. */
const MONITOR_FIELDS: readonly string[] = [
  'name', 'instruction', 'kind', 'device_id', 'clear_device_id', 'entity_id', 'operator', 'value',
  'conditions', 'logic',
  'duration_seconds', 'window_seconds', 'count_threshold', 'repeat_seconds', 'enabled', 'strategy', 'parent_id',
  'source_config', 'expected_version',
]
/**
 * The three fields one condition carries. The backend mirrors the first one onto
 * the flat entity_id/operator/value columns, so a create may send only conditions.
 */
const MONITOR_CONDITION_FIELDS: readonly string[] = ['entity_id', 'operator', 'value']
const MONITOR_TEXT_FIELDS: readonly string[] = ['name', 'instruction', 'device_id', 'entity_id', 'strategy', 'parent_id']
const MONITOR_COUNT_FIELDS: readonly string[] = ['duration_seconds', 'window_seconds', 'count_threshold', 'repeat_seconds']

/**
 * The adaptive payloads (services/agent_monitor_adaptive.go). A proposal is
 * computed from the device's own recorded history and replayed over that window;
 * activation installs one reviewed version. The actor is not a field: the runtime
 * stamps the agent, so a tool call can never present itself as a human approving
 * control.
 */
const STRATEGY_PROPOSAL_FIELDS: readonly string[] = ['reason', 'lookback_seconds', 'min_samples', 'multiplier']
const STRATEGY_ACTIVATION_FIELDS: readonly string[] = ['strategy_version', 'expected_version', 'authority']
/**
 * Strategy state the runtime owns. Naming it turns "the model chose its own band or
 * approved its own version" into a refusal instead of a silently dropped field.
 */
const STRATEGY_OWNED_FIELDS: readonly string[] = [
  'actor', 'created_by', 'created_by_kind', 'approved_by', 'approved_at', 'activated_at',
  'status', 'monitor_version', 'config', 'baseline', 'replay', 'sufficiency',
]
/** A proposal's number is assigned by the runtime under the monitor row lock. */
const STRATEGY_PROPOSAL_OWNED_FIELDS: readonly string[] = [...STRATEGY_OWNED_FIELDS, 'strategy_version']
/**
 * The bounds the runtime enforces at propose time (agentMonitorAdaptiveParams),
 * repeated here so an impossible proposal costs no request. A lookback is a
 * bounded history read, a band learned from fewer than 10 samples is a guess, and
 * a multiplier below 2 alerts on noise.
 */
const STRATEGY_LIMITS = {
  lookbackSeconds: [3_600, 2_592_000],
  minSamples: [10, 1_000],
  multiplier: [2, 10],
  reasonChars: 500,
} as const
/** The only authority a chat turn may ask for: control is the owner's decision. */
const STRATEGY_AUTHORITY_NOTIFY = 'notify'

/**
 * What a stored rule must carry, mirroring validateMonitor in
 * services/agent_monitor_service.go: a rule the evaluator would refuse is refused
 * here, before it costs a request. Presence is only checked when the definition is
 * complete (create); an update is a patch the backend validates on the merged rule.
 */
const MONITOR_KIND_RULES: Record<string, { needs: string[], floors?: Record<string, number> }> = {
  availability: { needs: [] },
  threshold: { needs: ['device_id', 'entity_id', 'operator', 'value'] },
  sustained: { needs: ['device_id', 'entity_id', 'operator', 'value', 'duration_seconds'] },
  flapping: { needs: ['device_id', 'window_seconds', 'count_threshold'], floors: { window_seconds: 60, count_threshold: 2 } },
  offline_reminder: { needs: ['device_id', 'repeat_seconds'], floors: { repeat_seconds: 60 } },
  // Source kinds: no device, but always a source_config and the measurement the
  // rule compares. window_seconds on an external_tool rule is the freshness budget
  // of the evidence, so a rule without it would trust a value of any age.
  merchant_transaction: { needs: ['source_config', 'operator', 'value'] },
  revenue: { needs: ['source_config', 'operator', 'value'] },
  automation_failure: { needs: ['source_config', 'window_seconds', 'count_threshold'], floors: { window_seconds: 60 } },
  ai_credit: { needs: ['source_config', 'operator', 'value'] },
  report: { needs: ['source_config'] },
  external_tool: { needs: ['source_config', 'operator', 'value', 'window_seconds'], floors: { window_seconds: 60 } },
}
/** Mirrors agentMonitorNameMaxLength / agentMonitorInstructionMaxLength. */
const MONITOR_TEXT_LIMITS: ReadonlyArray<[string, number]> = [['name', 120], ['instruction', 4000]]
/** The only strategy a write may select; adaptive is installed by activation. */
const MONITOR_STRATEGY = 'simple'

/**
 * The per-kind configuration of a source monitor (models.AgentMonitorSourceConfig).
 * One jsonb column serves six sources, so the vocabulary is closed here for the same
 * reason it is closed on the rule: a key the evaluator ignores is a setting the owner
 * believes is armed.
 */
const SOURCE_CONFIG_FIELDS: readonly string[] = [
  'merchant_ids', 'period', 'compare', 'failure_scope', 'include', 'condition_metric', 'tool', 'scope',
  'check_interval_seconds',
]
/** Source-config state the backend owns: it describes the rule, it is not a choice in the payload. */
const SOURCE_CONFIG_OWNED_FIELDS: readonly string[] = [
  'id', 'monitor_id', 'workspace_id', 'agent_id', 'user_id', 'status', 'version', 'created_at', 'updated_at',
]
/** models.AgentMonitorPeriods: a calendar unit in the profile timezone, never a rolling duration. */
const SOURCE_PERIODS = ['day', 'week', 'month'] as const
/** models.AgentMonitorCompares: previous_period, or the same weekday/hour window earlier. */
const SOURCE_COMPARES = ['previous_period', 'same_period_last_week', 'same_period_last_day'] as const
/** models.AgentMonitorFailureScopes: a failed run and a failed node are different questions. */
const SOURCE_FAILURE_SCOPES = ['execution', 'node'] as const
/** models.AgentMonitorReportIncludes. */
const SOURCE_INCLUDES = ['revenue', 'automation_failure', 'devices', 'credit'] as const
/** models.AgentMonitorReportMetrics: what a report may be conditional on. */
const SOURCE_CONDITION_METRICS = [
  'revenue_net_change_pct', 'automation_failures', 'credit_balance', 'unavailable_sources',
] as const
/**
 * The configuration a kind cannot run without, checked on create so the model asks
 * the owner instead of arming a rule that would poll nothing, or everything.
 */
const SOURCE_CONFIG_NEEDS: Record<string, string[]> = {
  merchant_transaction: ['merchant_ids'],
  revenue: ['merchant_ids'],
  automation_failure: [],
  ai_credit: [],
  report: ['include'],
  external_tool: ['tool', 'scope'],
}
/** The merchant list is one rule's scope, not a sync (agentMonitorSourceMaxMerchants). */
const SOURCE_MAX_MERCHANTS = 25
/** agentMonitorSourceMinInterval / agentMonitorSourceMaxInterval, in seconds. */
const SOURCE_INTERVAL = { min: 60, max: 86_400 } as const

/**
 * What each required field is, for the one refusal a missing field answers with:
 * the model reads every missing field and what each one means in one go, instead
 * of fixing one field per step.
 */
const MONITOR_FIELD_ASKS: Record<string, string> = {
  name: 'short name the owner sees',
  instruction: 'the full rule in the owner\'s words',
  kind: `one of ${MONITOR_ALL_KINDS.join(', ')}`,
  device_id: 'the device UUID (get_device_uptime answers with "device_id"), never a device_secret_id ("dev-…") or a display name',
  entity_id: 'the entity UUID, never its key or a display name',
  operator: `one of ${MONITOR_OPERATORS.join(', ')}`,
  value: 'the threshold as text, e.g. "60"',
  duration_seconds: 'how long the condition must hold, in seconds (sustained)',
  window_seconds: 'observation window in seconds (flapping/external_tool)',
  count_threshold: 'how many transitions inside the window count as flapping (2 or more)',
  repeat_seconds: 'how often to remind while offline, in seconds',
  source_config: 'the workspace source it reads, not a device',
  expected_version: 'the revision a previous get returned, action "get"',
}
const SOURCE_CONFIG_FIELD_ASKS: Record<string, string> = {
  merchant_ids: 'the billing accounts it reads, as ids a workspace tool returned',
  include: 'the report sections it includes',
  tool: 'the external tool this evidence comes from',
  scope: 'the agent scope that grants that tool',
}
/** Minimal example per action: also what a refusal points at, so one retry can fix it. */
const MONITOR_ACTION_EXAMPLES: Record<string, string> = {
  list: '{"action":"list"}',
  get: '{"action":"get","monitor_id":"<id>"}',
  create: '{"action":"create","monitor":{"name":"Pump A overheating","instruction":"Warn me when pump A outlet temperature exceeds 60°C.","kind":"threshold","device_id":"<device UUID>","entity_id":"<entity UUID>","operator":"gt","value":"60"}}',
  update: '{"action":"update","monitor_id":"<id>","monitor":{"expected_version":3,"instruction":"..."}}',
  pause: '{"action":"pause","monitor_id":"<id>"}',
  resume: '{"action":"resume","monitor_id":"<id>"}',
  delete: '{"action":"delete","monitor_id":"<id>"}',
  events: '{"action":"events","monitor_id":"<id>"}',
  strategy: '{"action":"strategy","monitor_id":"<id>"}',
  strategy_propose: '{"action":"strategy_propose","monitor_id":"<id>","strategy":{"reason":"..."}}',
  strategy_activate: '{"action":"strategy_activate","monitor_id":"<id>","strategy_activation":{"strategy_version":2}}',
  observe: '{"action":"observe","monitor_id":"<id>","observation":{"tool":"read_flow","value":"1.4"}}',
}

/**
 * The shape of one observation of an external_tool monitor. The value is what the
 * backend compares and stores (models.AgentMonitorSourceState.last_value is 64
 * characters), `tool` is the local proof of where it came from, and `reason` is the
 * gap when the read produced nothing usable.
 */
const OBSERVATION_FIELDS: readonly string[] = ['tool', 'value', 'observed_at', 'incomplete', 'reason']
/** State the backend derives from the rule: an observation carries evidence, never a target. */
const OBSERVATION_OWNED_FIELDS: readonly string[] = [
  'id', 'monitor_id', 'agent_id', 'workspace_id', 'user_id', 'source_key', 'target_id', 'kind',
  'status', 'episode', 'version', 'last_value', 'last_gap', 'last_evidence_at', 'event',
  'created_at', 'updated_at',
]
/** models.AgentMonitorSourceState.last_value is varchar(64): one value, not a record. */
const OBSERVATION_VALUE_MAX = 64
/** agentMonitorObservationSkew: a sample dated further ahead than this is not a measurement. */
const OBSERVATION_SKEW_MS = 5 * 60 * 1000
/**
 * Token shapes an observation must never carry. A rule stores what it is given and
 * repeats it in the event message, so a credential that leaks into a value leaks
 * into the owner's notifications and the audit row.
 */
const SECRET_SHAPES: readonly RegExp[] = [
  /\bfng_[A-Za-z0-9_]{8,}/, // Firmngin workspace/machine tokens
  /\bsk-[A-Za-z0-9_-]{8,}/, // provider API keys
  /\bBearer\s+\S{8,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
  /\b[A-Fa-f0-9]{32,}\b/, // device secret ids/keys, hex
]
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ZERO_UUID = '00000000-0000-0000-0000-000000000000'

/**
 * Whether a value is the UUID shape the backend's strict decoder accepts for an id
 * field (monitor_id, device_id, entity_id, parent_id).
 * shortcut: shape only; whether that id exists in the workspace is the backend's rule.
 */
function isUuidId(value: string): boolean {
  const id = value.trim().toLowerCase()
  return UUID_SHAPE.test(id) && id !== ZERO_UUID
}

/** What the model sent, shortened for the refusal that quotes it back. */
function quotedValue(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > 48 ? `${text.slice(0, 47)}…` : text
}

/** What a runtime tool request answers: the HTTP status and the raw body. */
export interface ToolResponse {
  status: number
  body: string
}

/** One authenticated POST to this run's runtime, charged to the turn's budget by the caller. */
export type RuntimeToolRequest = (
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
  /**
   * The model's id for the call making this request. The journal pins a paid call's
   * idempotency id per call, not per turn, so two calls in flight at once can never
   * borrow each other's id.
   */
  callId?: string,
) => Promise<ToolResponse>

export interface AgentRuntimeToolOptions {
  agentId: string
  runId: string
  /** The paid tools' and deferred steps' HTTP seam (this run's runtime). */
  request: RuntimeToolRequest
  /**
   * This run's own MCP client. It is the connection whose token carries the run
   * binding, so the monitoring and follow-up tools travel over it instead of a
   * second HTTP path. Absent (or null) when the run has no MCP connection.
   */
  mcp?: McpClient | null
  /** The turn's abort signal, so a stopped run stops paying for tool calls. */
  signal?: AbortSignal
  /**
   * The backend-assigned lane of this run. A background lane is scheduled work,
   * which may read monitoring tasks and report evidence but never change a task.
   */
  lane?: string
  /**
   * What this turn actually read (runtime/tool-evidence.ts). The runtime records
   * every tool result here and passes the ledger in, so an observation can be checked
   * against a result the run received instead of taken on the model's word.
   */
  evidence?: ToolEvidenceLedger
  /**
   * This workspace's own chat storage. `recall_thread` reads message bodies from
   * it directly, so a recall costs no runtime request and needs no MCP scope. A
   * turn without it (no D1 bound) is simply not offered the tool.
   */
  chat?: AgentChatStore
  /**
   * The run is a schedule occurrence (the claim's trigger message is a scheduled
   * one): only a scheduled check may end with no chat report, so the tool that
   * declares one is offered here and nowhere else.
   */
  scheduledRun?: boolean
  /**
   * A direct channel turn (a local chat app, no Firmngin runtime): the backend-
   * and MCP-coupled tools are neither created nor offered. Only the local tools
   * remain — `recall_thread` and `memory` when chat storage is bound.
   */
  localOnly?: boolean
}

/**
 * Whether this run may change the owner's standing work — a monitoring task, a
 * follow-up plan, the name of this thread. Only an interactive chat turn may: a
 * scheduled, analysis or delegated run is background work, and the same rule is
 * enforced by the runtime on the token's lane, so the turn asks this one
 * function.
 */
export function turnWritesAllowed(lane?: string | null): boolean {
  return normalizeLane(lane) === INTERACTIVE_LANE
}

/**
 * The permanent tools for one run, in registration order. A turn's tools are
 * `mergeInternalTools(mcpTools, these)`.
 */
export function createAgentRuntimeTools(options: AgentRuntimeToolOptions): AgentTool[] {
  const runPath = `/agents/${options.agentId}/runs/${options.runId}`
  // One lane rule for every tool that can change the owner's standing work: only
  // an interactive chat turn may write, and the runtime enforces the same rule.
  // Reporting external evidence is collection, not authoring, so it is offered on
  // both lanes; the backend keeps `observe` out of its mutate set for the same reason.
  const writesAllowed = turnWritesAllowed(options.lane)
  const monitorActions = MONITOR_ACTIONS.filter(
    (action) => writesAllowed || MONITOR_READ_ACTIONS.includes(action) || MONITOR_EVIDENCE_ACTIONS.includes(action),
  )
  const followupActions = FOLLOWUP_ACTIONS.filter((action) => writesAllowed || FOLLOWUP_READ_ACTIONS.includes(action))
  // A run with no ledger can still be asked to observe; it will refuse, because no
  // read happened in it. That is the fail-closed direction.
  const evidence = options.evidence ?? new ToolEvidenceLedger()
  const localOnly = options.localOnly === true
  // A direct channel turn has no backend and no MCP, so the tools that travel
  // over either are never created or offered: only the local ones remain.
  const backendTools: AgentTool[] = localOnly ? [] : [
    {
      name: CLAIRIC_MODEL_TOOL,
      label: CLAIRIC_MODEL_TOOL,
      description:
        'Extract typed columns from a state block you have prepared. One paid AI call. ' +
        'Build the state only from sources you may read, then read the answer back: check completeness, units, observation time and that the value came from the state, not from an assumption. ' +
        'Use it for values written in records or notes; use arithmetic yourself, and leave judgement calls to the decision assistant.',
      parameters: {
        type: 'object',
        properties: {
          state: {
            type: 'string',
            description: `The data to extract from, as compact text or JSON. At most ${MAX_STATE_BYTES} bytes (UTF-8).`,
          },
          fields: {
            type: 'object',
            description:
              `Output columns: column name => {type: ${CLAIRIC_FIELD_TYPES.join('|')}, instructions?, enum?, min?, max?, horizon?}. ` +
              `At most ${MAX_FIELDS} columns, and at most one "text" column (each text column is its own billed pass).`,
          },
        },
        required: ['state', 'fields'],
        additionalProperties: false,
      },
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const path = `${runPath}/tools/${CLAIRIC_TOOL}`
        return textResult(await callRuntimeTool(CLAIRIC_MODEL_TOOL, path, clairicBody(params), options, TOOL_ATTEMPTS, _toolCallId))
      },
    },
    {
      name: JEV_MODEL_TOOL,
      label: JEV_MODEL_TOOL,
      description:
        'Decide among explicit options, or score a proposition, from evidence you have already checked. One paid AI call. ' +
        'Ask it after the facts are extracted and validated, not instead of reading the data. Always include an option for insufficient evidence, ' +
        'and treat the answer as evidence, never as the owner\'s approval to act.',
      parameters: {
        type: 'object',
        properties: {
          state: {
            type: 'string',
            description: `The validated evidence, as compact text or JSON. At most ${MAX_STATE_BYTES} bytes (UTF-8).`,
          },
          questions: {
            type: 'object',
            description:
              'Question id => {type: choice|noul|score, instructions, criteria?}. ' +
              'Each question is answered in isolation, so its instructions must be self-contained. ' +
              'A choice question lists its options in criteria.choices; a score question may bound them with criteria.min/max.',
          },
        },
        required: ['state', 'questions'],
        additionalProperties: false,
      },
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const path = `${runPath}/tools/${JEV_TOOL}`
        return textResult(await callRuntimeTool(JEV_MODEL_TOOL, path, jevBody(params), options, TOOL_ATTEMPTS, _toolCallId))
      },
    },
    {
      name: MONITOR_TOOL,
      label: MONITOR_TOOL,
      description:
        (writesAllowed
          ? 'List this agent\'s monitoring tasks, read one, or read its events. You can also create, update, pause, resume or delete a task. '
          : 'List this agent\'s monitoring tasks, read one, or read its events. This run is scheduled or background work, so it cannot create, change, pause, resume or delete a task: report the change the owner should make in the chat instead. It may still report one reading of an external_tool task it collected, with action "observe". ') +
        'Every list row carries the task\'s "id": pass that id (not the name) as monitor_id to get, update, pause, resume, delete, events, strategy, strategy_propose, strategy_activate or observe. ' +
        'A created task is active only when the backend says so in its answer; never report a task as running before that. ' +
        'Pausing or deleting cancels pending work, but cannot recall an action already sent to a device. ' +
        // Stage 4: the same tool covers rules that read a workspace source instead
        // of a device entity. The backend evaluates them; the only one this run
        // collects itself is external_tool evidence, through `observe`.
        'Kinds availability, flapping, threshold, sustained and offline_reminder watch one device entity; merchant_transaction, revenue, automation_failure, ai_credit, report and external_tool read a workspace source and take a source_config instead of a device. ' +
        'A threshold or sustained rule may watch several entities at once — up to 4 conditions with logic "all" or "any" — while its duration stays a property of the whole set. ' +
        'Never guess what a source rule reads: a merchant id, a report section, a period, or the tool and scope of an external source come from the owner or from a workspace tool, and a rule that would watch everything is refused rather than widened. ' +
        'For an external_tool task, action "observe" reports one reading: quote the value from a successful result of the tool the task names, because the runtime refuses a value this run did not actually read. ' +
        'A learned range is the other half of this tool: action "strategy" reads the range and the version history of one task, ' +
        (writesAllowed ? '"strategy_propose" computes a new version from the device\'s own recorded history and replays it, and "strategy_activate" installs one reviewed version. ' : '') +
        'A learned range is a second criterion beside the owner\'s threshold: it only ever adds alerts, and it never relaxes, replaces or silences the rule the owner wrote. ' +
        'Read the proposal before you describe it — when its answer says the history is insufficient, name the reason it gave instead of activating it, and report the replay (how often the combined rule would have fired) rather than a summary of it. ' +
        'An activation from this run is notify-only: the owner approves control in the dashboard, for one exact version, so never ask for it here and never describe an adaptive alert as one that may act on the device.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [...monitorActions],
            description:
              'list takes no id; get, update, pause, resume, delete, events, strategy, strategy_propose, strategy_activate and observe need monitor_id. ' +
              'create needs monitor with name, instruction, kind and the fields that kind needs. ' +
              'update needs monitor_id and monitor with expected_version (the revision a get returned); it is a patch. ' +
              'observe needs observation; strategy_propose needs strategy; strategy_activate needs strategy_activation. ' +
              `Minimal examples: ${MONITOR_ACTIONS.map((action) => `${action} ${MONITOR_ACTION_EXAMPLES[action]}`).join('; ')}.`,
          },
          monitor_id: {
            type: 'string',
            description: 'The "id" field of the task a previous list or get returned (a UUID), never its name. Required by every action except list and create; never invent one. An exact task name is resolved to its id from a list read.',
          },
          monitor: {
            type: 'object',
            description:
              'The task definition for create and update. Create needs name, instruction, kind and the fields that kind needs; update is a patch and always carries expected_version. Leave out optional fields you are not setting instead of sending an empty string. kinds: ' +
              `${MONITOR_ALL_KINDS.join(', ')}. Operators for a threshold: ${MONITOR_OPERATORS.join(', ')}. ` +
              'threshold needs device_id, entity_id, operator and value; sustained needs those plus duration_seconds; ' +
              'threshold and sustained alone may also combine up to 4 conditions with logic "all" or "any", where the flat ' +
              'entity_id, operator and value are the first condition and duration applies to the whole set; ' +
              'flapping needs device_id, window_seconds of 60 or more and count_threshold of 2 or more; ' +
              'offline_reminder needs device_id and repeat_seconds of 60 or more; availability needs no target. ' +
              'merchant_transaction, revenue, automation_failure, ai_credit, report and external_tool need source_config and no device: ' +
              'they read a workspace source, and the backend computes their periods and totals itself. ' +
              'An update is a patch over the revision a previous get returned, so it always carries expected_version. ' +
              'device_id, entity_id and parent_id are UUIDs: get_device_uptime answers with the device\'s "device_id"; a device_secret_id ("dev-…") or an entity key is not one.',
            properties: {
              name: { type: 'string', description: 'Short name the owner will also see, e.g. "Pump A overheating".' },
              instruction: { type: 'string', description: 'The full rule in the owner\'s words, including what to report and when not to.' },
              kind: { type: 'string', enum: [...MONITOR_ALL_KINDS] },
              device_id: { type: 'string', description: 'The device\'s UUID: the "device_id" get_device_uptime returns. Never the device_secret_id ("dev-…") or a display name.' },
              clear_device_id: {
                type: 'boolean',
                description:
                  'Set true to watch every device in the agent\'s scope instead of one. Only an availability task may clear its device; ' +
                  'leave it out to keep the stored target, and never send it together with device_id.',
              },
              entity_id: { type: 'string', description: 'The entity\'s UUID, never its key (like "temperature") or a display name.' },
              operator: { type: 'string', enum: [...MONITOR_OPERATORS] },
              value: { type: 'string', description: 'The threshold as a string, e.g. "60" — never a unit-less guess.' },
              conditions: {
                type: 'array',
                maxItems: MONITOR_MAX_CONDITIONS,
                description:
                  'Several entity comparisons in one rule, and only for kind threshold or sustained: the backend refuses a composed ' +
                  'availability, flapping, offline_reminder or source rule, and a single condition stays the flat entity_id/operator/value rule. ' +
                  `Up to ${MONITOR_MAX_CONDITIONS} conditions. duration_seconds, window_seconds and count_threshold stay rules of the whole set, not of one condition each. ` +
                  'The first condition is the one the learned band attaches to, and the backend mirrors it onto the flat rule. ' +
                  'Every entity_id is that entity\'s UUID, never its key or a guess. ' +
                  'On an update, conditions: [] clears back to the flat rule and leaving the field out keeps what is stored.',
                items: {
                  type: 'object',
                  properties: {
                    entity_id: { type: 'string', description: 'The UUID of one entity of the device this task watches, never its key or a display name.' },
                    operator: { type: 'string', enum: [...MONITOR_OPERATORS] },
                    value: { type: 'string', description: 'The value this condition compares, as a string, e.g. "60".' },
                  },
                  required: [...MONITOR_CONDITION_FIELDS],
                  additionalProperties: false,
                },
              },
              logic: {
                type: 'string',
                enum: [...MONITOR_LOGICS],
                description:
                  '"all" fires when every condition holds, "any" when one of them does. Only meaningful beside conditions; ' +
                  'the backend reads an omitted logic as "all".',
              },
              duration_seconds: { type: 'integer', description: 'How long a condition must hold (sustained).' },
              window_seconds: { type: 'integer', description: 'The observation window (flapping).' },
              count_threshold: { type: 'integer', description: 'How many transitions inside the window count as flapping.' },
              repeat_seconds: { type: 'integer', description: 'How often to remind while offline (offline_reminder).' },
              enabled: { type: 'boolean' },
              strategy: {
                type: 'string',
                description:
                  'Leave it out: only "simple" may be written here. A learned range is installed with strategy_propose then strategy_activate, ' +
                  'and "simple" returns the task to the owner\'s explicit threshold alone.',
              },
              parent_id: { type: 'string', description: 'Optional: the parent task\'s UUID (from action "list") when this task continues another task. Leave it out otherwise — never an empty string.' },
              source_config: {
                type: 'object',
                description:
                  'What a source kind reads, for create and update. A device kind has no source_config. ' +
                  'merchant_transaction and revenue need merchant_ids; report needs include and, when it includes revenue, merchant_ids; ' +
                  'external_tool needs the tool and one scope this agent already has. ' +
                  'Omit what the owner did not say instead of filling it in: an assumed period reports on the wrong window.',
                properties: {
                  merchant_ids: {
                    type: 'array',
                    items: { type: 'string' },
                    description: `The billing accounts this rule reads, as ids a workspace tool returned (never names), at most ${SOURCE_MAX_MERCHANTS}.`,
                  },
                  period: {
                    type: 'string',
                    enum: [...SOURCE_PERIODS],
                    description: 'The calendar unit measured in the profile timezone: a local day, week or month, never a rolling duration.',
                  },
                  compare: {
                    type: 'string',
                    enum: [...SOURCE_COMPARES],
                    description: 'What a revenue number is compared with. same_period_last_day is day-only and same_period_last_week does not apply to a month.',
                  },
                  failure_scope: {
                    type: 'string',
                    enum: [...SOURCE_FAILURE_SCOPES],
                    description: 'automation_failure: "execution" counts failed runs, "node" counts runs that logged a failed node. They answer different questions.',
                  },
                  include: {
                    type: 'array',
                    items: { type: 'string', enum: [...SOURCE_INCLUDES] },
                    description: 'The sections of a report. Everything included has to be read from a source this agent may read.',
                  },
                  condition_metric: {
                    type: 'string',
                    enum: [...SOURCE_CONDITION_METRICS],
                    description: 'Makes a report conditional. Leave it out to send every period; with it, operator and value decide whether the report is sent.',
                  },
                  tool: {
                    type: 'string',
                    description: 'external_tool: the tool this evidence comes from. It is checked against the tool a value was actually read from, so it must be the real name.',
                  },
                  scope: {
                    type: 'string',
                    description: 'external_tool: the agent scope the evidence requires. Name one this agent has; a scope is the owner\'s grant and is never widened here.',
                  },
                  check_interval_seconds: {
                    type: 'integer',
                    description: `How often a polled source is read, ${SOURCE_INTERVAL.min}..${SOURCE_INTERVAL.max}. Leave it out for the default cadence.`,
                  },
                },
                additionalProperties: false,
              },
              expected_version: {
                type: 'integer',
                description:
                  'Required for update: the version a previous get returned. The write is refused when the task changed since, ' +
                  'so an edit made in the dashboard or in another turn is not overwritten. Omit it on create.',
              },
            },
            additionalProperties: false,
          },
          strategy: {
            type: 'object',
            description:
              'The proposal for strategy_propose. It is computed from the device\'s own reported values over the lookback and replayed over that same window; ' +
              'the baseline, its sufficiency and its replay in the answer are the backend\'s, never yours to choose. ' +
              'Defaults: lookback 7 days, min_samples 30, multiplier 4.',
            properties: {
              reason: {
                type: 'string',
                description: `Why this range should exist, in the owner\'s words: it is what the owner reviews and the audit keeps. At most ${STRATEGY_LIMITS.reasonChars} characters.`,
              },
              lookback_seconds: {
                type: 'integer',
                description: `How much history to learn from, ${STRATEGY_LIMITS.lookbackSeconds[0]}..${STRATEGY_LIMITS.lookbackSeconds[1]} (one hour to 30 days).`,
              },
              min_samples: {
                type: 'integer',
                description: `How many numeric samples the history must contain before a range can stand, ${STRATEGY_LIMITS.minSamples[0]}..${STRATEGY_LIMITS.minSamples[1]}.`,
              },
              multiplier: {
                type: 'number',
                description: `How wide the range is around the learned median, in robust deviations: ${STRATEGY_LIMITS.multiplier[0]}..${STRATEGY_LIMITS.multiplier[1]}.`,
              },
            },
            additionalProperties: false,
          },
          strategy_activation: {
            type: 'object',
            description:
              'The activation for strategy_activate: one version a previous strategy read or proposal returned. ' +
              'Authority is left out on purpose — an activation from chat is notify-only, and approving control is the owner\'s act in the authenticated dashboard.',
            properties: {
              strategy_version: {
                type: 'integer',
                description: 'The strategy version to install, exactly as a previous strategy read returned it. Never invent one.',
              },
              expected_version: {
                type: 'integer',
                description: 'The task version the strategy was reviewed beside, when you have it. The activation is refused if the rule changed since.',
              },
              authority: {
                type: 'string',
                enum: [STRATEGY_AUTHORITY_NOTIFY],
                description: 'The only authority a chat turn may ask for: notifications. Device control is approved by the owner in the dashboard.',
              },
            },
            additionalProperties: false,
          },
          observation: {
            type: 'object',
            description:
              'The evidence for action "observe", and only for a task whose kind is external_tool: one value the tool read in this run. ' +
              'The runtime refuses a value that is not inside a successful result of the tool you name, so quote what it returned; ' +
              'a timeout or an empty read is reported as incomplete with its reason, never as a value.',
            properties: {
              tool: {
                type: 'string',
                description: 'The tool you just called, exactly as it is registered in this run. It is how the value is checked against what that tool actually returned.',
              },
              value: {
                type: 'string',
                description: `The one value the rule compares, at most ${OBSERVATION_VALUE_MAX} characters, quoted from that result, e.g. "12.4" or "open". Not a record, not a summary.`,
              },
              observed_at: {
                type: 'string',
                description: 'When the source says it observed this, ISO-8601. Leave it out when the answer carries no time of its own; never date a sample to look fresher.',
              },
              incomplete: {
                type: 'boolean',
                description: 'True when the read produced nothing usable. It records a gap and leaves the freshness of the last real reading alone.',
              },
              reason: {
                type: 'string',
                description: 'Why the read produced nothing usable, in one line: a timeout, a permission error, an empty answer. Required with incomplete.',
              },
            },
            additionalProperties: false,
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = isRecord(params) ? params : {}
        const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : ''
        const body = await monitorRequestBody(input, action, monitorActions, evidence, options)
        return textResult(await callDataTool(MONITOR_TOOL, body, options, action === 'list' ? (text) => compactListAnswer(text, MONITOR_LIST_FIELDS) : undefined))
      },
    },
    {
      name: FOLLOWUP_TOOL,
      label: FOLLOWUP_TOOL,
      description:
        (writesAllowed
          ? 'List this agent\'s follow-up tasks, read one, or read its runs. You can also create, update, pause, resume or delete a plan. '
          : 'List this agent\'s follow-up tasks, read one, or read its runs. This run is scheduled or background work, so it cannot create, change, pause, resume or delete a plan: report the change the owner should make in the chat instead. ') +
        'Every list row carries the plan\'s "id": pass that id (not the name) as followup_id to get, update, pause, resume, delete or runs. ' +
        'A follow-up is what happens after a monitoring task fires: a step waits, reads one condition on the device the monitoring task fired for, then reports — and may set one control on that same device. ' +
        'A plan you create is a proposal until the backend answers with the stored plan: report its first due time from that answer, never from your own arithmetic. ' +
        'An approval is the owner\'s, given only in the authenticated dashboard: never send a mandate, and nothing said in chat approves a device, a control or a value. This tool cannot approve or reject a command either; a step that sets a control is stored as a proposal, and its command waits for the owner\'s decision. ' +
        'A command counts only once the device confirms the new value, so never report a device as switched or set from the plan alone.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [...followupActions],
            description: 'list takes no id; get, update, pause, resume, delete and runs need followup_id.',
          },
          followup_id: {
            type: 'string',
            description: 'The "id" field of the plan a previous list or get returned, never its name. Never invent one. An exact plan name is resolved to its id from a list read.',
          },
          followup: {
            type: 'object',
            description:
              'The plan for create and update. It hangs off one monitoring task (monitor_id) and is a list of at most 8 forward-only steps. ' +
              'Each step waits wait_seconds, then compares entity_key on the device the run belongs to with operator/value; a step with no entity_key and no operator is a pure wait. ' +
              'When the condition holds, the step\'s action sets that device\'s control to one absolute value. When it does not, on_mismatch decides: continue, stop, or retry after recheck_seconds, at most max_attempts times. ' +
              'A plan never carries a mandate: approving the device ids, the controls and the exact values is the owner\'s act in the authenticated dashboard, and a payload that sends one is refused rather than trimmed.',
            properties: {
              monitor_id: { type: 'string', description: 'The monitoring task this plan follows, from manage_agent_monitors (action "list"). A plan with no monitor never fires.' },
              name: { type: 'string', description: 'Short name the owner will also see, e.g. "Pump leak check".' },
              instruction: { type: 'string', description: 'The plan in the owner\'s words, including what to report and when not to.' },
              device_id: { type: 'string', description: 'Only for a plan whose monitoring task watches every device: the one device this plan watches. Never invent one.' },
              clear_device_id: { type: 'boolean', description: 'Set true to follow whichever device the monitoring task fired for, instead of one pinned device.' },
              steps: {
                type: 'array',
                description: `At most ${FOLLOWUP_LIMITS.steps} steps, evaluated in order, never backwards.`,
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', description: 'What this step does, e.g. "check flow after the pump has run".' },
                    wait_seconds: { type: 'integer', description: `Delay before this step is first evaluated, 0..${FOLLOWUP_LIMITS.waitSeconds}.` },
                    recheck_seconds: { type: 'integer', description: `Gap before a retry, ${FOLLOWUP_LIMITS.recheckSeconds[0]}..${FOLLOWUP_LIMITS.recheckSeconds[1]}; required when on_mismatch is retry.` },
                    max_attempts: { type: 'integer', description: 'How many times this step may be evaluated, 1..10.' },
                    entity_key: { type: 'string', description: 'The entity key read on the run\'s device, e.g. "flow_rate". Omit it for a pure wait or an availability check.' },
                    operator: { type: 'string', enum: [...MONITOR_OPERATORS], description: 'How the observed value is compared. Omit it only for a pure wait step.' },
                    value: { type: 'string', description: 'The value the observation is compared with, as a string. Required when entity_key or operator is set.' },
                    action: {
                      type: 'object',
                      description: 'Runs when the condition holds: set this device\'s control to one absolute value. It is stored as a proposal until the owner approves that device, that control and that value in the dashboard.',
                      properties: {
                        kind: { type: 'string', enum: [FOLLOWUP_ACTION_KIND], description: 'Leave it out: setting an absolute value is the only action a plan performs.' },
                        entity_key: { type: 'string', description: 'The controllable entity on the run\'s device, e.g. "pump_switch".' },
                        value: { type: 'string', description: 'The absolute value to set, exactly as the owner asked for it. The owner approves it in the dashboard; a value they did not approve is not yours to choose.' },
                      },
                      additionalProperties: false,
                    },
                    on_mismatch: { type: 'string', enum: [...FOLLOWUP_MISMATCH_POLICIES], description: 'What a false condition does: continue (default), stop the plan, or retry this step.' },
                  },
                  additionalProperties: false,
                },
              },
              expires_in_seconds: { type: 'integer', description: 'How long the plan stays armed; 0 means until stopped. At most 30 days.' },
              enabled: { type: 'boolean', description: 'Leave it out unless the owner asked to create the plan paused.' },
              expected_version: { type: 'integer', description: 'Required for update: the version a previous get returned. The write is refused when the plan changed since, so an edit made in the dashboard is not overwritten.' },
            },
            additionalProperties: false,
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = isRecord(params) ? params : {}
        const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : ''
        const body = await followupRequestBody(input, action, followupActions, options)
        return textResult(await callDataTool(FOLLOWUP_TOOL, body, options, action === 'list' ? (text) => compactListAnswer(text, FOLLOWUP_LIST_FIELDS) : undefined))
      },
    },
    // Paid work that credit or the agent budget refused is not lost: the backend keeps
    // it as a deferred step, and this is how a later run continues it. Resuming runs the
    // question the step was deferred with — the payload cannot be edited here — so the
    // model reads the answer against the world as it is now and asks a new question if
    // the evidence moved.
    {
      name: RESUME_TOOL,
      label: RESUME_TOOL,
      description:
        'Continue a paid AI step (the data reader or the decision assistant) that was deferred because credit or the agent budget was exhausted. ' +
        'Action "list" shows the steps this conversation may continue; action "resume" runs one of them and returns its answer. ' +
        'Only this conversation\'s steps are offered: a step another thread asked for is not yours to read back, and the backend refuses it. ' +
        'When this turn was started because the credit is back, that request is the one to act on: resume the waiting step and report it here. ' +
        'Otherwise resume only a step the current work still needs: a step past its deadline or attempt limit is gone, and resuming one whose evidence has changed wastes the owner\'s credit — ask a fresh question instead.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'resume'],
            description: 'list the deferred steps, or resume exactly one by id.',
          },
          deferral_id: {
            type: 'string',
            description: 'The id a previous list returned. Required for action "resume"; never invent one.',
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
        const input = (params ?? {}) as { action?: unknown; deferral_id?: unknown }
        if (input.action === 'resume') {
          const id = typeof input.deferral_id === 'string' ? input.deferral_id.trim() : ''
          if (!id) throw new Error(`${RESUME_TOOL} resume needs the deferral_id a list returned`)
          // One attempt: a resume is a paid provider call, and a resend after an
          // unanswered call could pay for the same answer twice.
          return textResult(await callRuntimeTool(RESUME_TOOL, `${runPath}/deferred-tools/${encodeURIComponent(id)}/resume`, {}, options, CHANGE_ATTEMPTS, _toolCallId))
        }
        return textResult(await callRuntimeTool(RESUME_TOOL, `${runPath}/deferred-tools`, {}, options, TOOL_ATTEMPTS, _toolCallId))
      },
    },
  ]
  const tools: AgentTool[] = [
    ...backendTools,
    createSetExpressionTool(),
    createReportFindingsTool(),
    ...(!localOnly && writesAllowed ? [createRenameTool(options)] : []),
    ...(options.chat ? [createRecallTool(options.chat), createMemoryTool(options.chat)] : []),
    ...(!localOnly && options.scheduledRun ? [createFinishWithoutReportTool()] : []),
  ]
  // A write tool tells pi not to overlap it with anything else in the batch.
  return tools.map((tool) => SEQUENTIAL_TOOLS.has(tool.name)
    ? { ...tool, executionMode: 'sequential' as const }
    : tool)
}

/**
 * The one way a scheduled run ends without a chat message: the model calls it
 * after finishing the check, with no answer text. The engine ends the loop on the
 * call and the Worker reports the run as silent, so no assistant message exists.
 */
function createFinishWithoutReportTool(): AgentTool {
  return {
    name: FINISH_WITHOUT_REPORT_TOOL,
    label: FINISH_WITHOUT_REPORT_TOOL,
    description:
      'End this scheduled run with no chat message when the check is finished and there is nothing the owner needs to be told. ' +
      'Call it with no answer text: the run completes, its checks stay recorded, and the owner receives no message. ' +
      'When the check found something to report, or could not complete, write the answer instead of calling this.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(): Promise<AgentToolResult<unknown>> {
      return textResult(FINISH_WITHOUT_REPORT_TEXT)
    },
  }
}

/** models.AgentConversationTitleMaxLength: the backend stores a title by runes. */
const RENAME_TITLE_MAX = 200

/**
 * Naming the thread this run is in, over the same MCP seam as the data tools. It is
 * offered on the interactive lane only (see turnWritesAllowed), and it is the
 * owner's name: the model sends their words, never a name it chose on its own.
 */
function createRenameTool(options: AgentRuntimeToolOptions): AgentTool {
  return {
    name: RENAME_TOOL,
    label: RENAME_TOOL,
    description:
      'Rename the thread you are in, only when the owner asks for it; do not name threads on your own. ' +
      `Send the owner's own words as the title, at most ${RENAME_TITLE_MAX} characters. ` +
      'A thread the owner already named keeps that name: this tool answers what the thread is called, and reporting that name is the whole answer.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: `The new name of this thread, in the owner's language and words, at most ${RENAME_TITLE_MAX} characters.`,
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = isRecord(params) ? params : {}
      const title = typeof input.title === 'string' ? input.title.trim() : ''
      if (!title) {
        throw new Error(
          `${RENAME_TOOL} needs the "title" the owner asked for: ask them what to call this thread instead of naming it yourself. Nothing was sent.`,
        )
      }
      const length = [...title].length
      if (length > RENAME_TITLE_MAX) {
        throw new Error(
          `A thread title must be at most ${RENAME_TITLE_MAX} characters and this one is ${length}: send the owner's words shortened, ` +
            'instead of what the backend will refuse. Nothing was sent.',
        )
      }
      const answer = await callDataTool(RENAME_MCP_TOOL, { title }, options)
      // The answer is the stored thread: a thread the owner already named keeps its
      // name, so a different title means the rename did not land and reporting it as
      // done would be a lie the owner reads in their own sidebar.
      const stored = answeredTitle(answer)
      if (stored && stored !== title) {
        throw new Error(
          `${RENAME_TOOL} did not rename this thread: it is still called "${stored}". A thread name is not always the agent's to change ` +
            '(an owner rename, or a name from before this rule). Report the name it has and do not send this again.',
        )
      }
      return textResult(`This thread is now called "${stored || title}".`)
    },
  }
}

/**
 * The title the backend answered with, out of the MCP text answer
 * (`{status_code, body:{data:{title}}}`). Empty when the answer carries none, so an
 * answer shape this release does not know still reports the call as done.
 */
function answeredTitle(answer: string): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(answer || '{}')
  } catch {
    return ''
  }
  const body = isRecord(parsed) && isRecord(parsed.body) ? parsed.body : parsed
  const data = isRecord(body) && isRecord(body.data) ? body.data : body
  const title = isRecord(data) ? data.title : undefined
  return typeof title === 'string' ? title.trim() : ''
}

/**
 * The recall tool: it reads this workspace's own chat storage, so it sends no
 * runtime request and needs no MCP scope. A thread belongs to one agent, so the
 * scope comes from the turn and the model can only name a thread inside it.
 */
function createRecallTool(store: AgentChatStore): AgentTool {
  return {
    name: RECALL_TOOL,
    label: RECALL_TOOL,
    description:
      'Recall what you concluded in another thread of your own. Your prompt holds only this thread, so use this when the owner refers to earlier work or to a different task. ' +
      'Pass thread_id to read one known thread, or words to search your other threads; with neither you get their newest messages. ' +
      'The answer is oldest-first and capped at 300 characters per message, so read it as a pointer and ask again with thread_id when you need the detail.',
    parameters: {
      type: 'object',
      properties: {
        thread_id: {
          type: 'string',
          description: 'Conversation (thread) id to read. Leave it out to search by words.',
        },
        words: {
          type: 'string',
          description: 'Words to find in your other threads, for example "vending temperature". At most 5 words, matched against stored message text.',
        },
        limit: {
          type: 'integer',
          description: `Maximum messages to answer with, 1-${RECALL_MAX_LIMIT}. Default ${RECALL_DEFAULT_LIMIT}.`,
        },
      },
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = (params ?? {}) as { thread_id?: unknown, words?: unknown, limit?: unknown }
      const threadId = typeof input.thread_id === 'string' ? input.thread_id.trim() : ''
      if (threadId && !UUID_SHAPE.test(threadId)) {
        throw new Error(`${RECALL_TOOL} thread_id must be a conversation id`)
      }
      const hits = await recallThreads({
        ...store,
        threadId,
        words: typeof input.words === 'string' ? input.words : '',
        limit: recallLimit(typeof input.limit === 'number' ? input.limit : undefined),
      })
      if (!hits.length) {
        return textResult('No other thread matched. This thread holds the only context for now.')
      }
      return textResult(JSON.stringify({ messages: hits }))
    },
  }
}

/**
 * The memory tool: deliberate long-term notes in this workspace's chat DB, per
 * agent and namespace. It reads and writes no runtime endpoint and needs no MCP
 * scope; a turn without CHAT_DB is not offered the tool. The journal classifies
 * it as a write like any other internal effect, so an unreachable fence refuses
 * it instead of storing an unrecorded note.
 */
function createMemoryTool(store: AgentChatStore): AgentTool {
  return {
    name: MEMORY_TOOL,
    label: MEMORY_TOOL,
    description:
      'Save, read, search or delete notes in your own long-term memory. Memory is per agent and survives across threads; your prompt carries only this thread, so use it for standing facts the owner asked you to keep (preferences, ids, decisions, definitions) and read them back with action "get" or "search". ' +
      `Notes live in a namespace; leave namespace out to use "${MEMORY_DEFAULT_NAMESPACE}". A note holds at most ${MEMORY_MAX_VALUE_BYTES} bytes. ` +
      'Search matches every word you give against stored note text, newest first, and answers short excerpts: read a note with "get" for the full text. ' +
      'Never store secrets, credentials or payment details.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['save', 'get', 'search', 'delete'],
          description: 'save stores or replaces one note; get reads one note in full; search matches words in stored notes; delete removes one note.',
        },
        namespace: {
          type: 'string',
          description: `Optional bucket for related notes, at most ${MEMORY_MAX_NAMESPACE_CHARS} characters. Leave it out for the default "${MEMORY_DEFAULT_NAMESPACE}" namespace.`,
        },
        key: {
          type: 'string',
          description: `The note's short name. Required for save, get and delete; at most ${MEMORY_MAX_KEY_CHARS} characters.`,
        },
        content: {
          type: 'string',
          description: `The note to store (save). At most ${MEMORY_MAX_VALUE_BYTES} bytes (UTF-8).`,
        },
        query: {
          type: 'string',
          description: 'Words to find in stored notes (search). Every word must match; at most five words are used.',
        },
        limit: {
          type: 'integer',
          description: `Maximum notes to answer with (search), 1-${MEMORY_SEARCH_MAX_LIMIT}. Default ${MEMORY_SEARCH_DEFAULT_LIMIT}.`,
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const input = isRecord(params) ? params : {}
      const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : ''
      if (action === 'save') {
        const entry = await saveMemory(store, { namespace: input.namespace, key: input.key, content: input.content })
        return textResult(`Saved memory "${entry.key}" in namespace "${entry.namespace}".`)
      }
      if (action === 'get') {
        const entry = await getMemory(store, { namespace: input.namespace, key: input.key })
        if (!entry) {
          return textResult(
            `No memory note named "${String(input.key ?? '').trim()}" in namespace "${memoryNamespace(input.namespace)}".`,
          )
        }
        return textResult(JSON.stringify({ memory: entry }))
      }
      if (action === 'search') {
        const hits = await searchMemory(store, { namespace: input.namespace, query: input.query, limit: input.limit })
        if (!hits.length) return textResult('No memory note matched.')
        return textResult(JSON.stringify({ memories: hits }))
      }
      if (action === 'delete') {
        const key = typeof input.key === 'string' ? input.key.trim() : ''
        const deleted = await deleteMemory(store, { namespace: input.namespace, key: input.key })
        if (!deleted) {
          return textResult(
            `No memory note named "${key}" in namespace "${memoryNamespace(input.namespace)}" to delete.`,
          )
        }
        return textResult(`Deleted memory note "${key}".`)
      }
      throw new Error(`${MEMORY_TOOL} action must be one of save, get, search or delete. Nothing was stored, read or deleted.`)
    },
  }
}

/**
 * Workspace tools minus every reserved name. A name stays reserved even while the
 * tool behind it waits for its skill, under **both** of its names: a workspace MCP
 * server must not be able to answer a call to `data_reader` before the real tool is
 * unlocked, and it must not answer `clairic_extract` either — the id a run journaled
 * before the alias existed, and the one a model that learned the old name still says.
 */
export function withoutInternalNames<T extends { name: string }>(base: T[]): T[] {
  return base.filter((tool) => !RESERVED_TOOL_NAMES.includes(tool.name))
}

/**
 * Internal tools win every name collision: a workspace MCP server cannot
 * duplicate or replace a permanent tool, and the removed duplicate is not handed
 * to a sub-agent either.
 */
export function mergeInternalTools<T extends { name: string }>(base: T[], internal: T[]): T[] {
  const reserved = new Set(internal.map((tool) => tool.name))
  return [...base.filter((tool) => !reserved.has(tool.name)), ...internal]
}

/**
 * The tool sets a turn runs with. `parent` is what the model is offered now,
 * `delegable` is what a sub-agent may use, and `locked` is what only a loaded skill
 * can add to either: the paid tools (`LOCKED_TOOL_NAMES`).
 *
 * Delegation is one level deep. A sub-agent gets the delegable set and no internal
 * tool, but it can unlock a paid tool **for itself** (`withSkillUnlocks` per spawn):
 * spending credit in delegated work is the owner's switch, not the model's choice.
 */
export function splitTurnTools(base: AgentTool[], internal: AgentTool[]): { parent: AgentTool[], delegable: AgentTool[], locked: AgentTool[] } {
  const workspace = withoutInternalNames(base)
  const locked = internal.filter((tool) => LOCKED_TOOL_NAMES.includes(tool.name))
  const offered = internal.filter((tool) => !LOCKED_TOOL_NAMES.includes(tool.name))
  return {
    parent: mergeInternalTools(workspace, offered),
    delegable: workspace,
    locked,
  }
}

/**
 * What the model reads when it calls a tool in the same response that unlocked it:
 * the unlock is real, the step is what is missing, so nothing was run and the call
 * is safe to repeat at the next boundary.
 */
export function sameStepUnlockText(tool: string): string {
  return `${tool} is offered from your next step: a skill loaded in this response registers its tools there, never for the call beside it. ` +
    'Nothing was run — call it again on the next step.'
}

/**
 * What the model reads when the name it called was never offered at all: a name it
 * invented, an internal id it remembers from another runtime, or a workspace server
 * whose tool the turn does not have. Nothing ran, and no connection was asked.
 */
export function notOfferedText(tool: string): string {
  return `${tool} is not available in this turn. Call a tool that was offered, or load the skill that provides it with load_skill first. ` +
    'Nothing was run.'
}

/**
 * The refusal a pi loop must answer for a call it could not resolve to a tool it
 * holds (`undefined` when it holds it: that tool's own error is real). A locked
 * name, an internal id and an invented name all read the same sentence here,
 * under the public name the model can call.
 */
export function unresolvedToolText(tool: string, tools: readonly { name: string }[]): string | undefined {
  if (tools.some((entry) => entry.name === tool)) return undefined
  return notOfferedText(publicToolName(tool))
}

/** The text blocks of a tool result, for engines that forward plain text. */
export function agentToolText(result: unknown): string {
  const content = (result as AgentToolResult<unknown> | undefined)?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: 'text', text: string } => block?.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

function textResult(text: string): AgentToolResult<unknown> {
  return { content: [{ type: 'text', text }], details: {} }
}

/**
 * One data tool call, over this run's MCP connection. The client is the one the
 * turn connected for this run, so the backend reads the lane and the run from the
 * token's claims and answers a write from a token that is not bound to a running
 * interactive turn with its own refusal — surfaced here as a tool error, exactly
 * like a workspace MCP tool that failed.
 *
 * One call, never resent: a monitor write carries no idempotency key, so a retry
 * after an unanswered call could store the same change or arm the same plan twice.
 */
async function callDataToolRaw(
  tool: string,
  args: Record<string, unknown>,
  options: AgentRuntimeToolOptions,
): Promise<string> {
  const client = options.mcp
  if (!client) {
    throw new Error(
      `${tool} needs this agent's own MCP connection: the monitoring and follow-up tools are served there. ` +
        'Nothing was sent. Tell the owner the agent cannot reach its tools instead of promising the result.',
    )
  }
  try {
    return await client.call(tool, args)
  } catch (error) {
    // A backend refusal arrives as the MCP proxy's JSON error body; the model and
    // the tool row read the human message, never the raw blob.
    throw new Error(mcpToolErrorText(error))
  }
}

async function callDataTool(
  tool: string,
  args: Record<string, unknown>,
  options: AgentRuntimeToolOptions,
  shape?: (text: string) => string,
): Promise<string> {
  const raw = await callDataToolRaw(tool, args, options)
  return truncate(shape ? shape(raw) : raw, TOOL_RESULT_LIMIT)
}

/** The body of one MCP tool answer: the backend proxy wraps it as {status_code, body}. */
function mcpAnswerBody(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) return null
    return 'status_code' in parsed && 'body' in parsed ? parsed.body : parsed
  } catch {
    return null
  }
}

/** The `{items:[...]}` list rows of an MCP answer, or null when the text is not one. */
function mcpListItems(text: string): Record<string, unknown>[] | null {
  const body = mcpAnswerBody(text)
  if (!isRecord(body)) return null
  const items = Array.isArray(body.items)
    ? body.items
    : isRecord(body.data) && Array.isArray(body.data.items) ? body.data.items : null
  return items ? items.filter(isRecord) : null
}

/**
 * A list answer with only the fields the model needs to pick a task and address
 * it. The full DTO carries the whole instruction (up to 4000 characters per rule)
 * and would push the rest of the rows past the result limit, taking their ids with
 * it.
 */
function compactListAnswer(text: string, fields: readonly string[]): string {
  const items = mcpListItems(text)
  if (!items) return text
  const rows = items.map((item) => {
    const row: Record<string, unknown> = {}
    for (const key of fields) {
      if (item[key] !== undefined) row[key] = item[key]
    }
    return row
  })
  return JSON.stringify({ items: rows })
}

/**
 * One call to the runtime: build once (a request id is created there), send, and
 * turn a refusal into the sentence the model acts on. 4xx is final — a refused
 * call is not retried, because a retry cannot turn a refusal into an answer and
 * may bill twice.
 *
 * `attempts` is 2 for a paid call (its request id makes the resend free), and 1
 * where a resend could pay twice: an unanswered resume is reported as unknown.
 *
 * Everything this returns or throws is text the model reads, so an id the tool
 * service echoes back leaves here as the alias the model knows.
 */
async function callRuntimeTool(
  tool: string,
  path: string,
  body: Record<string, unknown>,
  options: AgentRuntimeToolOptions,
  attempts: number = TOOL_ATTEMPTS,
  callId?: string,
): Promise<string> {
  let failure = ''
  let detail = ''
  for (let attempt = 0; attempt < attempts; attempt++) {
    // A stopped run is never resent: the owner already ended it.
    if (options.signal?.aborted) throw new Error(`${tool} did not finish: the run was stopped before the call could be resent`)
    let response: ToolResponse
    try {
      response = await options.request(path, body, options.signal, callId)
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error)
      failure = `${tool} failed: ${detail}`
      continue
    }
    if (response.status >= 200 && response.status < 300) return publicToolText(truncate(response.body, TOOL_RESULT_LIMIT))
    failure = failureText(tool, response.status, response.body)
    if (response.status < 500) throw new Error(publicToolText(failure))
    detail = errorDetail(response.body) || `HTTP ${response.status}`
  }
  if (attempts === CHANGE_ATTEMPTS) throw new Error(publicToolText(unknownOutcomeText(tool, detail)))
  throw new Error(publicToolText(failure || `${tool} failed`))
}

/**
 * What the model reads when a paid step got no answer. A resume carries no
 * idempotency id either, so the answer may already have been paid for: the only
 * safe next step is reading the steps back, never resending the call.
 */
function unknownOutcomeText(tool: string, detail: string): string {
  return `${tool} got no answer${detail ? ` (${detail})` : ''}, so its result is unknown: the step may already have been continued and paid for. ` +
    'List the deferred steps again (action "list") and continue from what is still waiting. ' +
    'Never send the same call again to find out whether it worked.'
}

/**
 * What the model reads when a call is refused. Credit and rate-limit refusals
 * must not read as "try again": a retry spends the owner's credit on a call the
 * backend has already refused.
 */
function failureText(tool: string, status: number, raw: string): string {
  const code = responseCode(raw)
  const detail = errorDetail(raw)
  const head = `${tool} ${status >= 500 ? 'failed' : 'was refused'} (HTTP ${status})${detail ? `: ${detail}` : ''}`
  if (status === 402 || /CREDIT|BUDGET/i.test(code)) {
    return `${head}. AI credit or the agent budget is exhausted, so nothing ran and nothing was charged. ` +
      'Tell the owner which step is deferred and do not retry this call until credit is available.'
  }
  // A deferred step is not a task and not a task write: its refusals mean the step can no
  // longer be continued (expired, already continued, or from another conversation).
  // Reading the task list back — the answer for a task conflict — cannot bring it back.
  if (tool === RESUME_TOOL && (status === 404 || status === 409)) {
    return `${head}. That deferred step is not yours to continue any more: it expired, it was already continued, or it belongs to another conversation of this agent. ` +
      'Do not retry it and do not re-ask the same question to force it: report what is deferred, and ask a fresh question only if this work cannot be finished without it.'
  }
  if (status === 429) return `${head}. The runtime is rate limiting this tool. Do not retry this call in this turn.`
  if (status === 404) return `${head}. This runtime does not serve ${tool}; say what is unavailable instead of promising the result.`
  if (status === 409) {
    return `${head}. The stored state conflicts with this call; read it again before deciding what happened.`
  }
  return head
}

/** The backend's error code, from `{error}` or `{data:{error}}` (ERROR_RESPONSE_STANDARD). */
function responseCode(raw: string): string {
  const data = errorData(raw)
  if (!data) return ''
  if (typeof data.error === 'string') return data.error
  return typeof data.error_code === 'string' ? data.error_code : ''
}

function errorDetail(raw: string): string {
  const data = errorData(raw)
  if (!data) return raw.trim().slice(0, 160)
  const code = responseCode(raw)
  const message = typeof data.message === 'string' ? data.message : ''
  return [code, message].filter(Boolean).join(': ')
}

function errorData(raw: string): Record<string, unknown> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw || '{}')
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  return isRecord(parsed.data) ? parsed.data : parsed
}

/** The longest one-line tool error the model and the dashboard row read. */
const TOOL_ERROR_LIMIT = 240

/**
 * One MCP tool failure as the sentence the model and the dashboard read.
 *
 * The backend answers a refusal with its ERROR_RESPONSE_STANDARD body
 * (`{status_code, error, message, body}`), and the MCP proxy carries that JSON as
 * the tool's error text. The blob hides the reason in the middle of an object, so
 * the message travels instead — with the code in front when there is one, bounded
 * to one short line. Text that is not an error body is kept as it is.
 */
export function mcpToolErrorText(error: unknown): string {
  const raw = (error instanceof Error ? error.message : String(error ?? '')).trim()
  if (!raw) return 'Tool call failed'
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw
  }
  if (!isRecord(parsed)) return raw
  const body = isRecord(parsed.body) ? parsed.body : parsed
  const message = [body.message, parsed.message]
    .find((value): value is string => typeof value === 'string' && value.trim() !== '')
    ?.trim() || ''
  const code = [body.error, parsed.error]
    .find((value): value is string => typeof value === 'string' && value.trim() !== '')
    ?.trim() || ''
  if (!message) return raw
  const line = code && !message.toUpperCase().startsWith(code.toUpperCase()) ? `${code}: ${message}` : message
  return line.length > TOOL_ERROR_LIMIT ? `${line.slice(0, TOOL_ERROR_LIMIT - 1)}…` : line
}

// ---------------------------------------------------------------------------
// Request shapes
// ---------------------------------------------------------------------------

function clairicBody(params: unknown): Record<string, unknown> {
  const input = isRecord(params) ? params : {}
  const state = boundedState(input.state)
  const fields = input.fields
  if (!isRecord(fields)) {
    throw new Error('The "fields" argument must map output column names to typed specs, e.g. {"maintenance": {"type": "text"}}')
  }
  const names = Object.keys(fields)
  if (!names.length) throw new Error('The "fields" argument needs at least one output column')
  if (names.length > MAX_FIELDS) throw new Error(`At most ${MAX_FIELDS} output columns fit in one extraction; split the work`)
  for (const name of names) validateClairicField(name, fields[name])
  const textFields = names.filter((name) => isRecord(fields[name]) && fields[name].type === 'text')
  if (textFields.length > 1) {
    throw new Error(
      `Only one "text" field fits in one extraction: every text column is its own billed pass over the whole state. ` +
        `Keep "${textFields[0]}" and describe the others as enum, number or compute.`,
    )
  }
  return boundedPaidRequest(CLAIRIC_MODEL_TOOL, 'fields', { request_id: crypto.randomUUID(), state, fields })
}

function validateClairicField(name: string, spec: unknown): void {
  if (!isRecord(spec)) throw new Error(`Field "${name}" needs a spec object with a "type"`)
  const type = typeof spec.type === 'string' ? spec.type : ''
  if (!CLAIRIC_FIELD_TYPES.includes(type as (typeof CLAIRIC_FIELD_TYPES)[number])) {
    throw new Error(`Field "${name}" has type "${type}"; use one of ${CLAIRIC_FIELD_TYPES.join(', ')}`)
  }
  if (type === 'enum' && (!Array.isArray(spec.enum) || !spec.enum.length)) {
    throw new Error(`Field "${name}" is an enum and needs its values in "enum"`)
  }
  if ((type === 'estimate' || type === 'forecast') && !('min' in spec && 'max' in spec)) {
    throw new Error(`Field "${name}" needs "min" and "max" bounds`)
  }
  if (type === 'forecast' && (!Number.isInteger(spec.horizon) || Number(spec.horizon) < 1 || Number(spec.horizon) > 64)) {
    throw new Error(`Field "${name}" is a forecast and needs a "horizon" of 1..64 steps`)
  }
}

function jevBody(params: unknown): Record<string, unknown> {
  const input = isRecord(params) ? params : {}
  const state = boundedState(input.state)
  const questions = input.questions
  if (!isRecord(questions) || !Object.keys(questions).length) {
    throw new Error('The "questions" argument must map question ids to typed questions')
  }
  for (const [id, question] of Object.entries(questions)) validateJevQuestion(id, question)
  return boundedPaidRequest(JEV_MODEL_TOOL, 'questions', { request_id: crypto.randomUUID(), state, questions })
}

function validateJevQuestion(id: string, question: unknown): void {
  if (!isRecord(question)) throw new Error(`Question "${id}" must be a {type, instructions} object`)
  const type = typeof question.type === 'string' ? question.type.trim() : ''
  if (!JEV_QUESTION_TYPES.includes(type as (typeof JEV_QUESTION_TYPES)[number])) {
    throw new Error(`Question "${id}" has type "${type}"; use one of ${JEV_QUESTION_TYPES.join(', ')}`)
  }
  if (typeof question.instructions !== 'string' || !question.instructions.trim()) {
    throw new Error(`Question "${id}" needs "instructions": each question is answered in isolation`)
  }
  if (type !== 'choice') {
    if (type === 'score' && isRecord(question.criteria)) {
      const { min, max } = question.criteria
      if (min !== undefined && max !== undefined && (!Number.isFinite(min) || !Number.isFinite(max) || Number(max) <= Number(min))) {
        throw new Error(`Question "${id}" is a score and needs "criteria.max" greater than "criteria.min"`)
      }
    }
    return
  }
  const choices = isRecord(question.criteria) ? question.criteria.choices : undefined
  if (!Array.isArray(choices) || !choices.length) {
    throw new Error(
      `Question "${id}" is a choice and needs its options in "criteria.choices", including one for insufficient evidence`,
    )
  }
}

/**
 * The monitor request the backend receives. A monitor_id the model wrote as the
 * task's exact name is resolved from a list read, and an update that omitted
 * expected_version reads the stored revision first, so the edit the chat turn
 * intended is not lost to a missing field.
 */
async function monitorRequestBody(
  input: Record<string, unknown>,
  action: string,
  actions: readonly string[],
  evidence: ToolEvidenceLedger,
  options: AgentRuntimeToolOptions,
): Promise<Record<string, unknown>> {
  if (!actions.includes(action)) return monitorBody(input, actions, evidence)
  let next = input
  let monitorId = typeof input.monitor_id === 'string' ? input.monitor_id.trim() : ''
  if (MONITOR_ACTIONS_WITH_ID.includes(action) && monitorId && !isUuidId(monitorId)) {
    monitorId = await resolveTaskIdByName(MONITOR_TOOL, monitorId, 'monitor_id', 'monitoring task', options)
    next = { ...next, monitor_id: monitorId }
  }
  if (action === 'update' && isRecord(input.monitor) && (input.monitor.expected_version === undefined || input.monitor.expected_version === null) && monitorId && isUuidId(monitorId)) {
    const version = await readStoredVersion(MONITOR_TOOL, 'monitor_id', monitorId, options)
    if (version !== undefined) next = { ...next, monitor: { ...input.monitor, expected_version: version } }
  }
  return monitorBody(next, actions, evidence)
}

/**
 * The plan request the backend receives: the same name resolution and revision
 * read as a monitor, because a plan edit faces the same fence.
 */
async function followupRequestBody(
  input: Record<string, unknown>,
  action: string,
  actions: readonly string[],
  options: AgentRuntimeToolOptions,
): Promise<Record<string, unknown>> {
  if (!actions.includes(action)) return followupBody(input, actions)
  let next = input
  let followupId = typeof input.followup_id === 'string' ? input.followup_id.trim() : ''
  if (FOLLOWUP_ACTIONS_WITH_ID.includes(action) && followupId && !isUuidId(followupId)) {
    followupId = await resolveTaskIdByName(FOLLOWUP_TOOL, followupId, 'followup_id', 'follow-up plan', options)
    next = { ...next, followup_id: followupId }
  }
  if (action === 'update' && isRecord(input.followup) && (input.followup.expected_version === undefined || input.followup.expected_version === null) && followupId && isUuidId(followupId)) {
    const version = await readStoredVersion(FOLLOWUP_TOOL, 'followup_id', followupId, options)
    if (version !== undefined) next = { ...next, followup: { ...input.followup, expected_version: version } }
  }
  // A plan names its monitoring task by id; an exact task name resolves the same
  // way, so "follow the VENDING offline check" does not die on the UUID decoder.
  if ((action === 'create' || action === 'update') && isRecord(next.followup)) {
    const monitorId = typeof next.followup.monitor_id === 'string' ? next.followup.monitor_id.trim() : ''
    if (monitorId && !isUuidId(monitorId)) {
      const resolved = await resolveTaskIdByName(MONITOR_TOOL, monitorId, 'monitor_id', 'monitoring task', options)
      next = { ...next, followup: { ...next.followup, monitor_id: resolved } }
    }
  }
  return followupBody(next, actions)
}

/**
 * The id a list answer carries for an exact task name. One exact match resolves;
 * a shared name or no match is refused with the stored ids the model can use,
 * instead of sending a name the backend's strict UUID decoder rejects.
 */
async function resolveTaskIdByName(
  tool: string,
  value: string,
  field: string,
  noun: string,
  options: AgentRuntimeToolOptions,
): Promise<string> {
  const raw = await callDataToolRaw(tool, { action: 'list' }, options)
  const items = mcpListItems(raw)
  if (!items) {
    throw new Error(`"${field}" must be the stored id (a UUID), not "${quotedValue(value)}", and the list answer carried no items to resolve it. Call action "list" and pass the "id" it returned.`)
  }
  const wanted = value.trim().toLowerCase()
  const matches = items.filter((item) => typeof item.name === 'string' && item.name.trim().toLowerCase() === wanted)
  if (matches.length === 1) {
    const id = typeof matches[0].id === 'string' ? matches[0].id.trim().toLowerCase() : ''
    if (!id) {
      throw new Error(`The ${noun} "${quotedValue(value)}" came back without an id; call action "list" and read its id.`)
    }
    return id
  }
  const known = items
    .filter((item) => typeof item.id === 'string' && item.id.trim() !== '')
    .map((item) => `"${String(item.name ?? '')}" = ${item.id}`)
    .join('; ')
  if (matches.length > 1) {
    const choices = matches.map((item) => `${item.id} ("${String(item.name ?? '')}")`).join(', ')
    throw new Error(`"${field}" is ambiguous: "${quotedValue(value)}" matches ${matches.length} ${noun}s (${choices}). Pass the exact id.`)
  }
  throw new Error(
    `"${field}" must be the ${noun} id (a UUID), not "${quotedValue(value)}": ` +
      (known ? `stored ${noun}s are ${known}. Pass the id, not the name, as ${field}.` : `this agent has no stored ${noun} matching that name.`),
  )
}

/**
 * The revision a get returns, so an update that omitted expected_version patches
 * the revision the owner is looking at instead of failing on the fence. No
 * version in the answer returns undefined and leaves the original refusal.
 */
async function readStoredVersion(
  tool: string,
  idField: string,
  id: string,
  options: AgentRuntimeToolOptions,
): Promise<number | undefined> {
  const raw = await callDataToolRaw(tool, { action: 'get', [idField]: id }, options)
  const body = mcpAnswerBody(raw)
  if (!isRecord(body) || typeof body.version !== 'number' || !Number.isFinite(body.version)) return undefined
  return body.version
}

function monitorBody(params: unknown, actions: readonly string[], evidence: ToolEvidenceLedger): Record<string, unknown> {
  const input = isRecord(params) ? params : {}
  const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : ''
  if (!MONITOR_ACTIONS.includes(action as (typeof MONITOR_ACTIONS)[number])) {
    throw new Error(`The "action" argument must be one of ${MONITOR_ACTIONS.join(', ')}. Example: ${MONITOR_ACTION_EXAMPLES.list}`)
  }
  if (!actions.includes(action)) {
    throw new Error(
      `"${action}" is not available in this run: scheduled and background work may only ${[...MONITOR_READ_ACTIONS, ...MONITOR_EVIDENCE_ACTIONS].join(', ')} monitoring tasks. ` +
        'Report the change the owner should make in the chat instead.',
    )
  }
  // Every required part of the call is checked before anything is parsed, so a
  // call missing two things names both and the shape it should have had. An id an
  // action does not use is ignored: a model that fills empty optional strings must
  // not be refused for it.
  const problems: string[] = []
  const monitorId = typeof input.monitor_id === 'string' ? input.monitor_id.trim() : ''
  if (MONITOR_ACTIONS_WITH_ID.includes(action)) {
    if (!monitorId) {
      problems.push('"monitor_id" (the stored task id from action "list")')
    } else if (!isUuidId(monitorId)) {
      problems.push(`"monitor_id" (the UUID action "list" returned — "${quotedValue(monitorId)}" is not one)`)
    }
  }
  if ((action === 'create' || action === 'update') && !isRecord(input.monitor)) {
    problems.push(`"monitor" (${action === 'create' ? 'the task definition' : 'the fields to change'})`)
  }
  if (action === 'observe' && !isRecord(input.observation)) {
    problems.push('"observation" ({tool, value} or {tool, incomplete: true, reason})')
  }
  if (action === 'strategy_propose' && !isRecord(input.strategy)) {
    problems.push('"strategy" (the proposal: reason, and optional lookback_seconds, min_samples, multiplier)')
  }
  if (action === 'strategy_activate' && !isRecord(input.strategy_activation)) {
    problems.push('"strategy_activation" (the version to install: strategy_version)')
  }
  if (problems.length) {
    throw new Error(`Action "${action}" cannot be sent: ${problems.join(', ')}. Example: ${MONITOR_ACTION_EXAMPLES[action]}`)
  }
  const body: Record<string, unknown> = { action }
  if (MONITOR_ACTIONS_WITH_ID.includes(action)) body.monitor_id = monitorId.toLowerCase()
  if (action === 'create' || action === 'update') body.monitor = monitorDefinition(input.monitor, action === 'create')
  if (action === 'observe') body.observation = observationPayload(input.observation, evidence)
  if (action === 'strategy_propose') body.strategy = strategyProposal(input.strategy)
  if (action === 'strategy_activate') body.strategy_activation = strategyActivation(input.strategy_activation)
  return body
}

/**
 * A proposal the runtime can compute: the reason it will be reviewed by, and knobs
 * inside the bounds that keep the history read bounded and the range meaningful.
 * The baseline, its sufficiency and its replay are the runtime's answer, so a value
 * sent for them is refused rather than dropped.
 */
function strategyProposal(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new Error('The "strategy" argument must be the proposal definition: a reason, and optionally lookback_seconds, min_samples and multiplier')
  }
  rejectUnknownKeys(raw, STRATEGY_PROPOSAL_FIELDS, 'The strategy proposal', STRATEGY_PROPOSAL_OWNED_FIELDS)
  const reason = requireText(raw.reason, 'strategy "reason"')
  if ([...reason].length > STRATEGY_LIMITS.reasonChars) {
    throw new Error(`The strategy "reason" must be at most ${STRATEGY_LIMITS.reasonChars} characters: it is what the owner reviews and the audit keeps`)
  }
  const out: Record<string, unknown> = { reason }
  if (raw.lookback_seconds !== undefined && raw.lookback_seconds !== null) {
    out.lookback_seconds = boundedWhole(raw.lookback_seconds, 'strategy "lookback_seconds"', STRATEGY_LIMITS.lookbackSeconds)
  }
  if (raw.min_samples !== undefined && raw.min_samples !== null) {
    out.min_samples = boundedWhole(raw.min_samples, 'strategy "min_samples"', STRATEGY_LIMITS.minSamples)
  }
  if (raw.multiplier !== undefined && raw.multiplier !== null) {
    out.multiplier = boundedNumber(raw.multiplier, 'strategy "multiplier"', STRATEGY_LIMITS.multiplier)
  }
  return out
}

/**
 * An activation names one reviewed version and nothing else.
 *
 * Authority is not a choice here: the runtime answers its own default (notify) and
 * refuses control for any request that is not a human in the dashboard, so asking
 * for it would only be a way for the turn to attempt what it may never have. The
 * refusal is worded, not silent: a downgraded activation would leave the model
 * believing a device write was approved.
 */
function strategyActivation(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new Error('The "strategy_activation" argument must be the activation: the strategy_version a previous propose or strategy read returned, and optionally expected_version')
  }
  rejectUnknownKeys(raw, STRATEGY_ACTIVATION_FIELDS, 'The strategy activation', STRATEGY_OWNED_FIELDS)
  const out: Record<string, unknown> = {
    strategy_version: wholeNumber(raw.strategy_version, 'strategy activation "strategy_version"'),
  }
  if (raw.expected_version !== undefined && raw.expected_version !== null) {
    out.expected_version = wholeNumber(raw.expected_version, 'strategy activation "expected_version"')
  }
  if (raw.authority !== undefined && raw.authority !== null) {
    const authority = typeof raw.authority === 'string' ? raw.authority.trim().toLowerCase() : ''
    if (authority !== STRATEGY_AUTHORITY_NOTIFY) {
      throw new Error(
        'A strategy cannot grant itself control over a device: notify_and_control is the owner\'s decision in the authenticated dashboard, for one exact strategy version. ' +
          'Activate notifications, or ask the owner to approve control there.',
      )
    }
    out.authority = STRATEGY_AUTHORITY_NOTIFY
  }
  return out
}

/**
 * The task definition as the backend stores it: only fields a model may choose,
 * and only rules that can actually be evaluated. `id`, `status` and the timestamps
 * are dropped — status becomes active when the backend confirms the task, never
 * because a model asked for it.
 */
function monitorDefinition(raw: unknown, creating: boolean): Record<string, unknown> {
  const action = creating ? 'create' : 'update'
  if (!isRecord(raw)) {
    throw new Error(`Action "${action}" needs "monitor": the task definition. Example: ${MONITOR_ACTION_EXAMPLES[action]}`)
  }
  const out: Record<string, unknown> = {}
  const problems: string[] = []
  for (const key of MONITOR_FIELDS) {
    if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key]
  }
  for (const key of MONITOR_TEXT_FIELDS) {
    if (!(key in out)) continue
    if (typeof out[key] !== 'string') {
      problems.push(`"${key}" must be text`)
      delete out[key]
      continue
    }
    const text = out[key].trim()
    if (!text) {
      // An optional field (device_id, entity_id, parent_id, strategy) sent as an
      // empty string is the same as omitted; a required empty one is reported below.
      delete out[key]
    } else {
      out[key] = text
    }
  }
  if ('kind' in out) {
    const kind = typeof out.kind === 'string' ? out.kind.trim() : ''
    if (!kind) delete out.kind
    else if (!MONITOR_ALL_KINDS.includes(kind as (typeof MONITOR_ALL_KINDS)[number])) {
      problems.push(`"kind" must be one of ${MONITOR_ALL_KINDS.join(', ')}`)
    } else {
      out.kind = kind
    }
  }
  if ('operator' in out && !MONITOR_OPERATORS.includes(out.operator as (typeof MONITOR_OPERATORS)[number])) {
    problems.push(`"operator" must be one of ${MONITOR_OPERATORS.join(', ')}`)
  }
  // The backend decodes these four id fields as UUIDs: a device_secret_id, an entity
  // key or a display name fails its strict decoder with one opaque "Invalid monitor
  // request", so the shape is refused here instead of spending a request on it.
  for (const [key, hint] of [
    ['device_id', 'the device UUID get_device_uptime returns as "device_id", never the device_secret_id ("dev-…")'],
    ['entity_id', 'the entity UUID, never its key'],
    ['parent_id', 'the parent task UUID from action "list"'],
  ] as const) {
    if (!(key in out)) continue
    const id = String(out[key]).trim()
    if (!isUuidId(id)) problems.push(`"${key}" must be ${hint} (got "${quotedValue(id)}")`)
    else out[key] = id.toLowerCase()
  }
  if ('logic' in out && !MONITOR_LOGICS.includes(out.logic as (typeof MONITOR_LOGICS)[number])) {
    problems.push(`"logic" must be one of ${MONITOR_LOGICS.join(', ')}`)
  }
  if ('enabled' in out && typeof out.enabled !== 'boolean') problems.push('"enabled" must be true or false')
  if ('clear_device_id' in out && typeof out.clear_device_id !== 'boolean') {
    problems.push('"clear_device_id" must be true or false')
  }
  if (creating) {
    for (const key of ['name', 'instruction', 'kind']) {
      if (!(key in out)) problems.push(`"${key}" (${MONITOR_FIELD_ASKS[key]}) is required`)
    }
    const kind = typeof out.kind === 'string' ? out.kind : ''
    if (kind) {
      const rule = MONITOR_KIND_RULES[kind]
      const sourceKind = (MONITOR_SOURCE_KINDS as readonly string[]).includes(kind)
      const composed = Array.isArray(out.conditions) && out.conditions.length > 0
      for (const key of rule?.needs || []) {
        if (key in out) continue
        if (composed && MONITOR_CONDITION_FIELDS.includes(key)) continue
        problems.push(`"${key}" (${MONITOR_FIELD_ASKS[key]}) is required`)
      }
      if (sourceKind) {
        if ('source_config' in out && !isRecord(out.source_config)) {
          problems.push('"source_config" must be an object')
        } else if (isRecord(out.source_config)) {
          for (const key of SOURCE_CONFIG_NEEDS[kind] || []) {
            if (!(key in out.source_config)) {
              problems.push(`"source_config.${key}" (${SOURCE_CONFIG_FIELD_ASKS[key]}) is required`)
            }
          }
        }
      }
    }
    if ('expected_version' in out) {
      problems.push('"expected_version" belongs to update only: leave it out on create and read the stored version from the answer')
    }
  } else if (!('expected_version' in out)) {
    problems.push('"expected_version" (the revision a previous get returned, action "get") is required for update')
  }
  // Field shapes and bounds are checked in the same pass, so one retry fixes
  // every value the backend would have refused.
  if ('value' in out) {
    try {
      out.value = thresholdValue(out.value)
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
    }
  }
  for (const key of MONITOR_COUNT_FIELDS) {
    if (!(key in out)) continue
    try {
      out[key] = positiveInteger(out[key], key)
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
    }
  }
  const kindForFloors = typeof out.kind === 'string' ? out.kind : ''
  for (const [key, min] of Object.entries(MONITOR_KIND_RULES[kindForFloors]?.floors || {})) {
    if (!(key in out)) continue
    try {
      out[key] = positiveInteger(out[key], key, min)
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
    }
  }
  if (problems.length) {
    throw new Error(
      `Cannot ${action} a monitoring task: ${problems.join('; ')}. Example: ${MONITOR_ACTION_EXAMPLES[action]}`,
    )
  }
  // A composed rule and its logic travel exactly as sent: which kinds may combine
  // conditions is the backend's rule, and its refusal reaches the model as a tool error.
  const conditions = 'conditions' in out ? monitorConditions(out.conditions) : []
  if ('conditions' in out) out.conditions = conditions
  if ('strategy' in out && out.strategy !== MONITOR_STRATEGY) {
    throw new Error(
      `The monitor "strategy" must be "${MONITOR_STRATEGY}": a learned range is installed by activating a proposed version ` +
        '(action "strategy_propose", then "strategy_activate"), not by writing the rule. Send "simple" to go back to the explicit threshold alone.',
    )
  }
  for (const [key, max] of MONITOR_TEXT_LIMITS) {
    if (key in out && [...String(out[key])].length > max) {
      throw new Error(`The monitor "${key}" must be at most ${max} characters`)
    }
  }
  const kind = String(out.kind || '')
  const sourceKind = (MONITOR_SOURCE_KINDS as readonly string[]).includes(kind)
  if (sourceKind) {
    // A source rule names a workspace source. A device or entity id here would be
    // ignored by the evaluator, so it is refused instead of stored as a dead field.
    if ('device_id' in out || 'entity_id' in out || 'clear_device_id' in out) {
      throw new Error(
        `A "${kind}" monitoring task reads a source, not a device entity: leave "device_id", "entity_id" and "clear_device_id" out ` +
          'and name what it reads in "source_config".',
      )
    }
    if (creating && !('source_config' in out)) {
      throw new Error(
        `A "${kind}" monitoring task needs "source_config": ${sourceConfigAsk(kind)}. ` +
          'Ask the owner which source it covers instead of creating a task that reads nothing.',
      )
    }
    if ('source_config' in out) out.source_config = sourceConfig(out.source_config)
    if (creating) requireSourceConfig(out, kind)
  } else if ('source_config' in out) {
    throw new Error(
      'The monitor "source_config" belongs to a source monitoring task (merchant_transaction, revenue, automation_failure, ' +
        'ai_credit, report, external_tool); a device task reads one entity of one device.',
    )
  }
  // An availability rule compares only when the operator and its value travel
  // together; the backend refuses an operator without one.
  if (kind === 'availability' && 'operator' in out && !('value' in out)) {
    throw new Error('An "availability" monitoring task with an operator also needs "value"')
  }
  if ('expected_version' in out) out.expected_version = wholeNumber(out.expected_version, 'monitor "expected_version"')
  if (out.clear_device_id === true) {
    // Omission is never a clear, so the clear is asked for by name; and the two
    // opposite instructions in one body are refused rather than resolved.
    if ('device_id' in out) {
      throw new Error('A monitoring task cannot target a device and clear its target at once: send "device_id" or "clear_device_id", not both')
    }
    // Only availability is evaluable without one device; every other kind would be
    // armed across devices the runtime skips.
    if ('kind' in out && out.kind !== 'availability') {
      throw new Error('Only an "availability" monitoring task can span every device: every other kind needs one device_id')
    }
  }
  return out
}

/**
 * What a source kind cannot be created without, in the terms the owner used when
 * they asked for it. A source monitor names the data it reads; there is no
 * "everything" value, because that would be a grant nobody gave.
 */
function sourceConfigAsk(kind: string): string {
  switch (kind) {
    case 'merchant_transaction':
      return 'the billing accounts it reads, as merchant_ids a workspace tool returned'
    case 'revenue':
      return 'the billing accounts whose revenue it compares, as merchant_ids'
    case 'report':
      return 'the sections it includes, and the billing accounts when revenue is one of them'
    case 'external_tool':
      return 'the tool it reads and the scope that grants it'
    default:
      return 'the source it reads'
  }
}

/**
 * The per-kind source configuration is checked on create, where the tool can still
 * ask. On update it is a patch: a partial config has to keep what the owner already
 * set, so only the fields it sends are validated.
 */
function requireSourceConfig(out: Record<string, unknown>, kind: string): void {
  const config = isRecord(out.source_config) ? out.source_config : {}
  const missing = (SOURCE_CONFIG_NEEDS[kind] || []).filter((key) => !(key in config))
  if (missing.length) {
    throw new Error(
      `A "${kind}" monitoring task cannot be created without source_config ${missing.map((key) => `"${key}"`).join(' and ')}: ` +
        `${sourceConfigAsk(kind)}. Ask the owner, or read it with a workspace tool, instead of guessing or covering everything.`,
    )
  }
  // A report that includes revenue reads the ledger, so it names its accounts too.
  if (kind === 'report' && Array.isArray(config.include) && config.include.includes('revenue') && !('merchant_ids' in config)) {
    throw new Error(
      'A "report" monitoring task that includes revenue also needs source_config "merchant_ids": the revenue section reads the ledger ' +
        'of specific billing accounts, and a report over every account is not a report the owner asked for.',
    )
  }
}

/**
 * One source_config as the backend stores it: only the keys a model may choose, each
 * checked against the vocabulary the evaluator understands. A key the evaluator
 * ignores is refused rather than dropped, because the owner would read the stored
 * rule as covering it.
 */
function sourceConfig(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new Error('The monitor "source_config" must be an object naming what the rule reads, e.g. {"merchant_ids": ["<id>"]}')
  }
  rejectUnknownKeys(
    raw,
    SOURCE_CONFIG_FIELDS,
    'The monitor source_config',
    SOURCE_CONFIG_OWNED_FIELDS,
    'what it belongs to is stored by the backend. Send only what the rule reads, and read the stored config back from the answer.',
  )
  const out: Record<string, unknown> = {}
  if (raw.merchant_ids !== undefined && raw.merchant_ids !== null) out.merchant_ids = merchantIDList(raw.merchant_ids)
  for (const [key, allowed] of [
    ['period', SOURCE_PERIODS],
    ['compare', SOURCE_COMPARES],
    ['failure_scope', SOURCE_FAILURE_SCOPES],
    ['condition_metric', SOURCE_CONDITION_METRICS],
  ] as const) {
    if (raw[key] === undefined || raw[key] === null) continue
    requireEnum(raw[key], allowed, `monitor source_config "${key}"`)
    out[key] = raw[key]
  }
  if (raw.include !== undefined && raw.include !== null) out.include = reportSections(raw.include)
  if (raw.tool !== undefined && raw.tool !== null) {
    const tool = requireText(raw.tool, 'source_config "tool"')
    if ([...tool].length > 64) throw new Error('The monitor source_config "tool" must be at most 64 characters')
    out.tool = tool
  }
  if (raw.scope !== undefined && raw.scope !== null) {
    const scope = requireText(raw.scope, 'source_config "scope"')
    if ([...scope].length > 64) throw new Error('The monitor source_config "scope" must be at most 64 characters')
    out.scope = scope
  }
  if (raw.check_interval_seconds !== undefined && raw.check_interval_seconds !== null) {
    out.check_interval_seconds = boundedWhole(
      raw.check_interval_seconds,
      'source_config "check_interval_seconds"',
      [SOURCE_INTERVAL.min, SOURCE_INTERVAL.max],
    )
  }
  // The calendar cannot build every comparison: only a day has a "same time
  // yesterday" window, and a month has no same-week one. Checked when both are sent;
  // a patch that changes one is validated by the backend on the merged rule.
  if (typeof out.period === 'string' && typeof out.compare === 'string') {
    if (out.compare === 'same_period_last_day' && out.period !== 'day') {
      throw new Error(`source_config "compare" same_period_last_day only applies to a period of day, not ${out.period}`)
    }
    if (out.compare === 'same_period_last_week' && out.period === 'month') {
      throw new Error('source_config "compare" same_period_last_week does not apply to a period of month: a month has no same-week window')
    }
  }
  return out
}

/**
 * Merchant ids are ids. A display name here would be refused by the backend anyway,
 * but by then the model has spent a request on a rule it could have asked about.
 */
function merchantIDList(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length) {
    throw new Error(
      'source_config "merchant_ids" must be a non-empty list of the billing accounts this rule reads, as ids a workspace tool returned',
    )
  }
  if (raw.length > SOURCE_MAX_MERCHANTS) {
    throw new Error(`One monitoring task reads at most ${SOURCE_MAX_MERCHANTS} billing accounts; split the rest into another task`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of raw) {
    const id = requireText(entry, 'source_config "merchant_ids" entry').toLowerCase()
    if (!UUID_SHAPE.test(id) || id === '00000000-0000-0000-0000-000000000000') {
      throw new Error(
        `source_config "merchant_ids" entry "${id}" is not a merchant id: read the billing account with a workspace tool and send ` +
          'the id it returned, never a name and never one from an earlier conversation.',
      )
    }
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** The sections of a report, deduplicated, in the owner's order. */
function reportSections(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.length) {
    throw new Error(`source_config "include" must list at least one of ${SOURCE_INCLUDES.join(', ')}`)
  }
  const out: string[] = []
  for (const entry of raw) {
    const section = requireText(entry, 'source_config "include" entry').toLowerCase()
    if (!SOURCE_INCLUDES.includes(section as (typeof SOURCE_INCLUDES)[number])) {
      throw new Error(`source_config "include" entry "${section}" is not a report section; accepted are ${SOURCE_INCLUDES.join(', ')}`)
    }
    if (out.includes(section)) continue
    out.push(section)
  }
  return out
}

/**
 * One observation of an external_tool monitor.
 *
 * The backend compares a value; it cannot tell a measured one from a remembered
 * one. So the value has to appear in a successful result this turn received from
 * the tool the caller names, checked against the run's evidence ledger
 * (runtime/tool-evidence.ts). The backend also checks the tool name against
 * the stored monitor before accepting a reading or a gap.
 */
function observationPayload(raw: unknown, evidence: ToolEvidenceLedger): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new Error(
      'The "observation" argument must be what one external read returned: {tool, value} or {tool, incomplete: true, reason}',
    )
  }
  rejectUnknownKeys(
    raw,
    OBSERVATION_FIELDS,
    'The observation',
    OBSERVATION_OWNED_FIELDS,
    'what the evidence is attributed to, and what it ended up doing, are stored by the backend. Send the value or the gap, ' +
      'and read the recorded value, gap and event back from the answer.',
  )
  if (raw.incomplete !== undefined && raw.incomplete !== null && typeof raw.incomplete !== 'boolean') {
    throw new Error('The observation "incomplete" must be true or false')
  }
  const tool = requireText(raw.tool, 'observation "tool"')
  if (raw.incomplete === true) {
    // A gap is a read that failed, not one that was predicted: silence that nobody
    // attempted would leave the rule trusting an old reading as if it were current.
    if (!evidence.attempted(tool)) {
      throw new Error(
        `Observation refused: this run never called "${tool}". Call the tool the monitoring task names and report what it did — ` +
          'a gap is a read that failed, not one you expect to fail.',
      )
    }
    if (raw.value !== undefined && raw.value !== null && String(raw.value).trim() !== '') {
      throw new Error('An incomplete observation carries no value: a read that produced nothing usable is a gap, never a zero')
    }
    return { tool, incomplete: true, reason: requireText(raw.reason, 'observation "reason"') }
  }
  const value = requireText(raw.value, 'observation "value"')
  if ([...value].length > OBSERVATION_VALUE_MAX) {
    throw new Error(
      `An observation value must be at most ${OBSERVATION_VALUE_MAX} characters: it is the one value the rule compares, not a record or a summary`,
    )
  }
  if (/[\r\n]/.test(value)) throw new Error('An observation value must be a single line: send the value the rule compares, not the document it came from')
  if (containsSecretShape(value)) {
    throw new Error(
      'Observation refused: this value looks like a credential. A token, key or secret never goes into a monitoring task — it would be stored, ' +
        'repeated in the owner\'s notifications and kept in the audit row. Report the measurement instead.',
    )
  }
  if (!evidence.confirms(tool, value)) {
    throw new Error(
      `Observation refused: this run has no successful "${tool}" result containing "${value}". Call the tool the monitoring task names and ` +
        'quote the value it returned; a remembered, estimated, rounded or assumed number is not evidence the rule may act on.',
    )
  }
  const out: Record<string, unknown> = { tool, value }
  if (raw.observed_at !== undefined && raw.observed_at !== null) out.observed_at = observationTime(raw.observed_at)
  return out
}

/** When the source says it observed the value, or a refusal the backend would have made. */
function observationTime(raw: unknown): string {
  const text = requireText(raw, 'observation "observed_at"')
  const at = new Date(text)
  if (Number.isNaN(at.getTime())) {
    throw new Error('The observation "observed_at" must be an ISO-8601 timestamp, e.g. "2026-12-13T09:00:00Z"')
  }
  if (at.getTime() - Date.now() > OBSERVATION_SKEW_MS) {
    throw new Error('The observation "observed_at" is in the future: a sample dated ahead of now is not a measurement')
  }
  return at.toISOString()
}

function containsSecretShape(value: string): boolean {
  return SECRET_SHAPES.some((shape) => shape.test(value))
}


function boundedState(raw: unknown): string {
  const state = requireText(raw, 'state')
  const bytes = utf8Bytes(state)
  if (bytes > MAX_STATE_BYTES) {
    throw new Error(
      `The "state" argument is ${bytes} bytes; at most ${MAX_STATE_BYTES} fit in one call. ` +
        'Send only the rows and columns this question needs.',
    )
  }
  return state
}

/**
 * The whole request, as the backend measures it — and it measures two different
 * things. The service sums `state` and the payload's own JSON and refuses over
 * MAX_REQUEST_BYTES; the controller reads the body and refuses over MAX_BODY_BYTES.
 * Either refusal is a paid round trip that ends in an error, so both are refused
 * here, before anything is sent.
 */
// `payloadKey` is on the wire; the sentence in the refusal is the name the model
// read, because that is the name it can act on.
function boundedPaidRequest(
  tool: string,
  payloadKey: 'fields' | 'questions',
  body: Record<string, unknown>,
): Record<string, unknown> {
  const counted = utf8Bytes(String(body.state)) + utf8Bytes(JSON.stringify(body[payloadKey]))
  if (counted > MAX_REQUEST_BYTES) {
    throw new Error(
      `This ${tool} request counts ${counted} bytes of state and ${payloadKey}, and the backend accepts ${MAX_REQUEST_BYTES} in one paid call. ` +
        'Nothing was sent: send less state, or split the work into smaller calls.',
    )
  }
  const bodyBytes = utf8Bytes(JSON.stringify(body))
  if (bodyBytes > MAX_BODY_BYTES) {
    throw new Error(
      `This ${tool} request is ${bodyBytes} bytes of JSON and the backend reads at most ${MAX_BODY_BYTES} in one paid call. ` +
        'Nothing was sent: quotes, backslashes and control characters take more bytes on the wire than they count, ' +
        'so send a smaller state, or split the work into smaller calls.',
    )
  }
  return body
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * A composed rule's conditions, checked for shape only: at most
 * MONITOR_MAX_CONDITIONS objects carrying the three fields, sent as they were read.
 * Whether a kind may combine at all, whether an entity belongs to the device, and
 * whether two conditions name the same entity are the backend's rules — its refusal
 * is the answer the model has to read, so nothing about them is guessed here.
 */
function monitorConditions(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) {
    throw new Error('The monitor "conditions" must be a list of {entity_id, operator, value}')
  }
  if (raw.length > MONITOR_MAX_CONDITIONS) {
    throw new Error(
      `The monitor "conditions" carries ${raw.length} conditions; at most ${MONITOR_MAX_CONDITIONS} fit in one rule`,
    )
  }
  return raw.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`Condition ${index + 1} must be {entity_id, operator, value}`)
    // The backend's strict decoder refuses a key it does not know, and one refusal
    // for the whole call hides the reason; name the extra key here instead.
    const unknown = Object.keys(entry).filter((key) => !MONITOR_CONDITION_FIELDS.includes(key))
    if (unknown.length) {
      throw new Error(
        `Condition ${index + 1} has an unknown field "${unknown[0]}"; accepted fields are ${MONITOR_CONDITION_FIELDS.join(', ')}`,
      )
    }
    for (const key of MONITOR_CONDITION_FIELDS) {
      if (typeof entry[key] !== 'string' || !entry[key].trim()) {
        throw new Error(`Condition ${index + 1} needs "${key}": one condition is one entity_id, operator and value together`)
      }
    }
    const entityId = String(entry.entity_id).trim()
    if (!isUuidId(entityId)) {
      throw new Error(
        `Condition ${index + 1} "entity_id" must be the entity UUID, never its key or a display name (got "${quotedValue(entityId)}")`,
      )
    }
    return {
      entity_id: entityId.toLowerCase(),
      operator: String(entry.operator).trim(),
      value: String(entry.value).trim(),
    }
  })
}

function thresholdValue(raw: unknown): string {
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  throw new Error('The monitor "value" must be the threshold as a string, e.g. "60"')
}

function wholeNumber(raw: unknown, label: string, min = 1): number {
  const value = typeof raw === 'string' ? Number(raw.trim()) : raw
  if (!Number.isInteger(value) || Number(value) < min) {
    throw new Error(`The ${label} must be a whole number of at least ${min}`)
  }
  return Number(value)
}

function positiveInteger(raw: unknown, key: string, min = 1): number {
  return wholeNumber(raw, `monitor "${key}"`, min)
}

/** A whole number inside the range the runtime accepts for one knob. */
function boundedWhole(raw: unknown, label: string, [min, max]: readonly [number, number]): number {
  const value = wholeNumber(raw, label, min)
  if (value > max) throw new Error(`The ${label} must be at most ${max}`)
  return value
}

function boundedNumber(raw: unknown, label: string, [min, max]: readonly [number, number]): number {
  const value = typeof raw === 'string' ? Number(raw.trim()) : raw
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`The ${label} must be a number between ${min} and ${max}`)
  }
  return value
}

function requireText(raw: unknown, key: string): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error(`The "${key}" argument must be a non-empty string`)
  return raw.trim()
}

// ---------------------------------------------------------------------------
// Follow-up tasks
// ---------------------------------------------------------------------------

/**
 * A follow-up write is a plan the backend executes unattended, so the request is
 * built to be valid by construction: the action vocabulary is closed, the plan's
 * shape is checked against the bounds the runtime enforces, and a field the
 * backend or the owner owns is refused instead of dropped.
 */
function followupBody(params: unknown, actions: readonly string[]): Record<string, unknown> {
  const input = isRecord(params) ? params : {}
  const action = typeof input.action === 'string' ? input.action.trim().toLowerCase() : ''
  if (FOLLOWUP_DECISION_ACTIONS.includes(action)) {
    throw new Error(
      `A device-control decision is the owner's, made in the dashboard: "${action}" is not a follow-up action, ` +
        'and no tool in this run can approve or reject a command. Ask the owner to answer the held request in the dashboard, ' +
        'then read the run again (action "runs").',
    )
  }
  if (!FOLLOWUP_ACTIONS.includes(action as (typeof FOLLOWUP_ACTIONS)[number])) {
    throw new Error(
      `The "action" argument must be one of ${FOLLOWUP_ACTIONS.join(', ')}. ` +
        'Approving or rejecting a control request is not among them: that decision is the owner\'s, made in the dashboard.',
    )
  }
  if (!actions.includes(action)) {
    throw new Error(
      `"${action}" is not available in this run: scheduled and background work may only ${FOLLOWUP_READ_ACTIONS.join(', ')} follow-up tasks. ` +
        'Report the change the owner should make in the chat instead.',
    )
  }
  const body: Record<string, unknown> = { action }
  if (FOLLOWUP_ACTIONS_WITH_ID.includes(action) || input.followup_id !== undefined) {
    body.followup_id = requireText(input.followup_id, 'followup_id')
  }
  if (action === 'create' || action === 'update') body.followup = followupDefinition(input.followup, action)
  return body
}

/**
 * The plan as the backend stores it: only fields a model may choose, nested shapes
 * checked strictly. `id`, `status`, the revision, a mandate and every approval
 * field are refused by name — a silently dropped `approved_by` would leave a model
 * believing it had approved its own device write.
 */
function followupDefinition(raw: unknown, action: string): Record<string, unknown> {
  if (!isRecord(raw)) throw new Error('The "followup" argument must be the plan definition')
  rejectUnknownKeys(raw, FOLLOWUP_FIELDS, 'The follow-up')
  const out: Record<string, unknown> = {}
  for (const key of FOLLOWUP_FIELDS) {
    if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key]
  }
  for (const key of FOLLOWUP_TEXT_FIELDS) {
    if (key in out) out[key] = requireText(out[key], key)
  }
  for (const key of ['clear_device_id', 'enabled']) {
    if (key in out && typeof out[key] !== 'boolean') throw new Error(`The follow-up "${key}" must be true or false`)
  }
  if ('expires_in_seconds' in out) out.expires_in_seconds = wholeNumber(out.expires_in_seconds, 'follow-up "expires_in_seconds"', 0)
  if ('expected_version' in out) out.expected_version = wholeNumber(out.expected_version, 'follow-up "expected_version"')
  if ('steps' in out) out.steps = followupSteps(out.steps)
  if (action === 'create') {
    for (const key of ['monitor_id', 'steps']) {
      if (!(key in out)) {
        throw new Error(
          `A follow-up needs a "${key}": it follows one monitoring task and carries at least one step. ` +
            'Name the task from manage_agent_monitors (action "list") instead of inventing an id.',
        )
      }
    }
  }
  // An update is a patch over one revision. The version is how the backend tells an
  // intended edit from a stale one, so the tool asks for the one the turn read.
  if (action === 'update' && !('expected_version' in out)) {
    throw new Error(
      'A follow-up update needs "expected_version": read the plan first (action "get") and send the version it returned, ' +
        'so an edit made in the dashboard is refused instead of overwritten.',
    )
  }
  return out
}

function followupSteps(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw) || !raw.length) throw new Error('A follow-up needs at least one step')
  if (raw.length > FOLLOWUP_LIMITS.steps) {
    throw new Error(`At most ${FOLLOWUP_LIMITS.steps} steps fit in one plan; a longer plan is not replayable by an audit`)
  }
  return raw.map((entry, index) => followupStep(entry, index + 1))
}

function followupStep(raw: unknown, position: number): Record<string, unknown> {
  if (!isRecord(raw)) throw new Error(`Step ${position} must be an object`)
  rejectUnknownKeys(raw, FOLLOWUP_STEP_FIELDS, `Step ${position}`)
  const out: Record<string, unknown> = {}
  for (const key of FOLLOWUP_STEP_FIELDS) {
    if (raw[key] !== undefined && raw[key] !== null) out[key] = raw[key]
  }
  for (const key of ['name', 'entity_key', 'value']) {
    if (key in out) out[key] = requireText(out[key], `step ${position} "${key}"`)
  }
  if ('wait_seconds' in out) {
    out.wait_seconds = wholeNumber(out.wait_seconds, `step ${position} "wait_seconds"`, 0)
    if (Number(out.wait_seconds) > FOLLOWUP_LIMITS.waitSeconds) {
      throw new Error(`Step ${position} "wait_seconds" must be at most ${FOLLOWUP_LIMITS.waitSeconds} (one day)`)
    }
  }
  if ('max_attempts' in out) {
    out.max_attempts = wholeNumber(out.max_attempts, `step ${position} "max_attempts"`, FOLLOWUP_LIMITS.attempts[0])
    if (Number(out.max_attempts) > FOLLOWUP_LIMITS.attempts[1]) {
      throw new Error(`Step ${position} "max_attempts" must be at most ${FOLLOWUP_LIMITS.attempts[1]}`)
    }
  }
  if ('recheck_seconds' in out) {
    out.recheck_seconds = wholeNumber(out.recheck_seconds, `step ${position} "recheck_seconds"`, 0)
    if (Number(out.recheck_seconds) > FOLLOWUP_LIMITS.recheckSeconds[1]) {
      throw new Error(`Step ${position} "recheck_seconds" must be at most ${FOLLOWUP_LIMITS.recheckSeconds[1]}`)
    }
  }
  if ('operator' in out) requireEnum(out.operator, MONITOR_OPERATORS, `step ${position} "operator"`)
  if ('on_mismatch' in out) requireEnum(out.on_mismatch, FOLLOWUP_MISMATCH_POLICIES, `step ${position} "on_mismatch"`)
  if (out.on_mismatch === 'retry') {
    // Without an interval a retry is a loop the runtime refuses; under a minute it
    // turns the due sweep into a device-command loop.
    if (!('recheck_seconds' in out) || Number(out.recheck_seconds) < FOLLOWUP_LIMITS.recheckSeconds[0]) {
      throw new Error(
        `Step ${position} is "retry", so "recheck_seconds" of at least ${FOLLOWUP_LIMITS.recheckSeconds[0]} is required: ` +
          'a retry without an interval is a loop',
      )
    }
  }
  if ('action' in out) out.action = followupStepAction(out.action, position)
  // A condition needs both halves: the observation and what it is compared with.
  if ('operator' in out && !('value' in out)) throw new Error(`Step ${position} needs "value" when it has an "operator"`)
  if ('entity_key' in out && !('value' in out)) throw new Error(`Step ${position} needs "value" when it reads "entity_key"`)
  return out
}

function followupStepAction(raw: unknown, position: number): Record<string, unknown> {
  if (!isRecord(raw)) throw new Error(`Step ${position} "action" must be {kind, entity_key, value}`)
  rejectUnknownKeys(raw, FOLLOWUP_ACTION_FIELDS, `Step ${position} action`)
  const kind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : FOLLOWUP_ACTION_KIND
  if (kind !== FOLLOWUP_ACTION_KIND) {
    throw new Error(
      `Step ${position} action "kind" must be "${FOLLOWUP_ACTION_KIND}": setting an absolute value is the only action a plan performs, ` +
        'and only an absolute value can be resent without double-applying an effect',
    )
  }
  return {
    kind: FOLLOWUP_ACTION_KIND,
    entity_key: requireText(raw.entity_key, `step ${position} action "entity_key"`),
    value: requireText(raw.value, `step ${position} action "value"`),
  }
}

/**
 * A field the model must not send is named instead of dropped: the status, the
 * revision and every approval belong to the backend and the owner, and a silently
 * ignored `approved_by` would leave the model believing it decided something.
 */
function rejectUnknownKeys(
  raw: Record<string, unknown>,
  allowed: readonly string[],
  subject: string,
  owned: readonly string[] = FOLLOWUP_OWNED_FIELDS,
  ownedNote: string = FOLLOWUP_OWNED_NOTE,
): void {
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key))
  if (!unknown.length) return
  const held = unknown.filter((key) => owned.includes(key))
  if (held.length) throw new Error(`${subject} cannot set "${held[0]}": ${ownedNote}`)
  throw new Error(`${subject} has an unknown field "${unknown[0]}"; accepted fields are ${allowed.join(', ')}`)
}

function requireEnum(raw: unknown, allowed: readonly string[], label: string): void {
  if (typeof raw !== 'string' || !allowed.includes(raw)) {
    throw new Error(`The ${label} must be one of ${allowed.join(', ')}`)
  }
}

function truncate(text: string, limit: number): string {
  const value = String(text || '')
  return value.length > limit ? `${value.slice(0, limit)}\n…[truncated]` : value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
