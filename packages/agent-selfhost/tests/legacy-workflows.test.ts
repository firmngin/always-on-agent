import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash,randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { approvalCheckpointId } from '../../worker-cf/src/runtime/approval.ts'
import { durableObjectName } from '../../worker-cf/src/durable/object-core.ts'
import { businessReader } from '../src/channel/business.ts'
import { sources } from '../src/channel/sources.ts'
import { importWorkspace } from '../src/channel/import.ts'
import { createChannelRuntime } from '../src/channel/index.ts'
import { shimWorker,tempDataDir,WORKSPACE_ID } from './support/harness.ts'

function fixture(t:import('node:test').TestContext) {
  const dataDir = tempDataDir(t)
  const { db,env,namespace } = shimWorker(dataDir)
  t.after(async()=>{ await namespace.shutdown(); db.close() })
  const agent = { id:randomUUID(),workspace_id:WORKSPACE_ID,user_id:randomUUID(),model:'openai/gpt-4o-mini',
    task_prompt:'Read local measurements.',enabled:true }
  const owner = {workspace_id:WORKSPACE_ID,agent_id:agent.id}
  writeFileSync(join(dataDir,'channel-agents.json'),JSON.stringify({agent}))
  async function load(rows:Record<string,unknown>) {
    writeFileSync(join(dataDir,'workspace-export.json'),JSON.stringify({
      format:'firmngin-selfhost-1',agent,threads:null,messages:null,runs:null,agent_schedules:null,
      agent_monitors:null,agent_device_commands:null,agent_monitor_followups:null,agent_monitor_followup_runs:null,
      agent_run_approvals:null,always_on_tool_calls:null,always_on_tool_deferrals:null,...rows,
    }))
    await importWorkspace(db,dataDir,true)
  }
  return {agent,owner,namespace,db,dataDir,env,load,scope:JSON.stringify([WORKSPACE_ID,agent.id])}
}

test('all six business readers consume measurements and repeated pages emit no duplicate events',async t=>{
  const {owner,scope,db,load} = fixture(t)
  const merchant = randomUUID()
  const kinds = ['merchant_transaction','revenue','report','ai_credit','automation_failure','external_tool']
  const monitors = kinds.map(kind=>({...owner,id:randomUUID(),kind,status:'active',enabled:true,version:1,
    source_config:{merchant_ids:[merchant],tool:'read_flow'},updated_at:'2025-01-01T00:00:00Z',
    operator:'gt',value:'1',count_threshold:1,window_seconds:0}))
  await load({agent_monitors:monitors})
  const calls:string[] = []
  t.mock.method(globalThis,'fetch',async (url:string,init:RequestInit)=>{
    const query = init.body ? JSON.parse(String(init.body)) : {kind:'external_tool'}
    calls.push(query.kind)
    assert.equal(query.operator,undefined)
    assert.equal(query.monitor,undefined)
    if (query.kind==='external_tool') assert.equal(url,'https://sensor.invalid/flow')
    const periodic = ['revenue','report'].includes(query.kind)
    return Response.json({items:[{id:randomUUID(),at:'2025-01-02T00:00:00.000123Z',value:4,
      ...(periodic ? {period:'2025-01-01',report:'Daily summary'} : {})}]})
  })
  const reader = businessReader(db,scope,new Map([[monitors[5].id,{url:'https://sensor.invalid/flow',token:'sensor'}]]),
    {origin:'https://workspace.invalid',token:'workspace'})
  await reader.poll()
  await reader.poll()
  assert.deepEqual(calls.sort(),kinds.sort())
  assert.equal((await sources(db,scope)).events.length,6)
})

