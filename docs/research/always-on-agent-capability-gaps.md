# Always-on agent: what it cannot do yet

Deep research, 2026-12-20. Primary sources only (official docs, specifications, SDK
repositories), fetched in-session; each claim links to the page it came from.
Baseline read from this repo (`packages/worker-cf`, `packages/agent-selfhost`,
`docs/`, `contracts/runtime-contract.json`).

Vendor-authored documentation is the evidence here; no independent benchmark was
consulted. Unverified items are listed in §8.

---

## 1. What the runtime does today

- **Two hosts, one source.** Cloudflare Worker (`packages/worker-cf`: Durable Object
  per agent, D1 chat storage, R2 files, DO alarm/Scheduler cron) and a Node 22
  self-host (`packages/agent-selfhost`: SQLite, disk files, outbound WebSocket
  transport, bundled chat UI). `docs/deploy-modes.md`.
- **Turn protocol**: signed `POST /v1/wake`, `/v1/steer`, `/v1/schedules`,
  `/v1/chat-storage`; NDJSON stream of `delta`, `thinking.*`, `tool.*`,
  `usage`, `message.final`, `error`. `contracts/runtime-contract.json`.
- **Loop**: pi (`runAgentLoop`). Providers speak OpenAI Chat Completions or
  Anthropic Messages, BYOK; text-only messages (`claim.history` is
  `{role, content: string}`; `ChatMessage.content` is a string in
  `packages/worker-cf/src/pi/stream-fn.ts`).
- **Durability**: run journal fence (intent before effect, replay cache,
  per-call paid `request_id`), steer inbox, pending reports, TTLs, subrequest
  budget. `docs/steer-and-durability.md`.
- **Memory**: D1/SQLite chat history, compaction + summary memory, `recall_thread`
  (text, newest page only), context budget, tool evidence ledger.
- **Schedules**: cron with the owner's IANA zone; DO alarm (Worker) /
  in-process timer (self-host, catch-up within 1 h, never backfilled).
- **Tools**: MCP Streamable HTTP client (`initialize` protocolVersion
  `2025-03-26`, `tools/list`, `tools/call`, `notifications/progress`), a small set
  of internal tools (monitors, follow-ups, recall, rename, deferred resume,
  device list), two paid tools unlocked by `load_skill`, and `spawn_subagent`
  (depth 1, 2 per run, 3 turns each, read-only delegable tools).
- **Limits**: 4-minute turn cap (backend 5), `MAX_STEPS` default 8, 3 consecutive
  tool failures then a final tool-less summary, subrequest budget 50 (Free) /
  10,000 (Paid), 2 chat turns + 1 background turn per isolate, 12 steer items,
  64 journal calls per run, 4,000-char subagent summary, 16 MiB chat-storage
  body.
- **Observing**: structured logs and a registration diagnostic trace; no
  OpenTelemetry spans.

---

## 2. The gap map

Split by layer: **Core** is runtime/loop behaviour that no new tool can fix;
**Tools tambahan** are additive capabilities (a tool, binding, or protocol
feature) that leave the core turn runner intact; **Lainnya** covers platform
limits, observability, scale, and build-vs-buy decisions.

### 2.1 Core — runtime / loop

