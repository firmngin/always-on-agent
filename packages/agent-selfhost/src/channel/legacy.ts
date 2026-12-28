import { createHash } from 'node:crypto'
import type { ObjectNamespace } from '../namespace.ts'
import type { D1DatabaseLike } from '../sqlite.ts'
import type { Endpoint } from './business.ts'
import type { ApprovalCheckpoint } from '../../../worker-cf/src/runtime/approval.ts'
import { appendMessage } from './store.ts'

// Match encoding/json's UTF-8 map ordering and HTML-safe string encoding.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([,v]) => v !== undefined)
      .sort(([a],[b]) => Buffer.compare(Buffer.from(a),Buffer.from(b)))
    return '{' + entries.map(([k,v]) => canonical(k) + ':' + canonical(v)).join(',') + '}'
  }
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,c => '\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))
}

const monitorTool = 'manage_agent_monitors'
const planTool = 'manage_agent_followups'
export function legacyActions(db:D1DatabaseLike, workspace:string, agent:string, namespace:ObjectNamespace,
  endpoints:Map<string,Endpoint>) {
  const scope = JSON.stringify([workspace,agent])
  async function pending(id:string) {
    const exists = await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='local_workflow_imports'").first()
    if (!exists) return null
    const row = await db.prepare(`SELECT a.payload AS approval,r.payload AS run FROM local_workflow_imports a
      JOIN local_workflow_imports r ON a.scope=r.scope AND r.source='runs' AND r.source_id=json_extract(a.payload,'$.run_id')
      WHERE a.scope=? AND a.source='agent_run_approvals' AND a.source_id=? AND a.state='review' AND r.state='review'`)
      .bind(scope,id).first<{approval:string;run:string}>()
    if (!row) return null
    const a = JSON.parse(row.approval), run = JSON.parse(row.run)
    if (a.status !== 'pending' || run.status !== 'waiting_approval' || run.source !== 'interactive' ||
        !a.conversation_id || a.conversation_id !== run.conversation_id || !(Date.parse(a.expires_at)>Date.now())) return null
    const { durableObjectName } = await import('../../../worker-cf/src/durable/object-core.ts')
    const object = namespace.getByName(durableObjectName(workspace,agent))
    const ids = {run_id:run.id,conversation_id:run.conversation_id}
    const cp: ApprovalCheckpoint | null = await object.getApprovalCheckpoint(ids)
    if (!cp || !cp.call_id || cp.tool !== a.tool_name || cp.checkpoint_id !== a.checkpoint_id ||
        !cp.args || Array.isArray(cp.args) || typeof cp.args !== 'object') return null
    const { approvalCheckpointId } = await import('../../../worker-cf/src/runtime/approval.ts')
    if (await approvalCheckpointId(cp.tool,cp.args) !== cp.checkpoint_id ||
        createHash('sha256').update(canonical(cp.args)).digest('hex') !== a.tool_args_sha256) return null
    const args = cp.args as Record<string,unknown>
    const local = cp.tool === monitorTool || cp.tool === planTool
    const endpoint = endpoints.get(cp.tool)
    if (local) {
      const key = cp.tool === monitorTool ? 'monitor_id' : 'followup_id'
      if (args.action !== 'delete' || typeof args[key] !== 'string' || !/^[a-f0-9-]{36}$/.test(String(args[key])) ||
          Object.keys(args).some(k => !['action',key].includes(k))) return null
    } else if (!endpoint || ['clairic_extract','jev_decide','data_reader','decision_assistant'].includes(cp.tool)) return null
    return {cp,args,object,ids,endpoint,local,expires:Date.parse(a.expires_at)}
  }

  async function remove(tool:string,args:Record<string,unknown>) {
    const plan = tool === planTool
    const id = String(plan ? args.followup_id : args.monitor_id)
    const selected = await db.prepare(`SELECT id,command FROM local_monitors WHERE scope=? AND
      (id=? OR json_extract(command,'$.source')=? OR json_extract(command,'$.plan_id')=? OR EXISTS
        (SELECT 1 FROM json_each(command,'$.plans') WHERE json_extract(value,'$.plan_id')=?))`)
      .bind(scope,plan ? '' : id,plan ? '' : id,plan ? id : '',plan ? id : '').all<{id:string;command:string}>()
    const statements = []
    if (!plan) {
      statements.push(db.prepare(`UPDATE local_workflow_imports SET state='deleted' WHERE scope=? AND source='agent_monitors'
        AND source_id=? AND EXISTS(SELECT 1 FROM local_sources WHERE scope=? AND monitor=?)`).bind(scope,id,scope,id))
      statements.push(db.prepare('DELETE FROM local_sources WHERE scope=? AND monitor=?').bind(scope,id))
      statements.push(db.prepare('DELETE FROM local_source_poll WHERE scope=? AND monitor=?').bind(scope,id))
    }
    for (const item of selected.results) {
      const rule = JSON.parse(item.command)
      if (plan) {
        const remaining = (rule.plans ?? [rule]).filter((p:{plan_id:string}) => p.plan_id !== id)
        const next = remaining.length ? {...remaining[0],plans:remaining} :
          {conditions:rule.conditions,logic:rule.logic,duration:rule.duration,since:rule.since,operator:rule.operator,notify:true}
        statements.push(db.prepare('UPDATE local_monitors SET command=? WHERE scope=? AND id=?')
          .bind(JSON.stringify(next),scope,item.id))
      } else statements.push(db.prepare('DELETE FROM local_monitors WHERE scope=? AND id=?').bind(scope,item.id))
      statements.push(db.prepare(`UPDATE local_followups SET status='closed' WHERE scope=? AND monitor_id=?
        AND status IN ('waiting','awaiting_approval') AND (?=0 OR json_extract(command,'$.plan_id')=?)`)
        .bind(scope,item.id,Number(plan),id))
    }
    if (!statements.length || !(await db.batch(statements)).some(r => r.meta.changes)) throw new Error('Target not found')
    return 'Deleted ' + id
  }

  return {
    async inspect(id:string) {
      const data = await pending(id)
      if (!data) return null
      return {checkpoint:data.cp.checkpoint_id,tool:data.cp.tool,args:data.args,
        destination:data.local ? 'Local SQLite' : new URL(data.endpoint!.url).origin}
    },
    async approve(id:string,checkpoint:string) {
      const data = await pending(id)
      if (!data || data.cp.checkpoint_id !== checkpoint) return null
      const {cp,args,object,ids,endpoint,local,expires} = data
      const {ToolJournal,journalToolCall} = await import('../../../worker-cf/src/runtime/tool-journal.ts')
      const journal = await ToolJournal.open(ids.run_id,{
        read:()=>object.readRunJournal(ids),
        claim:call=>object.claimToolEffect({...ids,...call}),
        pinRequestId:call=>object.pinToolRequestId({...ids,...call}),
        outcome:call=>object.recordToolOutcome({...ids,...call}),
        progress:turns=>object.recordRunProgress({...ids,turns}),
        cancel:()=>object.markRunCancelled(ids),
      })
      if (journal.cancelled || Date.now()>=expires) return null
      const claimed = await db.prepare(`UPDATE local_workflow_imports SET state='dispatching'
        WHERE scope=? AND source='agent_run_approvals' AND source_id=? AND state='review'
        AND julianday(json_extract(payload,'$.expires_at'))>julianday('now')`).bind(scope,id).run()
      if (!claimed.meta.changes) return null
      let status = 'unknown'
      let text = ''
      try {
        const outcome = await journalToolCall(journal,{call_id:cp.call_id,tool:cp.tool,args,effect:'write',replay_safe:false},async()=>{
          if (Date.now()>=expires) throw new Error('Expired')
          if (local) return {text:await remove(cp.tool,args)}
          const {McpClient} = await import('../../../worker-cf/src/index.ts')
          const {createSubrequestBudget} = await import('../../../worker-cf/src/runtime/subrequest-budget.ts')
          const client = await McpClient.connect(createSubrequestBudget(),endpoint!.url,endpoint!.token,AbortSignal.timeout(20000),true)
          if (!client?.tools.some(t=>t.name===cp.tool) || Date.now()>=expires) throw new Error('Tool unavailable')
          return {text:await client.call(cp.tool,args)}
        })
        if (outcome.kind !== 'blocked' && !outcome.is_error) {
          text = outcome.text || 'Approved action completed.'
          await appendMessage(db,{workspaceId:workspace,agentId:agent,conversationId:ids.conversation_id},
            {role:'assistant',content:text,run_id:ids.run_id})
          status = 'succeeded'
        }
      } catch { /* An ambiguous dispatch is never sent twice. */ }
      await db.batch([
        db.prepare("UPDATE local_workflow_imports SET state=? WHERE scope=? AND source='agent_run_approvals' AND source_id=?")
          .bind(status==='succeeded'?'approved':'unknown',scope,id),
        db.prepare("UPDATE local_workflow_imports SET state=? WHERE scope=? AND source='runs' AND source_id=?")
          .bind(status,scope,ids.run_id),
        db.prepare("INSERT INTO local_chat_jobs(scope,id,input,status,content,created_at) VALUES(?,?,?,?,?,?)")
          .bind(scope,ids.run_id,JSON.stringify({app:'legacy-approval'}),status,text,Date.now()),
      ])
      if (status==='succeeded') await object.clearApprovalCheckpoint(ids).catch(()=>{})
      return {status}
    },
  }
}
export type LegacyActions = ReturnType<typeof legacyActions>
