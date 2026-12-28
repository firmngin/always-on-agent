# T3 Code activity UI research

Checked 2026-12-28 against the official T3 Code repository/docs and Vercel AI SDK protocol documentation.

## Findings

- T3 Code describes its activity log as expandable summaries embedded in the conversation. Users expand a summary to inspect activity, and may expand an individual tool call. Its “Hide all” mode removes tool-call rows and shows a `Thinking` activity label while work is in progress; approvals, questions, and errors remain visible. This separates a compact timeline from optional detail. [T3 Code activity log](https://github.com/pingdotgg/t3code/blob/main/docs/user/activity-log.md)
- T3 Code is an open-source control plane for external coding agents, not itself the agent harness. Its public docs are the reliable source for the user-visible behavior; this note does not claim access to private implementation details. [T3 Code repository](https://github.com/pingdotgg/t3code)
- Vercel AI SDK's UI stream models tool progress as distinct events: input-start, input-delta, input-available, approval request/response, output-available/denied, and step start/finish. This supports updating one tool row from “starting/running” to a terminal state without treating reasoning text as progress data. [AI SDK stream protocol](https://github.com/vercel/ai/blob/main/content/docs/04-ai-sdk-ui/50-stream-protocol.mdx)
- AI SDK UI tool parts carry `toolName` and a lifecycle `state`, including `input-streaming`, `input-available`, `approval-requested`, `approval-responded`, `output-available`, `output-error`, and `output-denied`. [AI SDK UI message types](https://github.com/vercel/ai/blob/main/packages/ai/src/ui/ui-messages.ts)

## Recommendation for Always-On

Use a compact, clickable `Worked for 3m 37s` disclosure at the end of each completed assistant turn. The collapsed row should show elapsed duration only. Expanding it should show an ordered list of tool names only, as requested; do not include arguments, outputs, or model reasoning in this disclosure. During a live turn, show a concise `Thinking`/working status and tool-name activity as it arrives, then settle the activity under the duration disclosure. Keep approvals and failures visible and actionable regardless of collapsed mode.

This recommendation adopts T3's expandable-summary pattern and the AI SDK's explicit tool lifecycle model, while intentionally omitting the richer tool inputs/output that T3 exposes because the requested detail is names only.