test('restored approval needs both owner credentials and the exact checkpoint, and executes once',async t=>{
  const {owner,agent,dataDir,env,namespace,load} = fixture(t)
  const id=randomUUID(), run=randomUUID(), conversation=randomUUID(), monitor=randomUUID()
  const args={action:'delete',monitor_id:monitor}
  const tool='manage_agent_monitors'
  const checkpoint = await approvalCheckpointId(tool,args)
  assert.ok(checkpoint)
  const object=namespace.getByName(durableObjectName(WORKSPACE_ID,agent.id))
  await object.parkApprovalCheckpoint({run_id:run,checkpoint_id:checkpoint,tool,args,call_name:tool,call_id:'call-1',seq:1})
  await load({
    threads:[{...owner,id:conversation}],
    agent_monitors:[{...owner,id:monitor,kind:'threshold',strategy:'simple',enabled:true,status:'active',
      entity_id:randomUUID(),device_id:randomUUID(),operator:'gt',value:'10'}],
    runs:[{...owner,id:run,conversation_id:conversation,status:'waiting_approval',source:'interactive'}],
    agent_run_approvals:[{...owner,id,run_id:run,conversation_id:conversation,status:'pending',tool_name:tool,
      checkpoint_id:checkpoint,tool_args_sha256:createHash('sha256').update(JSON.stringify(args)).digest('hex'),
      expires_at:new Date(Date.now()+60000).toISOString()}],
  })
  const token='x'.repeat(40),approval='y'.repeat(40)
  const runtime=createChannelRuntime({dataDir,env,localApiToken:token,localApprovalToken:approval})!
  const call=async (action:string,key:string,credential=approval)=>(await runtime.fetch!(new Request(
    'https://localhost/local/v1/migration/approvals/'+id+'/'+action,{method:'POST',headers:{
      authorization:'Bearer '+token,'x-local-approval-token':credential,'x-approval-checkpoint':key}})))!
  assert.equal((await call('inspect',checkpoint,'wrong')).status,403)
  assert.equal((await call('approve','other')).status,409)
  assert.equal((await call('inspect',checkpoint)).status,200)
  const replies=await Promise.all([call('approve',checkpoint),call('approve',checkpoint)])
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409])
  assert.deepEqual(await replies.find(r=>r.ok)!.json(),{status:'succeeded'})
  assert.equal(await object.getApprovalCheckpoint({run_id:run}),null)
})

test('failed business measurement poll marks target unhealthy and keeps monitor in review',async t=>{
  const {owner,agent,dataDir,env,scope,db,load} = fixture(t)
  const monitor = {...owner,id:randomUUID(),kind:'ai_credit',status:'active',enabled:true,version:1,
    source_config:{},updated_at:'2025-01-01T00:00:00Z',operator:'lt',value:'10',count_threshold:0,window_seconds:0}
  await load({agent_monitors:[monitor]})
  t.mock.method(globalThis,'fetch',async ()=>new Response('upstream error',{status:503}))
  const reader = businessReader(db,scope,new Map(),{origin:'https://workspace.invalid',token:'workspace'})
  await reader.poll()
  const state = await sources(db,scope)
  assert.equal(state.events.length,0)
  assert.equal(state.items[0].healthy,0)
  const runtime = createChannelRuntime({dataDir,env,localApiToken:'x'.repeat(40),localApprovalToken:'y'.repeat(40)})!
  const migration = await (await runtime.fetch!(new Request('https://localhost/local/v1/migration',{
    headers:{authorization:'Bearer '+'x'.repeat(40)}})))!.json() as {items:Array<{source_id:string;state:string}>}
  assert.deepEqual(migration.items.map(item=>({id:item.source_id,state:item.state})),[{id:monitor.id,state:'review'}])
})

