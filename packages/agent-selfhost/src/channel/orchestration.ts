import { createHash, randomUUID } from 'node:crypto'
import type { ChannelTurnInput, ChannelTurnResult } from '../../../worker-cf/src/index.ts'
import type { ToolResponse } from '../../../worker-cf/src/pi/agent-tools.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import type { LocalAgent, LocalRegistry } from './registry.ts'
import { turnConfigFor, type ChannelTurnEnv } from './intake.ts'
import { createLocalFileTools } from './files-tools.ts'
import { appendMessage, ensureChannelSchema } from './store.ts'

type Task = {
  run_id: string, parent_run_id: string, agent_id: string, agent_name: string, revision: string,
  thread: string, task: string, status: string, output: string, deadline: number,
  approval: string | null, expires: number | null,
}

const fingerprint = (agent: LocalAgent) => createHash('sha256').update(JSON.stringify(agent)).digest('hex')

/** The deterministic id a create_bot call gets from its run and journal-pinned request id. */
export function botIdFor(runId: string, requestId: string): string {
  return 'bot_' + createHash('sha256').update(`${runId}:${requestId}`).digest('hex').slice(0, 24)
}

const policy = [
  'Coordinate the local workspace. Answer directly unless the request needs specialist knowledge, local data or actions.',
  'Use only listed specialists. Never assume network access. Prefer local evidence and report missing access explicitly.',
  'Delegate only the necessary context. Never transmit credentials. Respect owner approvals. Never retry a pending action.',
  'Limit each request to four concurrent tasks and eight total including retries. Give one final answer based on the evidence.',
].join('\n')

