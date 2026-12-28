import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { platform } from 'node:os'
import { join, dirname } from 'node:path'

const [envFile, wizardOrigin] = process.argv.slice(2)
if (!envFile || !wizardOrigin) throw new Error('Missing login configuration')
const nonce = randomBytes(32).toString('base64url')
const allowedProviders = new Set(['openrouter', 'netra', 'sumopod', 'commandcode', 'opencode', 'openai-compatible', 'claude-compatible'])
let terminalEchoDisabled = false

function restoreTerminalEcho() {
  if (!terminalEchoDisabled) return
  spawnSync('stty', ['echo'], { stdio: 'inherit' })
  terminalEchoDisabled = false
  process.stderr.write('\n')
}

function promptForProviderKey() {
  process.stderr.write('Provider API key (hidden): ')
  if (process.stdin.isTTY) {
    spawnSync('stty', ['-echo'], { stdio: 'inherit' })
    terminalEchoDisabled = true
  }
  return new Promise(resolve => {
    const input = createInterface({ input: process.stdin, terminal: false })
    let settled = false
    input.once('line', value => {
      settled = true
      restoreTerminalEcho()
      input.close()
      resolve(value)
    })
    input.once('close', () => {
      if (settled) return
      restoreTerminalEcho()
      resolve('')
    })
  })
}

function saveEnv(body, key) {
  const lines=readFileSync(envFile,'utf8').split(/\r?\n/)
  const quote=value=>"'"+value.replaceAll("'", "'\\''")+"'"
  const values={SELFHOST_MODE:'workspace',WORKER_TOKEN:body.token,MODEL_PROVIDER:body.provider,MODEL_BASE_URL:body.model_base_url||'',PROVIDER_MODEL_API_KEY:key,URL_SERVICES:new URL(body.services_url).origin}
  const present=new Set()
  const output=lines.map(line=>{
    const match=/^([A-Z_]+)=/.exec(line)
    if(!match||!Object.hasOwn(values,match[1]))return line
    present.add(match[1])
    return match[1]+'='+quote(values[match[1]])
  })
  output.push(...Object.entries(values).filter(([name])=>!present.has(name)).map(([name,value])=>name+'='+quote(value)))
  const temp=join(dirname(envFile),'.env.fngin.tmp')
  writeFileSync(temp,output.join('\n')+'\n',{mode:0o600})
  chmodSync(temp,0o600);renameSync(temp,envFile)
}

async function finishSetup(body, res) {
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({ok:true}))
  server.close()
  console.log(`Firmngin OAuth setup complete for ${body.provider}.`)
  try {
    const key=await promptForProviderKey()
    if(!key.trim()) throw new Error('Provider API key is required')
    saveEnv(body,key)
    console.log('Credentials saved locally. Start the self-hosted agent with: fngin trigger')
  } catch (error) {
    restoreTerminalEcho()
    console.error(error instanceof Error ? error.message : 'Could not save provider credentials')
    process.exitCode=1
  }
}

const server = createServer((req,res)=>{
  const origin = req.headers.origin
  if (origin !== wizardOrigin) { res.writeHead(403).end(); return }
  res.setHeader('Access-Control-Allow-Origin', wizardOrigin)
  res.setHeader('Vary','Origin')
  if (req.method === 'OPTIONS' && req.url === '/fngin/setup' && req.headers['access-control-request-method'] === 'POST') {
    res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers','Content-Type')
    res.writeHead(204).end(); return
  }
  if (req.method !== 'POST' || req.url !== '/fngin/setup' || req.headers['content-type'] !== 'application/json') { res.writeHead(404).end(); return }
  let raw=''
  req.on('data',chunk=>{ raw+=chunk; if(raw.length>16384) req.destroy() })
  req.on('end',()=>{
    try {
      const body=JSON.parse(raw)
      if(body.nonce!==nonce || typeof body.token!=='string' || !body.token.startsWith('fng_aow_') ||
          typeof body.workspace_id!=='string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.workspace_id) ||
          !allowedProviders.has(body.provider) || typeof body.services_url!=='string') throw new Error('Invalid setup response')
      const servicesUrl=new URL(body.services_url)
      if(servicesUrl.protocol!=='https:' || servicesUrl.pathname!=='/' || servicesUrl.search || servicesUrl.hash || servicesUrl.username || servicesUrl.password) throw new Error('Invalid services URL')
      const modelBaseUrl=typeof body.model_base_url==='string' && body.model_base_url ? new URL(body.model_base_url) : null
      if(modelBaseUrl && (modelBaseUrl.protocol!=='https:' || modelBaseUrl.username || modelBaseUrl.password || modelBaseUrl.search || modelBaseUrl.hash || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(modelBaseUrl.hostname) || modelBaseUrl.hostname.endsWith('.local'))) throw new Error('Invalid model base URL')
      body.services_url=servicesUrl.origin
      body.model_base_url=modelBaseUrl?.href.replace(/\/+$/,'')||''
      void finishSetup(body,res)
    } catch { res.writeHead(400,{'content-type':'application/json'}).end('{"error":"invalid setup"}') }
  })
})
server.listen(0,'127.0.0.1',()=>{
  const {port}=server.address()
  const target=new URL('/dashboard/always-on/self-host',wizardOrigin)
  target.searchParams.set('fngin_cli','1')
  target.searchParams.set('fngin_callback',`http://127.0.0.1:${port}/fngin/setup`)
  target.searchParams.set('fngin_nonce',nonce)
  const opener=platform()==='darwin'?'open':platform()==='win32'?'cmd':'xdg-open'
  const args=platform()==='win32'?['/c','start','',target.toString()]:[target.toString()]
  const child=spawn(opener,args,{stdio:'ignore',detached:true})
  child.on('error',()=>console.log('Could not open the browser automatically; use the link above.'))
  child.unref()
  console.log(`Open Firmngin setup: ${target}`)
  console.log('Finish setup in your browser. Keep this terminal open.')
})
server.on('error',err=>{console.error(err.message);process.exitCode=1})
process.on('SIGINT',()=>{restoreTerminalEcho();server.close(()=>process.exit(130))})