test('external tool GET omits content-type header and deleting a source monitor removes its poll state',async t=>{
  const {owner,agent,dataDir,env,namespace,scope,db,load} = fixture(t)
  const monitor = randomUUID(), id = randomUUID(), run = randomUUID(), conversation = randomUUID()
  const args = {action:'delete',monitor_id:monitor}
  const tool = 'manage_agent_monitors'
  const checkpoint = await approvalCheckpointId(tool,args)
  assert.ok(checkpoint)
  const object = namespace.getByName(durableObjectName(WORKSPACE_ID,agent.id))
  await object.parkApprovalCheckpoint({run_id:run,checkpoint_id:checkpoint,tool,args,call_name:tool,call_id:'call-del',seq:1})
  await load({
    threads:[{...owner,id:conversation}],
    agent_monitors:[{...owner,id:monitor,kind:'external_tool',status:'active',enabled:true,version:1,
      source_config:{tool:'read_flow'},updated_at:'2025-01-01T00:00:00Z',operator:'gt',value:'1',count_threshold:0,window_seconds:0}],
    runs:[{...owner,id:run,conversation_id:conversation,status:'waiting_approval',source:'interactive'}],
    agent_run_approvals:[{...owner,id,run_id:run,conversation_id:conversation,status:'pending',tool_name:tool,
      checkpoint_id:checkpoint,tool_args_sha256:createHash('sha256').update(JSON.stringify(args)).digest('hex'),
      expires_at:new Date(Date.now()+60000).toISOString()}],
  })
  let getContentType: string | null = 'unset'
  t.mock.method(globalThis,'fetch',async (_url:string,init:RequestInit)=>{
    getContentType = new Headers(init.headers).get('content-type')
    return Response.json({items:[{id:'evt-1',at:'2025-01-02T00:00:00Z',value:4}]})
  })
  const reader = businessReader(db,scope,new Map([[monitor,{url:'https://sensor.invalid/flow',token:'sensor'}]]))
  await reader.poll()
  assert.equal(getContentType,null)
  assert.ok(await db.prepare('SELECT 1 FROM local_source_poll WHERE scope=? AND monitor=?').bind(scope,monitor).first())
  const token='x'.repeat(40),approval='y'.repeat(40)
  const runtime=createChannelRuntime({dataDir,env,localApiToken:token,localApprovalToken:approval})!
  const res = await runtime.fetch!(new Request('https://localhost/local/v1/migration/approvals/'+id+'/approve',{
    method:'POST',headers:{authorization:'Bearer '+token,'x-local-approval-token':approval,'x-approval-checkpoint':checkpoint}}))
  assert.equal(res?.status,200)
  assert.equal(await db.prepare('SELECT 1 FROM local_source_poll WHERE scope=? AND monitor=?').bind(scope,monitor).first(),null)
})

test('restored approval rejects a mismatched tool_args_sha256',async t=>{
  const {owner,agent,dataDir,env,namespace,load} = fixture(t)
  const id=randomUUID(), run=randomUUID(), conversation=randomUUID(), monitor=randomUUID()
  const args={action:'delete',monitor_id:monitor}
  const tool='manage_agent_monitors'
  const checkpoint = await approvalCheckpointId(tool,args)
  assert.ok(checkpoint)
  const object=namespace.getByName(durableObjectName(WORKSPACE_ID,agent.id))
  await object.parkApprovalCheckpoint({run_id:run,checkpoint_id:checkpoint,tool,args,call_name:tool,call_id:'call-bad',seq:1})
  await load({
    threads:[{...owner,id:conversation}],
    agent_monitors:[{...owner,id:monitor,kind:'threshold',strategy:'simple',enabled:true,status:'active',
      entity_id:randomUUID(),device_id:randomUUID(),operator:'gt',value:'10'}],
    runs:[{...owner,id:run,conversation_id:conversation,status:'waiting_approval',source:'interactive'}],
    agent_run_approvals:[{...owner,id,run_id:run,conversation_id:conversation,status:'pending',tool_name:tool,
      checkpoint_id:checkpoint,tool_args_sha256:'0'.repeat(64),
      expires_at:new Date(Date.now()+60000).toISOString()}],
  })
  const token='x'.repeat(40),approval='y'.repeat(40)
  const runtime=createChannelRuntime({dataDir,env,localApiToken:token,localApprovalToken:approval})!
  const res = await runtime.fetch!(new Request('https://localhost/local/v1/migration/approvals/'+id+'/inspect',{
    method:'POST',headers:{authorization:'Bearer '+token,'x-local-approval-token':approval}}))
  assert.equal(res?.status,409)
})