export function createLocalOrchestration(db: D1DatabaseLike, env: ChannelTurnEnv, registry: LocalRegistry,
  workspace: string, filesDir?: string) {
  const shutdown = new AbortController()
  const outstanding = new Set<Promise<void>>()
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
  const response = (status: number, data: unknown) => ({ status, body: JSON.stringify({ data }) })
  const find = (id: string) => db.prepare('SELECT * FROM local_delegations WHERE workspace=? AND run_id=?')
    .bind(workspace, id).first<Task>()
  const expire = () => db.prepare("UPDATE local_delegations SET status='failed',approval=NULL WHERE workspace=? AND status='waiting_approval' AND expires<=?")
    .bind(workspace, Date.now()).run()

  async function start() {
    await db.prepare(`CREATE TABLE IF NOT EXISTS local_delegations (
      workspace TEXT NOT NULL, run_id TEXT PRIMARY KEY, parent_run_id TEXT NOT NULL,
      request_id TEXT NOT NULL, thread TEXT NOT NULL, agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL, revision TEXT NOT NULL, task TEXT NOT NULL,
      status TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL,
      deadline INTEGER NOT NULL, approval TEXT, expires INTEGER,
      UNIQUE(workspace,parent_run_id,request_id))`).run()
    await db.prepare('CREATE INDEX IF NOT EXISTS local_delegation_threads ON local_delegations(workspace,thread,created)').run()
    await db.prepare('CREATE INDEX IF NOT EXISTS local_delegation_quota ON local_delegations(workspace,created)').run()
    // Never guess whether an interrupted action already happened. Only a
    // queued job, or a user-approved checkpoint, may begin execution.
    await db.prepare("UPDATE local_delegations SET status='failed' WHERE workspace=? AND status='running'").bind(workspace).run()
    await expire()
    const { results } = await db.prepare("SELECT run_id FROM local_delegations WHERE workspace=? AND status='queued'")
      .bind(workspace).all<{run_id: string}>()
    for (const row of results) launch(row.run_id)
  }

  async function execute(id: string) {
    const task = await db.prepare(`UPDATE local_delegations SET status='running'
      WHERE workspace=? AND run_id=? AND status='queued' RETURNING *`).bind(workspace,id).first<Task>()
    if (!task) return
    if (task.approval && (!task.expires || task.expires <= Date.now())) throw new Error('Approval expired')
    const agent = await registry.get(task.agent_id)
    if (!agent?.enabled || agent.is_orchestrator || agent.workspace_id !== workspace || fingerprint(agent) !== task.revision) throw new Error('Specialist changed')
    const approved = task.approval ? JSON.parse(task.approval) as NonNullable<ChannelTurnResult['approval']> : null
    const scope = { workspaceId: workspace, agentId: agent.id, conversationId: id }
    await ensureChannelSchema(db)
    if (!approved) await appendMessage(db, scope, { role: 'user', content: task.task, run_id: id })
    const { runChannelTurn } = await import('../../../worker-cf/src/index.ts')
    const result = await runChannelTurn({
      runId: id, conversationId: id, config: turnConfigFor(agent), orchestrated: true,
      history: [], message: { content: task.task }, approvedCheckpoint: approved?.checkpoint_id,
      ...(filesDir && agent.files_enabled !== false ? { localFiles: true, extraTools: createLocalFileTools(filesDir) } : {}),
    }, env, undefined, AbortSignal.any([shutdown.signal, AbortSignal.timeout(240_000)]))
    if (result.status === 'succeeded') await appendMessage(db, scope, { role: 'assistant', content: result.content, run_id: id })
    await db.prepare(`UPDATE local_delegations SET status=?,output=?,approval=?,expires=?
      WHERE workspace=? AND run_id=? AND status='running'`)
      .bind(result.status, result.content, result.approval ? JSON.stringify(result.approval) : null,
        result.approval ? Date.now() + 1800000 : null, workspace, id).run()
  }

  function launch(id: string) {
    const job = execute(id).catch(async () => {
      await db.prepare("UPDATE local_delegations SET status='failed', approval=NULL WHERE workspace=? AND run_id=? AND status='running'")
        .bind(workspace, id).run()
    }).catch(() => {}).finally(() => outstanding.delete(job))
    outstanding.add(job)
  }

  const descriptionOf = (a: LocalAgent) => ({ id: a.id, name: a.name, description: a.goal.slice(0, 350), capabilities: registry.capabilities(a) })
  async function liveAgents() {
    return (await registry.list()).filter(a => a.enabled && !a.is_orchestrator && a.workspace_id === workspace)
  }
  async function specialists() {
    return (await liveAgents()).map(descriptionOf)
  }
  async function manage(run: string, tool: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResponse> {
    const requestId = typeof body.request_id === 'string' ? body.request_id : ''
    if (!requestId) return response(400, {})
    let reply
    if (tool === 'create_bot') {
      // Deterministic from the run id plus the journal-pinned request id: a repeat
      // of the same request returns the same bot and never creates a second one.
      reply = await registry.createBot(body, { id: botIdFor(run, requestId) })
    } else if (tool === 'update_bot') {
      reply = await registry.updateBot(String(body.bot_id || ''), body)
    } else if (tool === 'delete_bot') {
      reply = await registry.deleteBot(String(body.bot_id || ''), String(body.name || ''))
    } else return response(400, {})
    if (reply.status >= 200 && reply.status < 300 && (reply.body as { agent?: LocalAgent }).agent) {
      const agent = (reply.body as { agent: LocalAgent }).agent
      const { capabilities: _drop, ...rest } = reply.body
      return response(reply.status, { ...rest, agent, capabilities: registry.capabilities(agent) })
    }
    signal?.throwIfAborted()
    return response(reply.status, reply.body)
  }

  async function manager(parent: string, thread: string): Promise<NonNullable<ChannelTurnInput['manager']>> {
    const deadline = Date.now() + 120_000
    return {
      specialists: await specialists(),
      agents: async () => ({ specialists: await specialists(),
        manage: (tool, body, signal) => manage(parent, tool, body, signal) }),
      async delegate(body, signal) {
        // Live read so a bot created or updated in this turn is delegatable, and a deleted one is not.
        const agent = (await liveAgents()).find(a => a.id === body.agent_id)
        const request = body.request_id
        const text = body.task
        if (!agent || typeof text !== 'string' || !text.trim() || typeof request !== 'string' || !request) return response(400, {})
        const now = Date.now()
        await expire()
        // The limits and insertion are a single SQLite statement, even when
        // multiple independent calls arrive from the same model response.
        const inserted = await db.prepare(`INSERT OR IGNORE INTO local_delegations
          (workspace,run_id,parent_run_id,request_id,thread,agent_id,agent_name,revision,task,status,created,deadline)
          SELECT ?,?,?,?,?,?,?,?,?,'queued',?,? WHERE ? < ?
          AND (SELECT count(*) FROM local_delegations WHERE workspace=? AND created>?) < 60
          AND (SELECT count(*) FROM local_delegations WHERE workspace=? AND parent_run_id=?) < 8
          AND (SELECT count(*) FROM local_delegations WHERE workspace=? AND parent_run_id=?
            AND status IN ('queued','running','waiting_approval')) < 4 RETURNING run_id`)
          .bind(workspace,randomUUID(),parent,request,thread,agent.id,agent.name,fingerprint(agent),text,now,deadline,
            now,deadline,workspace,now-3600000,workspace,parent,workspace,parent).first<{run_id:string}>()
        if (inserted) launch(inserted.run_id)
        const row = await db.prepare('SELECT * FROM local_delegations WHERE workspace=? AND parent_run_id=? AND request_id=?')
          .bind(workspace,parent,request).first<Task>()
        if (!row) return response(429, {})
        if (row.agent_id !== agent.id || row.task !== text || row.thread !== thread) return response(409, {})
        let current = row
        while (['queued','running'].includes(current.status) && Date.now() < row.deadline) {
          signal?.throwIfAborted()
          shutdown.signal.throwIfAborted()
          await new Promise(resolve => setTimeout(resolve, 200))
          current = await find(row.run_id) ?? current
        }
        return response(200, { run_id: row.run_id, agent_name: row.agent_name,
          status: ['running','queued'].includes(current.status) ? 'timeout' : current.status,
          output: current.output.slice(0, 8000), deadline: new Date(row.deadline).toISOString() })
      },
    }
  }

  async function list(thread: string) {
    await expire()
    const {results} = await db.prepare(`SELECT run_id,parent_run_id,agent_name,task,status,output,deadline,approval
      FROM local_delegations WHERE workspace=? AND thread=?
      ORDER BY (status='waiting_approval') DESC,created DESC LIMIT 64`).bind(workspace, thread).all<Task>()
    return json({ items: results.map(t => ({ ...t, approval: t.status === 'waiting_approval' && t.approval ? JSON.parse(t.approval) : undefined })) })
  }

  async function decide(id: string, decision: unknown, checkpoint: unknown) {
    if ((decision !== 'approve' && decision !== 'reject') || typeof checkpoint !== 'string' || !checkpoint) return json({error:'INVALID_DECISION'},400)
    const pending = await find(id)
    const current = pending && await registry.get(pending.agent_id)
    if (decision === 'approve' && (!current?.enabled || fingerprint(current) !== pending?.revision)) {
      return json({ error: 'SPECIALIST_CHANGED' }, 409)
    }
    const resume = decision === 'approve'
    const updated = await db.prepare(`UPDATE local_delegations SET status=?,approval=CASE WHEN ? THEN approval ELSE NULL END
      WHERE workspace=? AND run_id=? AND status='waiting_approval' AND expires>?
      AND json_extract(approval,'$.checkpoint_id')=?`)
      .bind(resume ? 'queued' : 'failed',resume,workspace,id,Date.now(),checkpoint).run()
    if (!updated.meta.changes) return json({ error: 'APPROVAL_NOT_PENDING' },409)
    if (resume) launch(id)
    return json({ status: resume ? 'queued' : 'failed' })
  }

  return { start, manager, list, decide, policy, async stop() { shutdown.abort(); await Promise.allSettled(outstanding) } }
}

export type LocalOrchestration = ReturnType<typeof createLocalOrchestration>