| # | What it cannot do yet | Today | What the platform/protocol offers | Sources |
|---|---|---|---|---|
| C1 | **Run work longer than one 4-minute turn** | Turn cap + 8 steps; a crash mid-turn is not repeated (fenced), and the answer is lost with it | Durable multi-step execution: Workflows (`step.sleep` to 365 days, `step.waitForEvent`, per-step unlimited wall, retries), Inngest (run up to 366 days), Temporal event-history replay | [Workflows](https://developers.cloudflare.com/workflows/), [Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/), [Inngest limits](https://www.inngest.com/docs-markdown/durable-execution/limits), [Temporal durable execution](https://docs.temporal.io/durable-execution) |
| C2 | **Pause a tool call for the owner's approval** | Approvals live in the Firmngin backend/dashboard only (`approval.requested` is backend-emitted in the contract); the runtime cannot park and resume a turn | `step.waitForEvent` / `waitForApproval()` (Workflows, up to 365 days), LangGraph `interrupt()` + `Command(resume)`, OpenAI Agents SDK `needs_approval` + `RunState`, Restate `needsApproval` + durable signal, Inngest `step.waitForEvent` | [CF HITL patterns](https://developers.cloudflare.com/agents/concepts/agentic-patterns/human-in-the-loop/), [LangGraph interrupts](https://docs.langchain.com/oss/python/langgraph/interrupts), [OpenAI Agents SDK HITL](https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/human_in_the_loop.md), [Restate human approval](https://docs.restate.dev/harness/human-approval) |
| C3 | **Long-term / semantic memory** | Compaction summary + text recall over the newest page only (`runtime/recall.ts` shortcut) | Managed AI Search (hybrid vector+keyword, metadata filter, MCP endpoint), Vectorize (20M vectors/1536 dims), LangGraph namespaced `Store` | [CF AI Search](https://developers.cloudflare.com/ai-search/), [Vectorize limits](https://developers.cloudflare.com/vectorize/platform/limits/), [LangGraph memory](https://docs.langchain.com/oss/python/concepts/memory) |
| C4 | **Provider-side capabilities** | Chat Completions / Messages local tools only; no prompt caching, structured outputs, reasoning continuity, provider-hosted tools, background mode | OpenAI Responses background mode (2 h/8 h windows, cancel), Conversations, hosted tools, structured outputs; Anthropic prompt caching, context editing/compaction, server tools, Managed Agents; Gemini Interactions `background=true`, Deep Research, managed agents | [OpenAI background](https://developers.openai.com/api/docs/guides/background), [OpenAI tools](https://developers.openai.com/api/docs/guides/tools), [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching), [Anthropic compaction](https://platform.claude.com/docs/en/build-with-claude/compaction), [Gemini interactions](https://aistudio.google.com/docs/interactions-overview) |
| C5 | **Schedule collision policy / backfill** | Missed schedule fires once if within 1 h, otherwise skipped; no defined behaviour when a cron fires while a turn is live | Temporal overlap policies (`Skip` default, `BufferOne`, `BufferAll`, `CancelOther`, `AllowAll`), backfill; Restate `whenBusy` (`queue | steer | interrupt`) and stale-firing fencing id | [Temporal Schedules](https://docs.temporal.io/schedule), [Restate reference architecture](https://docs.restate.dev/ai/reference-architecture) |
| C6 | **Images, audio, file input** | Text-only messages and history | Provider multimodal content; attachments via chat storage exist as R2 objects but never reach the model | code (`stream-fn.ts` `ChatMessage.content: string`), [contract](contracts/runtime-contract.json) |
| C7 | **Durable job queue on the DO** | Scheduler + alarm, one alarm per DO; catch-up logic hand-written | Agents SDK `Lifecycle` job queue (`cf_agents_jobs` SQLite table, retries, `rescheduleAt`); alarms: 15 min wall, 6 automatic retries | [CF job queue](https://developers.cloudflare.com/agents/runtime/lifecycle/job-queue/), [DO alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) |

### 2.2 Tools tambahan — additive, no core rewrite

| # | What it cannot do yet | Today | What the platform/protocol offers | Sources |
|---|---|---|---|---|
| T1 | **Search or read the web** | No web tool at all; only MCP tools backed by Firmngin | Cloudflare Web Search API + `web_search` tool (open beta, via AI Gateway/Workers AI binding), `web_fetch`; Anthropic `web_search`/`web_fetch` server tools; OpenAI hosted web search; OpenRouter `openrouter:web_search` | [CF Web Search](https://developers.cloudflare.com/web-search/), [CF web_search tool](https://developers.cloudflare.com/agents/tools/web-search/), [Anthropic web search](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool), [OpenAI tools](https://developers.openai.com/api/docs/guides/tools) |
| T2 | **Browse a real page** | No browser | Cloudflare Browser Run (headless browser, sessions up to 20 min idle, Agents browser tool) | [CF Browser Run limits](https://developers.cloudflare.com/browser-run/limits/), [CF browser tool](https://developers.cloudflare.com/agents/tools/browser/) |
| T3 | **Execute code / run a sandbox** | No code execution tool; Workers cannot run Linux in-process | Cloudflare Sandboxes (Containers microVM or Dynamic Workers, Paid), E2B (Firecracker microVM, 1 h Hobby / 24 h Pro session caps), Modal Sandboxes (gVisor/microVM), Anthropic code execution, OpenAI code interpreter | [CF Sandboxes](https://developers.cloudflare.com/sandbox/), [E2B pricing](https://e2b.dev/pricing.md), [Modal sandboxes](https://modal.com/docs/guide/sandbox), [Anthropic code execution](https://platform.claude.com/docs/en/agents-and-tools/tool-use/code-execution-tool) |
| T4 | **MCP beyond simple tool calls** | Tools-only client on protocol `2025-03-26`; no resources, prompts, structured output, annotations, elicitation, tasks, OAuth, cancellation; ignores `nextCursor` | Spec `2026-07-28`: `server/discover`, per-request `_meta`, MRTR `InputRequiredResult`, `resultType`, `outputSchema`/`structuredContent`, annotations, `subscriptions/listen`, OAuth 2.1; tasks as Beta extension `io.modelcontextprotocol/tasks` | [MCP 2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog.md), [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools.md), [tasks ext](https://modelcontextprotocol.io/extensions/tasks/overview.md) |
| T5 | **Agent-written memory tool** | Memory is only summary + read-only recall; the model cannot deliberately write long-term facts | Anthropic client-side memory tool (`view`/`create`/`str_replace`/`insert`/`delete` under `/memories`, handler in our storage) | [Anthropic memory tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool) |
| T6 | **Send / receive email or other notification channels** | Nothing outbound except streamed events to Firmngin | Cloudflare Email Service (`send_email` binding + inbound routing), Agents email channel; Inngest HITL Slack pattern | [CF Email Service](https://developers.cloudflare.com/email-service/), [CF agents email](https://developers.cloudflare.com/agents/agent-class/communication-channels/email/) |

### 2.3 Lainnya — platform, observability, scale, strategy

| # | What it cannot do yet | Today | What the platform/protocol offers | Sources |
|---|---|---|---|---|
| O1 | **Distributed tracing / evals** | Structured logs + a diagnostic trace only; no OTel spans, no eval harness | OTel GenAI semantic conventions (Status: Development, repo `semantic-conventions-genai`), Cloudflare OTLP export / Workers Traces, `piTracing()` + `otlp` binding, Langfuse OTLP ingest | [OTel GenAI](https://opentelemetry.io/docs/specs/semconv/gen-ai/index.md), [CF OTLP export](https://developers.cloudflare.com/observability/export/opentelemetry/), [CF agents tracing](https://developers.cloudflare.com/agents/runtime/observability/tracing/) |
| O2 | **Platform limits / traps** | DO alarm handler 15 min wall with 6 automatic retries (must re-arm in `alarm()`); Free plan 10 ms CPU / 50 subrequests; Browser/Sandbox are Paid-only | Re-arm inside `alarm()`; Workflows for long waits; Queues; raise subrequest budget with `[limits]` | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [DO alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), [CF Sandboxes](https://developers.cloudflare.com/sandbox/) |
| O3 | **Scale self-host horizontally** | One writer ceiling, one container per data volume (`docs/self-host.md § 10`) | Out of scope of this research; documented decision | `docs/deploy-modes.md` |
| O4 | **Build vs buy of the whole harness** | Hand-rolled turn runner, scheduler, MCP client, steer inbox, journal | Cloudflare Agents SDK `PiHarness` + `Lifecycle` job queue + `MCPClientManager` (experimental); Anthropic Managed Agents (beta); OpenAI Agents API; Gemini managed agents | [CF PiHarness](https://developers.cloudflare.com/agents/harnesses/pi/), [Anthropic Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview), [OpenAI Agents API](https://developers.openai.com/api/docs/guides/agents-api/overview), [Gemini managed agents](https://aistudio.google.com/docs/antigravity-agent) |

---

## 3. Cloudflare platform options (primary-source quotes)

### 3.1 Workflows — durable multi-step execution

> "With Workflows, you can build applications that chain together multiple steps,
> automatically retry failed tasks, and persist state for minutes, hours, or even
> weeks - with no infrastructure to manage."
> — https://developers.cloudflare.com/workflows/

Limits (Free / Paid): compute per step 10 ms / 30 s (configurable 5 min CPU);
wall-clock per step Unlimited; `step.sleep` up to 365 days; 1,024 / 10,000 steps
per workflow; 100 / 50,000 concurrent instances; waiting instances do not count
against concurrency; 100 MB / 1 GB state; retention 3 / 7–30 days.
— https://developers.cloudflare.com/workflows/reference/limits/

Retries per step (`limit`, `delay`, `backoff`), `NonRetryableError`, rollback
handlers; `step.waitForEvent` for external events/approvals.
— https://developers.cloudflare.com/workflows/build/sleeping-and-retrying/ ,
https://developers.cloudflare.com/workflows/reference/limits/

**Gap closed:** the 4-minute turn cap and "no long-running work". A multi-step
task can be a Workflow instance while a turn stays short.

### 3.2 Sandboxes — code execution

- "Available on Workers Paid plan"; Containers are "a full Linux environment ...
  a microVM with its own kernel and network"; Dynamic Workers run untrusted
  JavaScript, Python, or WebAssembly and block outbound requests.
  — https://developers.cloudflare.com/sandbox/ ,
  https://developers.cloudflare.com/sandbox/concepts/
- Containers stay alive up to 6 h after the DO goes inactive (`setInactivityTimeout`),
  bill memory/disk while running; snapshots in public beta (30-day expiry).
  — https://developers.cloudflare.com/sandbox/concepts/lifetime/

**Gap closed:** code execution. Dynamic Worker is the cheap scoped option;
Containers only when a full Linux environment is needed.

### 3.3 Browser Run

Concurrent browsers 200/account (Paid), browser timeout 60 s of inactivity,
`keep_alive` up to 20 min; the Agents browser tool keeps tabs/cookies/login
across hibernation.
— https://developers.cloudflare.com/browser-run/limits/ ,
https://developers.cloudflare.com/agents/tools/browser/

### 3.4 Agents SDK (`agents`) and `PiHarness`

- "Pi runs the agent loop: the transcript, the inbox of follow-ups and steers,
  model calls, tools, retries, and crash recovery. `PiHarness` gives Pi storage
  in the Durable Object's SQLite database, and wakes the object when Pi has work
  to finish." ... "If the object is evicted mid-run, the job's alarm restarts
  it, Pi reopens its storage, and the run continues." ... "Pi Durable is
  experimental and its API can change in minor releases." (Agents SDK 0.35 uses
  Pi 1.8; `@earendil-works/pi-durable`.)
  — https://developers.cloudflare.com/agents/harnesses/pi/
- `Scheduler` (`agents/schedules`) stores schedules as jobs in the Lifecycle
  queue, sharing the object's alarm. — https://developers.cloudflare.com/agents/runtime/capabilities/scheduler/
- Human-in-the-loop: `waitForApproval()` is "a durable gate backed by Cloudflare
  Workflows, so the wait can last up to 365 days without keeping an Agent
  running"; MCP elicitation as a second pattern.
  — https://developers.cloudflare.com/agents/concepts/agentic-patterns/human-in-the-loop/
- `MCPClientManager` includes "OAuth, elicitation, reconnection after restarts";
  agents publish structured events and connect chat, voice, email, Slack, webhooks.
  — https://developers.cloudflare.com/agents/ ,
  https://developers.cloudflare.com/agents/runtime/capabilities/mcp-client-manager/
- Tracing: `otlp` binding + `tracing` records messages, instructions, tool
  definitions/arguments/results; `PiHarness` "fills in identity, continues traces
  across evictions, and flushes spans automatically".
  — https://developers.cloudflare.com/agents/runtime/observability/tracing/

**Decision:** this is a near-drop-in durable host for the pi loop — but adopting
it would replace our hand-rolled turn runner / steer inbox / journal / scheduler,
and it is explicitly experimental. Strategic bet, not a patch. The additive parts
(`otlp` tracing, `web_search`, browser, sandbox tools) can be used without it.

### 3.5 Web Search / Web Fetch

> "Web Search API lets your AI agents and applications search the Internet and
> ground their responses in live information." ... "Available in open beta" ...
> runs through AI Gateway. Providers: Ceramic.ai, Exa, Linkup.
> — https://developers.cloudflare.com/web-search/

> "The `web_search` tool works with any harness." ... calls the Web Search API
> through AI Gateway via the Workers AI binding.
> — https://developers.cloudflare.com/agents/tools/web-search/

**Gap closed:** web search (and `web_fetch` for reading results), with no harness
change.

### 3.6 Email Service

> "Cloudflare Email Service sends transactional email and handles incoming
> email. ... Email Sending Beta ... Email Routing processes incoming emails with
> Workers or forwards them." Free plan sends only to verified destination
> addresses. — https://developers.cloudflare.com/email-service/

Agents: outbound via `send_email` binding, inbound via routing rule to the
Worker (`onEmail`, `routeAgentEmail`).
— https://developers.cloudflare.com/agents/agent-class/communication-channels/email/

### 3.7 Memory

- AI Search: "Index your content and query it with natural language from a
  Workers binding, REST API, or MCP server." Hybrid search on by default,
  metadata filtering, OCR. — https://developers.cloudflare.com/ai-search/ ,
  https://developers.cloudflare.com/ai-search/concepts/how-ai-search-works/
- Vectorize limits: 20,000,000 vectors/index, 1536 dims, topK 50, 1000 upsert
  batch. — https://developers.cloudflare.com/vectorize/platform/limits/

### 3.8 Platform limits that bite an always-on agent

- Workers limits: cron triggers / queue consumers / **DO alarm handlers 15 min
  wall**; incoming HTTP requests and DO RPC/HTTP unlimited wall; CPU Free 10 ms
  / Paid 30 s default (up to 5 min); subrequests 50 Free / 10,000 Paid; memory
  128 MB; 6 simultaneous outgoing connections per request.
  — https://developers.cloudflare.com/workers/platform/limits/
- DO alarms: at-least-once, exponential backoff from 2 s, **up to 6 retries**;
  docs recommend catching errors and re-arming so the handler retries
  indefinitely. — https://developers.cloudflare.com/durable-objects/api/alarms/
- DO SQLite storage 10 GB per object; SQL row/string 8 MB max.
  — https://developers.cloudflare.com/durable-objects/platform/limits/
- Queues: 100 retries, 14-day retention, 15 min consumer wall, 250 concurrent
  consumers. — https://developers.cloudflare.com/queues/platform/limits/

**Gap closed / trap named:** our `alarm()`-driven scheduling should always
re-arm inside the handler before returning; long work belongs in Workflows.

### 3.9 Observability

- OTLP export of Cloudflare Traces / Workers Traces / Workers Logs; JSON
  encoding only. — https://developers.cloudflare.com/observability/export/opentelemetry/
- Traces config: free accounts have a daily ingestion limit; from 2026-12-01
  persisted traces count toward ingestion/storage usage.
  — https://developers.cloudflare.com/observability/traces/configuration/
- Agent tracing with `otlp` binding + `piTracing()` can emit pi model/tool spans
  even without `PiHarness`. — https://developers.cloudflare.com/agents/runtime/observability/tracing/

---

## 4. Model-provider capabilities and the BYOK boundary

All three major providers now ship the same "capability contract" our runtime
deliberately leaves out: provider-executed tools, server-side run state, and
background runs. Almost all of it needs the first-party endpoint + key; it is
not reachable through an OpenAI-compatible proxy like OpenRouter.

**OpenAI**
- Background mode: "Use background mode to run long-running Responses API
  requests asynchronously, including multi-step agent runs." Set
  `background: true`, poll while `queued`/`in_progress`, cancel at
  `/v1/responses/{id}/cancel`; completion windows `soonest`/`2h`/`8h`; stores
  response data temporarily even with `store: false`.
  — https://developers.openai.com/api/docs/guides/background
- Conversation state (`previous_response_id`, Conversations API).
  — https://developers.openai.com/api/docs/guides/conversation-state
- Hosted tools: web search, file search, code interpreter, computer use, MCP
  connector (`require_approval`), tool search, programmatic tool calling.
  — https://developers.openai.com/api/docs/guides/tools ,
  https://developers.openai.com/api/docs/guides/tools-connectors-mcp
- Structured outputs; reasoning continuity only through previous response items.
  — https://developers.openai.com/api/docs/guides/structured-outputs ,
  https://developers.openai.com/api/docs/guides/reasoning
- Agents SDK: guardrails, human review pause (`needs_approval`, `RunState`,
  sticky decisions), handoffs vs agents-as-tools, sessions, tracing.
  — https://developers.openai.com/api/docs/guides/agents/guardrails-approvals ,
  https://developers.openai.com/api/docs/guides/agents/orchestration
- Agents API (managed Codex harness): managed sessions, sandboxes, subagents,
  scheduled automations. — https://developers.openai.com/api/docs/guides/agents-api/overview

**Anthropic**
- Server-side tools: `web_search` (versions `web_search_20260209`+ with dynamic
  filtering), `web_fetch`, `code_execution` (sandboxed container, data retained
  up to 30 days), MCP connector (beta `mcp-client-2026-11-21`), computer use.
  — https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool ,
  https://platform.claude.com/docs/en/agents-and-tools/mcp-connector ,
  https://platform.claude.com/docs/en/agents-and-tools/tool-use/code-execution-tool
- Portable, BYOK-safe wins: memory tool (client-side file ops under `/memories`,
  "your application runs them"), prompt caching (`cache_control`, 5-min/1-hour
  TTL), structured outputs, context editing and server-side compaction (beta).
  — https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool ,
  https://platform.claude.com/docs/en/build-with-claude/prompt-caching ,
  https://platform.claude.com/docs/en/build-with-claude/context-editing ,
  https://platform.claude.com/docs/en/build-with-claude/compaction
- Claude Agent SDK (runs the Claude Code binary: hooks, permissions, subagents,
  sessions) and Claude Managed Agents (beta: long-running sessions, steer or
  interrupt, scheduled deployments; not ZDR).
  — https://code.claude.com/docs/en/agent-sdk/overview ,
  https://platform.claude.com/docs/en/managed-agents/overview

**Google**
- Gemini Interactions API: `background=true`, `previous_interaction_id`,
  Deep Research (background only), managed agents with a Linux sandbox and
  default `code_execution`/`google_search`/`url_context`; `generateContent` is
  described as legacy. — https://aistudio.google.com/docs/interactions-overview ,
  https://aistudio.google.com/docs/deep-research ,
  https://aistudio.google.com/docs/antigravity-agent

**OpenRouter (BYOK proxy we already support)**
- Has its own server tools: `openrouter:web_search` ("executes the search using
  the configured engine ... native provider search when available or Exa"),
  plus async tools, containers, subagents; uses `/api/v1/responses`.
  — https://openrouter.ai/docs/guides/features/server-tools/web-search

**Tension to respect:** any provider-hosted or proxy-hosted tool executes
effects outside our `journalToolCall` fence and our paid-tool idempotency, and
changes the tool id (a journal replay key). It also trades against the
data-minimal posture (background modes retain data; code-execution containers
retain up to 30 days).

---

## 5. MCP: tools-only client, a breaking spec revision behind

Latest revision is **`2026-07-28`** (revisions since our client: `2025-06-18`,
`2025-11-25`, `2026-07-28`). The current revision is a breaking, stateless era:

- Removed the `initialize`/`notifications/initialized` handshake and
  `Mcp-Session-Id`; every request carries protocol version + client capabilities
  in `_meta`; `server/discover` is mandatory; every result carries `resultType`.
- Removed the HTTP GET stream and SSE resumability; `resources/subscribe` →
  `subscriptions/listen`.
- Server-initiated requests (`sampling/createMessage`, `elicitation/create`,
  `roots/list`) are replaced by the **Multi Round-Trip Request** pattern:
  server returns `InputRequiredResult` (`resultType: "input_required"`) with
  `inputRequests`; client retries the original request with `inputResponses`.
- `outputSchema` + `structuredContent` (introduced `2025-06-18`); tool
  `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`) — explicitly untrusted hints, never the basis for
  un-fencing a call.
- Authorization: OAuth 2.1, RFC 9728 protected-resource metadata, RFC 8707
  resource indicators, PKCE S256, audience binding; DCR deprecated in favour of
  Client ID Metadata Documents.
- Tasks moved to the `io.modelcontextprotocol/tasks` extension (Beta, to core):
  `CreateTaskResult` with `taskId` + TTL + poll interval, `tasks/get`,
  `tasks/update`, `tasks/cancel`.
- Sampling and Roots are **deprecated** as of `2026-07-28`; do not implement.
- Cancellation on Streamable HTTP = closing the response stream; clients
  SHOULD set timeouts and send `progressToken` to receive progress.

Source pages: [2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog.md),
[versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning.md),
[MRTR](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr.md),
[Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http.md),
[tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools.md),
[resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources.md),
[prompts](https://modelcontextprotocol.io/specification/2026-07-28/server/prompts.md),
[discover](https://modelcontextprotocol.io/specification/2026-07-28/server/discover.md),
[elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation.md),
[authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/index.md),
[cancellation](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/cancellation.md),
[progress](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/progress.md),
[tasks extension](https://modelcontextprotocol.io/extensions/tasks/overview.md).

**What our client lacks** (`packages/worker-cf/src/index.ts`, `McpClient`):
`protocolVersion: '2025-03-26'`; `capabilities: {}`; no `_meta` version or
capabilities; no `server/discover`; no `resultType` handling (an
`input_required` result would be treated as a finished tool result); no
`structuredContent`/`outputSchema`; no annotations; no resources/prompts; no
`nextCursor` pagination; no `progressToken`/per-call timeout; no cancellation;
no auth discovery; no tasks.

**Highest-risk incompatibility:** a modern server that asks for input via MRTR or
returns a task handle will be mis-read as a final tool result unless we at least
detect `resultType` and fail fast. The client stays working only while servers
remain backward compatible with `2025-03-26`.

**Also relevant:** `packages/worker-cf/src/pi/tools.ts` keeps a hard-coded
read-only table (`READ_ONLY_TOOLS`) — keep it authoritative; annotations can only
add caution.

---

## 6. Cross-cutting patterns worth copying

**Durable execution.** Everyone records each step's result and replays from the
record: Temporal event history ("Steps that already completed don't run again.
Replay uses their recorded results instead." — https://docs.temporal.io/durable-execution),
Inngest steps (https://www.inngest.com/docs-markdown/durable-execution/durable-agents),
LangGraph checkpoints (https://docs.langchain.com/oss/python/langgraph/persistence),
Workflows steps. Our journal fences *effects*; theirs also memoise *results*, so
a crash mid-turn resumes instead of ending. Resume semantics differ: Inngest
resumes after the last completed step; LangGraph re-runs the whole node containing
`interrupt()` ("any code before the `interrupt` runs again" —
https://docs.langchain.com/oss/python/langgraph/interrupts). Our journal
replay-cache is closer to Inngest; an approval design must not re-run pre-await
effects.

**Human-in-the-loop.** Uniformly "park on a durable wait, resume by id, no
compute held":
- Restate `needsApproval`: suspends on inactivity timeout (~1 min default), no
  wait limit; idempotency key = `invocationId + signalName`; deny on timeout
  (https://docs.restate.dev/harness/human-approval).
- OpenAI Agents SDK `needs_approval` + `RunState`: callable rules fail closed
  when arguments can't be inspected; per-call approval scoped to call id; sticky
  decisions can leak across agents sharing tool names (the doc warns about it) —
  https://raw.githubusercontent.com/openai/openai-agents-python/main/docs/human_in_the_loop.md.
- LangGraph vocabulary: `approve | edit | reject | respond`; per-call vs batched
  pause (https://docs.langchain.com/oss/python/concepts/human-in-the-loop).
- Inngest `step.waitForEvent({ match: "data.approvalId", timeout: "24h" })`
  (https://www.inngest.com/docs-markdown/durable-execution/durable-agents/human-in-the-loop).
- Cloudflare: `step.waitForEvent` / `waitForApproval()` backed by Workflows up to
  365 days.

**Memory.** Two documented layers: thread-scoped checkpoints (short-term) vs
namespaced long-term store with optional embedding index (LangGraph); Anthropic's
memory tool is filesystem-shaped, client-side, path-validated `/memories` ops
(`view`, `create`, `str_replace`, `insert`, `delete`). Vector/semantic memory is
an index over the same store, not a different architecture.

**Tracing / evals.** OTel GenAI conventions exist but are **Status: Development**
and have moved to `open-telemetry/semantic-conventions-genai`
(https://opentelemetry.io/docs/specs/semconv/gen-ai/index.md); concrete attributes:
`gen_ai.operation.name`, `gen_ai.agent.name`, `gen_ai.conversation.id`,
`gen_ai.tool.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens/output_tokens`,
`gen_ai.response.finish_reasons`; eval result event `gen_ai.evaluation.result`.
Langfuse ingests OTLP/HTTP (`POST /api/public/otel/v1/traces`).
(https://raw.githubusercontent.com/open-telemetry/semantic-conventions-genai/main/docs/gen-ai/registry/spans/gen_ai.invoke_agent.internal.md,
https://langfuse.com/llms.txt)

**Scheduling.** Temporal overlap policies: `Skip` (default), `BufferOne`,
`BufferAll`, `CancelOther`, `TerminateOther`, `AllowAll`; backfill; tzdata
warning (https://docs.temporal.io/schedule). Restate: delayed call held by the
runtime, `whenBusy: queue | steer | interrupt`, cancelled call is a no-op and a
stale firing is ignored by invocation id
(https://docs.restate.dev/ai/reference-architecture).

**Sandboxes.** External, separate isolation: E2B Firecracker microVM, 1 h Hobby
/ 24 h Pro per-sandbox session cap, 10/100 concurrent; Modal gVisor containers
or microVMs; Restate harness sandbox persists files across a session. No
in-Worker isolation of Linux.

---

## 7. Recommended order, by the same three layers

### 7.1 Core first

1. **Approval gate.** Add a runtime HITL park/resume: `needsApproval` on tools,
   approval intent journaled under `<tool>:sha256(args)`, park the run, resume
   from a signed approval ingress event carrying an idempotency key, deny on
   timeout. Steer inbox is already the durable inbound path; a Workflow
   `waitForEvent` / `waitForApproval` is the long-wait backing.
2. **Long-running work.** Move multi-step background work and long waits onto
   Cloudflare Workflows (`step.sleep`, `step.waitForEvent`); make every
   `alarm()` re-arm before returning (15 min wall / 6 retries). Consider
   per-step result memoisation in the journal to resume a crashed turn.
3. **Scheduling policy.** Document and enforce the "cron fires while a turn is
   live" policy (`Skip`/`BufferOne`/steer/queue) and add a fencing id so a
   replaced schedule's stale firing is a no-op.
4. **Memory foundation.** Namespace + key on the existing store first; only
   then AI Search or Vectorize hybrid search with per-agent metadata filters.
5. **Provider surface.** Stay proxy-only for BYOK; add structured outputs and
   prompt caching where proxies carry them. Treat OpenAI background/Conversations,
   Anthropic server tools/Managed Agents, Gemini Interactions background and
   provider-hosted tools as first-party-only options with data-retention
   caveats and journal-fence conflicts; OpenRouter's server tools are the only
   proxy-path variants found.

### 7.2 Tools tambahan

6. **MCP hardening before protocol bump.** In `McpClient`: treat a missing
   `resultType` as `"complete"`; detect `resultType: "input_required"` and fail
   fast instead of journaling an interim result; walk `nextCursor`; accept
   `structuredContent`; send `progressToken`; add a per-call timeout with
   close-stream cancellation. Then pick a target revision (`2025-11-25` vs
   `2026-07-28`) — that choice gates MRTR/tasks/resources/prompts/discovery. Do
   not implement Sampling/Roots (deprecated).
7. **Web search + web fetch.** Add Cloudflare `web_search` + `web_fetch`
   (AI binding, open beta); Browser Run only when a page needs interaction.
8. **Agent-written memory tool.** Implement the Anthropic-style client-side
   `/memories` tool (`view`, `create`, `str_replace`, `insert`, `delete`) over
   our storage, path-validated.
9. **Code execution / browser.** Dynamic Worker or Container sandbox tool for
   JS first (Workers Paid), Browser Run for pages; journal the whole tool call
   so the effect stays fenced.
10. **Email.** `send_email` binding tool + inbound routing rule into the signed
    wake ingress (Free plan limited to verified destinations).

### 7.3 Lainnya

11. **Tracing.** Add an `otlp` binding / OTLP/HTTP exporter emitting spans with
    the (development) GenAI attribute names, behind an env flag; start with
    model + tool spans, and emit `gen_ai.evaluation.result` events when an eval
    runner exists.
12. **Strategic spike (do not assume):** evaluate Cloudflare Agents SDK
    `PiHarness` + `Lifecycle` job queue against our turn runner / steer inbox /
    journal / parity suite. It is experimental (0.35 ↔ Pi 1.8, one-way storage
    format) and would replace core code; take only the additive pieces
    (`otlp`, `web_search`, browser/sandbox tools) without it if the spike fails.

---

## 8. What this research did not verify

- **Multimodal / attachments**: not researched online; the code is text-only
  (`ChatMessage.content: string`, `claim.history[].content: string`) and chat
  files are stored as R2 objects. Whether any provider-side vision path is
  needed is unverified.
- **D1 full-text search**: no positive evidence found in the D1 docs index.
- **Cloudflare Containers / Dynamic Worker limits and pricing**, **Queues** detail,
  **AI Gateway** feature list: index/partial only.
- **Workflows `waitForEvent` API details** (event send endpoint, idempotency,
  timeouts) — only the overview quote was read.
- **Anthropic Managed Agents limits**, **Gemini managed-agent budgets/pricing**,
  **OpenAI Agents SDK external-model support** — overview/index only.
- **Vertex AI Agent Engine** — docs returned unusable pages.
- **Letta / MemGPT, Daytona, browser-use, Arize Phoenix, Braintrust, LangSmith
  tracing docs** — not fetched.
- **Independent benchmarks or postmortems** — none consulted; all vendor-authored.
- **OpenRouter provider-hosted-tool/bypass compatibility matrix** — only the
  web-search server-tool page was fetched.
