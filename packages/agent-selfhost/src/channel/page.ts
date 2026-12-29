export const LOCAL_CHAT_PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Always-On Agent · Standalone</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f7f9;
    --surface: #ffffff;
    --border: #d5dae2;
    --text: #151922;
    --muted: #5c6678;
    --accent: #2563eb;
    --accent-fg: #ffffff;
    --ok: #15803d;
    --warn: #b45309;
    --err: #b91c1c;
    font: 15px/1.45 system-ui, -apple-system, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1218;
      --surface: #171b24;
      --border: #2b3240;
      --text: #eef1f6;
      --muted: #98a2b3;
      --accent: #3b82f6;
      --accent-fg: #ffffff;
      --ok: #4ade80;
      --warn: #fbbf24;
      --err: #f87171;
    }
  }
  * { box-sizing: border-box }
  body { margin: 0; background: var(--bg); color: var(--text) }
  header {
    background: var(--surface); border-bottom: 1px solid var(--border);
    padding: .85rem 1.25rem; display: flex; flex-wrap: wrap; gap: .75rem 1.25rem;
    align-items: center; justify-content: space-between;
  }
  header h1 { margin: 0; font-size: 1.05rem; letter-spacing: -.01em }
  .auth { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center }
  .auth input { min-width: 15rem }
  .badges { display: flex; flex-wrap: wrap; gap: .4rem }
  .badge {
    font-size: .78rem; padding: .15rem .55rem; border-radius: 999px;
    border: 1px solid var(--border); color: var(--muted); background: var(--bg);
  }
  .badge.ok { color: var(--ok); border-color: var(--ok) }
  .badge.warn { color: var(--warn); border-color: var(--warn) }
  nav {
    background: var(--surface); border-bottom: 1px solid var(--border);
    padding: 0 1.25rem; display: flex; gap: .25rem; overflow-x: auto;
  }
  nav button {
    border: 0; border-bottom: 2px solid transparent; border-radius: 0;
    background: transparent; color: var(--muted); padding: .7rem .85rem; cursor: pointer;
    white-space: nowrap; font-weight: 500;
  }
  nav button[aria-selected="true"] { color: var(--accent); border-bottom-color: var(--accent) }
  main { max-width: 68rem; margin: 1.25rem auto; padding: 0 1.25rem 3rem }
  .card {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: .6rem; padding: 1rem 1.15rem; margin-bottom: 1rem;
  }
  .row { display: flex; flex-wrap: wrap; gap: .6rem; align-items: center }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: .75rem }
  .chat-layout { display: grid; grid-template-columns: minmax(12rem, 16rem) 1fr; gap: 1rem }
  @media (max-width: 720px) { .chat-layout { grid-template-columns: 1fr } }
  h2 { margin: 0 0 .75rem; font-size: 1rem }
  h3 { margin: 1rem 0 .5rem; font-size: .92rem }
  label { display: grid; gap: .25rem; margin: .55rem 0; font-size: .88rem; color: var(--muted) }
  label.check { display: flex; align-items: center; gap: .5rem; color: var(--text) }
  input, textarea, select, button {
    font: inherit; color: var(--text); background: var(--bg);
    border: 1px solid var(--border); border-radius: .4rem; padding: .42rem .6rem;
  }
  button { cursor: pointer; background: var(--surface) }
  button.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent) }
  button:disabled { opacity: .55; cursor: not-allowed }
  .muted { color: var(--muted); font-size: .85rem }
  #status { margin: 0 0 .85rem; min-height: 1.25rem; font-size: .88rem; color: var(--muted) }
  #status.err { color: var(--err) }
  #status.ok { color: var(--ok) }
  #messages { display: grid; gap: .6rem; margin: .75rem 0; max-height: 55vh; overflow-y: auto }
  article {
    padding: .65rem .8rem; border: 1px solid var(--border);
    border-radius: .5rem; background: var(--bg);
  }
  article.user { border-left: 3px solid var(--accent) }
  article.assistant { border-left: 3px solid var(--ok) }
  pre { margin: .3rem 0 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; font-size: .92rem }
  ul.list { list-style: none; padding: 0; margin: .5rem 0; display: grid; gap: .5rem }
  ul.list li {
    border: 1px solid var(--border); border-radius: .45rem;
    padding: .6rem .75rem; background: var(--bg); display: grid; gap: .4rem;
  }
  ul.threads button { width: 100%; text-align: left; display: grid; gap: .15rem }
  ul.threads button.active { border-color: var(--accent); color: var(--accent) }
  [hidden] { display: none !important }
</style>

<header>
  <div class="row">
    <h1>Always-On Agent</h1>
    <div id="badges" class="badges">
      <span class="badge">standalone</span>
    </div>
  </div>
  <form id="connect" class="auth">
    <input id="token" type="password" placeholder="Local API token" autocomplete="off" aria-label="Local API token">
    <button class="primary" type="submit">Connect</button>
  </form>
</header>

<nav role="tablist" aria-label="Standalone sections">
  <button type="button" role="tab" data-tab="chat" aria-selected="true">Chat</button>
  <button type="button" role="tab" data-tab="agent" aria-selected="false">Agent</button>
  <button type="button" role="tab" data-tab="schedules" aria-selected="false">Schedules</button>
  <button type="button" role="tab" data-tab="runs" aria-selected="false">Runs</button>
  <button type="button" role="tab" data-tab="monitors" aria-selected="false">Monitors &amp; Migration</button>
</nav>

<main>
  <p id="status" role="status">Enter your Local API token and press Connect.</p>

  <section id="tab-chat" role="tabpanel">
    <div class="chat-layout">
      <aside class="card">
        <div class="row" style="justify-content: space-between">
          <h2 style="margin:0">Threads</h2>
          <button id="refresh-threads" type="button">Refresh</button>
        </div>
        <label>Active thread <input id="thread" value="default" pattern="[a-zA-Z0-9_-]{1,80}" maxlength="80"></label>
        <ul id="threads" class="list threads"></ul>
      </aside>
      <div class="card">
        <div class="row" style="justify-content: space-between">
          <h2 id="chat-heading" style="margin:0">Thread: default</h2>
          <button id="load" type="button">Reload</button>
        </div>
        <div id="messages" aria-live="polite"></div>
        <form id="chat">
          <label>Message <textarea id="message" rows="3" required placeholder="Send a message directly to your self-hosted agent..."></textarea></label>
          <div class="row">
            <button class="primary" type="submit">Send</button>
            <span class="muted">Stored locally in SQLite.</span>
          </div>
        </form>
      </div>
    </div>
  </section>

  <section id="tab-agent" role="tabpanel" hidden>
    <div class="card">
      <div class="row" style="justify-content: space-between">
        <h2 style="margin:0">Local agent configuration</h2>
        <button id="load-agent" type="button">Reload</button>
      </div>
      <p id="agent-meta" class="muted"></p>
      <form id="agent-form">
        <div class="grid-2">
          <label>Name <input name="name" required></label>
          <label>Model <input name="model" required placeholder="openai/gpt-4o-mini"></label>
          <label>Provider <input name="provider" placeholder="openrouter"></label>
          <label>Timezone <input name="timezone" placeholder="Asia/Jakarta"></label>
          <label>Max steps (1–64) <input name="max_steps" type="number" min="1" max="64" placeholder="default"></label>
          <label>History limit (1–200) <input name="history_limit" type="number" min="1" max="200" value="20" required></label>
        </div>
        <label>Task prompt <textarea name="task_prompt" rows="5" required></textarea></label>
        <label>Platform prompt (optional) <textarea name="platform_prompt" rows="3"></textarea></label>
        <label class="check"><input name="web_tools_enabled" type="checkbox"> Enable web tools (when supported by provider)</label>
        <label class="check"><input name="files_enabled" type="checkbox"> Enable local file read/write tools (sandboxed to workspace directory)</label>
        <label class="check"><input name="code_mode_enabled" type="checkbox"> Enable code mode (the codemode script tool)</label>
        <label class="check"><input name="mcp_enabled" type="checkbox"> Connect workspace MCP tools (device logs, timeseries, alarms, firmware, location)</label>
        <div class="row" style="margin-top:.75rem">
          <button class="primary" type="submit">Save agent config</button>
          <span class="muted">Saved to DATA_DIR/channel-agents.json and applied to new turns.</span>
        </div>
      </form>
    </div>
  </section>

  <section id="tab-schedules" role="tabpanel" hidden>
    <div class="card">
      <div class="row" style="justify-content: space-between">
        <h2 style="margin:0">Schedules</h2>
        <button id="list" type="button">Refresh</button>
      </div>
      <ul id="schedules" class="list"></ul>
      <h3>Add cron schedule</h3>
      <form id="schedule">
        <label>Task <textarea id="task" rows="2" required></textarea></label>
        <div class="grid-2">
          <label>Cron expression <input id="cron" placeholder="0 9 * * *" required maxlength="128"></label>
          <label>Time zone <input id="timezone" value="UTC" required></label>
        </div>
        <button class="primary" type="submit">Add schedule</button>
      </form>
    </div>
  </section>

  <section id="tab-runs" role="tabpanel" hidden>
    <div class="card">
      <div class="row" style="justify-content: space-between">
        <h2 style="margin:0">Recent runs</h2>
        <button id="load-runs" type="button">Refresh</button>
      </div>
      <ul id="runs" class="list"></ul>
    </div>
  </section>

  <section id="tab-monitors" role="tabpanel" hidden>
    <div class="card">
      <div class="row" style="justify-content: space-between">
        <h2 style="margin:0">Device monitors &amp; follow-ups</h2>
        <button id="load-monitors" type="button">Refresh</button>
      </div>
      <p id="integration-note" class="muted">Device monitoring uses FIRMNGIN_INTEGRATION_ORIGIN and FIRMNGIN_WORKSPACE_API_TOKEN when enabled.</p>
      <ul id="monitors" class="list"></ul>
      <details>
        <summary style="cursor:pointer; margin:.5rem 0">Create threshold monitor</summary>
        <form id="monitor">
          <div class="grid-2">
            <label>Device ID <input name="device_id" required></label>
            <label>Entity ID to monitor <input name="entity_id" required></label>
            <label>Threshold at or above <input name="threshold" type="number" step="any" required></label>
            <label>Follow-up delay (s) <input name="delay_seconds" type="number" min="30" max="86400" value="60" required></label>
            <label>Entity key to control <input name="entity_key" required></label>
            <label>Command value (number or true/false) <input name="value" required></label>
          </div>
          <button class="primary" type="submit">Add monitor</button>
        </form>
      </details>
      <h3>Follow-ups and approvals</h3>
      <label>Approval token <input id="approval-token" type="password" autocomplete="off" placeholder="Separate LOCAL_APPROVAL_TOKEN"></label>
      <ul id="followups" class="list"></ul>
    </div>

    <div class="card">
      <div class="row" style="justify-content: space-between">
        <h2 style="margin:0">Business &amp; external source monitors</h2>
        <button type="button" id="load-sources">Refresh</button>
      </div>
      <ul id="sources" class="list"></ul>
    </div>

    <div class="card">
      <div class="row" style="justify-content: space-between">
        <h2 style="margin:0">Unresolved imports &amp; legacy approvals</h2>
        <button type="button" id="check-import">Refresh</button>
      </div>
      <ul id="review" class="list"></ul>
    </div>
  </section>
</main>
<script src="/local/chat.js" defer></script>
</html>`

export const LOCAL_CHAT_SCRIPT = `
const el = id => document.getElementById(id)
const status = (text, kind = '') => {
  const node = el('status')
  node.textContent = text
  node.className = kind
}
const threadPath = () => '/local/v1/threads/' + encodeURIComponent(el('thread').value.trim()) + '/messages'
let runtimeStatus = null

async function api(path, method = 'GET', body, approval = false, checkpoint) {
  const token = el('token').value.trim()
  if (!token) throw new Error('Enter your Local API token first.')
  const headers = { Authorization: 'Bearer ' + token }
  if (approval) headers['X-Local-Approval-Token'] = el('approval-token').value.trim()
  if (checkpoint) headers['X-Approval-Checkpoint'] = checkpoint
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  })
  if (response.status === 204) return null
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || 'Request failed')
  return data
}

function setBadge(parent, text, kind = '') {
  const badge = document.createElement('span')
  badge.className = 'badge' + (kind ? ' ' + kind : '')
  badge.textContent = text
  parent.append(badge)
}

function renderBadges(data) {
  runtimeStatus = data
  const root = el('badges')
  root.replaceChildren()
  setBadge(root, 'standalone', 'ok')
  setBadge(root, data.files_enabled ? 'files: on' : 'files: off', data.files_enabled ? 'ok' : '')
  setBadge(root, data.integration_enabled ? 'devices: on' : 'devices: off', data.integration_enabled ? 'ok' : '')
  setBadge(root, data.business_enabled ? 'business: on' : 'business: off', data.business_enabled ? 'ok' : '')
  setBadge(root, data.approval_enabled ? 'approval: ready' : 'approval: off', data.approval_enabled ? 'ok' : 'warn')
  el('integration-note').textContent = data.integration_enabled
    ? 'Device monitoring is connected to Firmngin workspace API.'
    : 'Device monitoring integration is disabled. Set FIRMNGIN_INTEGRATION_ORIGIN and FIRMNGIN_WORKSPACE_API_TOKEN to enable it.'
}

function selectTab(name) {
  for (const btn of document.querySelectorAll('nav button[data-tab]')) {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === name))
  }
  for (const panel of document.querySelectorAll('main > section[role="tabpanel"]')) {
    panel.hidden = panel.id !== 'tab-' + name
  }
  if (!el('token').value.trim()) return
  if (name === 'chat') void perform(() => Promise.all([loadThreads(), loadMessages()]))
  if (name === 'agent') void perform(loadAgent)
  if (name === 'schedules') void perform(loadSchedules)
  if (name === 'runs') void perform(loadRuns)
  if (name === 'monitors') void perform(() => Promise.all([
    runtimeStatus?.integration_enabled ? loadMonitoring() : Promise.resolve(),
    loadSources(),
    checkImport(),
  ]))
}

for (const btn of document.querySelectorAll('nav button[data-tab]')) {
  btn.onclick = () => selectTab(btn.dataset.tab)
}

async function perform(action) {
  try { await action() } catch (error) { status(error.message, 'err') }
}

async function loadThreads() {
  const { items } = await api('/local/v1/threads')
  const current = el('thread').value.trim()
  const list = el('threads')
  if (!items.length) {
    const empty = document.createElement('li')
    empty.className = 'muted'
    empty.textContent = 'No threads yet. Send a message to create one.'
    list.replaceChildren(empty)
    return
  }
  list.replaceChildren(...items.map(item => {
    const row = document.createElement('li')
    row.style.padding = '0'
    row.style.border = '0'
    row.style.background = 'transparent'
    const btn = document.createElement('button')
    btn.type = 'button'
    if (item.thread === current) btn.className = 'active'
    const name = document.createElement('strong')
    name.textContent = item.thread
    const meta = document.createElement('span')
    meta.className = 'muted'
    meta.textContent = item.message_count + ' messages · ' + new Date(item.updated_at).toLocaleString()
    btn.append(name, meta)
    btn.onclick = () => perform(async () => {
      el('thread').value = item.thread
      await Promise.all([loadThreads(), loadMessages()])
    })
    row.append(btn)
    return row
  }))
}

async function loadMessages(path = threadPath()) {
  const name = el('thread').value.trim()
  el('chat-heading').textContent = 'Thread: ' + (name || 'default')
  const { items } = await api(path)
  if (path !== threadPath()) return
  if (!items.length) {
    const empty = document.createElement('p')
    empty.className = 'muted'
    empty.textContent = 'No messages in this thread yet.'
    el('messages').replaceChildren(empty)
    return
  }
  el('messages').replaceChildren(...items.map(item => {
    const article = document.createElement('article')
    article.className = item.role === 'user' ? 'user' : 'assistant'
    const role = document.createElement('strong')
    role.textContent = item.role
    const text = document.createElement('pre')
    text.textContent = item.content
    article.append(role, text)
    return article
  }))
}

async function loadAgent() {
  const { agent } = await api('/local/v1/agent')
  el('agent-meta').textContent = 'Agent ID: ' + agent.id + ' · Workspace ID: ' + agent.workspace_id
  const form = el('agent-form')
  form.elements.name.value = agent.name || ''
  form.elements.model.value = agent.model || ''
  form.elements.provider.value = agent.provider || ''
  form.elements.timezone.value = agent.timezone || ''
  form.elements.max_steps.value = agent.max_steps ?? ''
  form.elements.history_limit.value = agent.history_limit ?? 20
  form.elements.task_prompt.value = agent.task_prompt || ''
  form.elements.platform_prompt.value = agent.platform_prompt || ''
  form.elements.web_tools_enabled.checked = Boolean(agent.web_tools_enabled)
  form.elements.files_enabled.checked = agent.files_enabled !== false
  form.elements.code_mode_enabled.checked = Boolean(agent.code_mode_enabled)
  form.elements.mcp_enabled.checked = Boolean(agent.mcp_enabled)
}

async function loadSchedules() {
  const { items } = await api('/local/v1/schedules')
  if (!items.length) {
    const empty = document.createElement('li')
    empty.className = 'muted'
    empty.textContent = 'No schedules configured.'
    el('schedules').replaceChildren(empty)
    return
  }
  el('schedules').replaceChildren(...items.map(item => {
    const row = document.createElement('li')
    const head = document.createElement('div')
    head.className = 'row'
    head.style.justifyContent = 'space-between'
    const title = document.createElement('strong')
    title.textContent = item.cron + ' · ' + item.timezone
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.textContent = 'Delete'
    remove.onclick = () => perform(async () => {
      if (!confirm('Delete this schedule?')) return
      await api('/local/v1/schedules/' + item.id, 'DELETE')
      await loadSchedules()
      status('Schedule deleted.', 'ok')
    })
    head.append(title, remove)
    const meta = document.createElement('span')
    meta.className = 'muted'
    meta.textContent = 'Next due: ' + new Date(item.due_at).toLocaleString()
    const body = document.createElement('pre')
    body.textContent = item.content
    row.append(head, meta, body)
    return row
  }))
}

async function loadRuns() {
  const { items } = await api('/local/v1/runs')
  if (!items.length) {
    const empty = document.createElement('li')
    empty.className = 'muted'
    empty.textContent = 'No runs yet.'
    el('runs').replaceChildren(empty)
    return
  }
  el('runs').replaceChildren(...items.map(item => {
    const row = document.createElement('li')
    const head = document.createElement('strong')
    head.textContent = new Date(item.created_at).toLocaleString() + ' · ' + item.source + ' · ' + item.status
    const text = document.createElement('pre')
    text.textContent = item.content || ''
    row.append(head, text)
    return row
  }))
}

async function loadMonitoring() {
  const [{ items: monitors }, { items: followups }] = await Promise.all([
    api('/local/v1/monitors'), api('/local/v1/followups'),
  ])
  el('monitors').replaceChildren(...monitors.map(item => {
    const row = document.createElement('li')
    const head = document.createElement('div')
    head.className = 'row'
    head.style.justifyContent = 'space-between'
    const rule = JSON.parse(item.command)
    const symbol = { gte: '≥', gt: '>', lt: '<', lte: '≤', eq: '=', neq: '≠' }[rule.operator || 'gte']
    const label = document.createElement('span')
    label.textContent = rule.kind
      ? rule.kind + ' · ' + item.device_id
      : rule.conditions
        ? JSON.stringify(rule.conditions) + ' · ' + rule.logic
        : item.entity_id + ' ' + symbol + ' ' + item.threshold + (rule.notify ? ' · report only' : ' · wait ' + item.delay_seconds + 's')
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.textContent = 'Delete'
    remove.onclick = () => perform(async () => {
      if (!confirm('Delete this monitor and close its pending follow-ups?')) return
      await api('/local/v1/monitors/' + item.id, 'DELETE')
      await loadMonitoring()
      status('Monitor deleted.', 'ok')
    })
    head.append(label, remove)
    row.append(head)
    return row
  }))
  el('followups').replaceChildren(...followups.map(item => {
    const row = document.createElement('li')
    const details = document.createElement('pre')
    details.textContent = [
      item.status,
      'Device: ' + item.device_id,
      'Command: ' + item.command,
      'Observed: ' + item.evidence_value + ' at ' + new Date(item.evidence_at).toLocaleString(),
    ].join('\\n')
    row.append(details)
    if (item.status === 'awaiting_approval' && item.expires_at > Date.now()) {
      const actions = document.createElement('div')
      actions.className = 'row'
      for (const decision of ['approve', 'reject']) {
        const button = document.createElement('button')
        button.type = 'button'
        if (decision === 'approve') button.className = 'primary'
        button.textContent = decision === 'approve' ? 'Approve command' : 'Reject'
        button.onclick = () => perform(async () => {
          if (decision === 'approve' && !confirm('Send ' + item.command + ' to ' + item.device_id + '?')) return
          button.disabled = true
          try {
            const result = await api('/local/v1/followups/' + item.id + '/decision', 'POST', { decision }, true)
            status(result.status, 'ok')
            await loadMonitoring()
          } finally { button.disabled = false }
        })
        actions.append(button)
      }
      row.append(actions)
    }
    return row
  }))
}

async function loadSources() {
  const { items, events } = await api('/local/v1/sources')
  const combined = [...items, ...events]
  if (!combined.length) {
    const empty = document.createElement('li')
    empty.className = 'muted'
    empty.textContent = 'No source monitors or events yet.'
    el('sources').replaceChildren(empty)
    return
  }
  el('sources').replaceChildren(...combined.map(item => {
    const row = document.createElement('li')
    const text = document.createElement('pre')
    text.textContent = item.rule
      ? [item.monitor, item.target, JSON.parse(item.rule).kind, item.healthy ? 'Connected' : item.revision ? 'Last observation received · check poller' : 'Awaiting connection'].join(' · ')
      : [item.monitor, item.target, new Date(item.observed).toLocaleString(), item.status, item.payload].join(' · ')
    row.append(text)
    return row
  }))
}

async function checkImport() {
  const { items } = await api('/local/v1/migration')
  if (!items.length) {
    const empty = document.createElement('li')
    empty.className = 'muted'
    empty.textContent = '0 unresolved imports.'
    el('review').replaceChildren(empty)
    return
  }
  el('review').replaceChildren(...items.map(item => {
    const row = document.createElement('li')
    const label = document.createElement('span')
    label.textContent = [item.source, item.kind, item.tool, item.status, item.source_id, item.expires_at].filter(Boolean).join(' · ')
    row.append(label)
    if (item.state !== 'review') {
      const note = document.createElement('span')
      note.className = 'muted'
      note.textContent = item.state + ' — verify the outcome before cleanup'
      row.append(note)
    }
    if (item.state === 'review' && item.source === 'agent_run_approvals' && item.status === 'pending') {
      const actions = document.createElement('div')
      actions.className = 'row'
      const inspect = document.createElement('button')
      inspect.type = 'button'
      inspect.textContent = 'Review action'
      inspect.onclick = () => perform(async () => {
        const path = '/local/v1/migration/approvals/' + item.source_id
        const data = await api(path + '/inspect', 'POST', {}, true)
        const details = document.createElement('pre')
        details.textContent = data.tool + ' · ' + data.destination + '\\n' + JSON.stringify(data.args, null, 2)
        const approve = document.createElement('button')
        approve.type = 'button'
        approve.className = 'primary'
        approve.textContent = 'Approve this action once'
        approve.onclick = () => perform(async () => {
          approve.disabled = true
          try {
            const result = await api(path + '/approve', 'POST', {}, true, data.checkpoint)
            await checkImport()
            status(result.status, 'ok')
          } finally { approve.disabled = false }
        })
        inspect.replaceWith(details, approve)
      })
      const reject = document.createElement('button')
      reject.type = 'button'
      reject.textContent = 'Reject legacy tool request'
      reject.onclick = () => perform(async () => {
        if (!confirm('Reject this request and cancel the imported run?')) return
        await api('/local/v1/migration/approvals/' + item.source_id + '/reject', 'POST', {}, true)
        await checkImport()
        status('Legacy request rejected.', 'ok')
      })
      actions.append(inspect, reject)
      row.append(actions)
    }
    return row
  }))
  status(items.length + ' unresolved imports', 'warn')
}

el('connect').onsubmit = event => {
  event.preventDefault()
  void perform(async () => {
    const data = await api('/local/v1/status')
    renderBadges(data)
    await Promise.all([loadThreads(), loadMessages(), loadAgent()])
    status('Connected to standalone agent ' + data.agent_id + '.', 'ok')
  })
}
el('refresh-threads').onclick = () => perform(loadThreads)
el('load').onclick = () => perform(() => loadMessages())
el('load-agent').onclick = () => perform(loadAgent)
el('list').onclick = () => perform(loadSchedules)
el('load-runs').onclick = () => perform(loadRuns)
el('load-monitors').onclick = () => perform(loadMonitoring)
el('load-sources').onclick = () => perform(loadSources)
el('check-import').onclick = () => perform(checkImport)

el('agent-form').onsubmit = event => {
  event.preventDefault()
  const form = event.currentTarget
  void perform(async () => {
    const rawSteps = form.elements.max_steps.value.trim()
    const payload = {
      name: form.elements.name.value.trim(),
      model: form.elements.model.value.trim(),
      provider: form.elements.provider.value.trim() || null,
      timezone: form.elements.timezone.value.trim() || null,
      task_prompt: form.elements.task_prompt.value,
      platform_prompt: form.elements.platform_prompt.value.trim() || null,
      history_limit: Number(form.elements.history_limit.value),
      max_steps: rawSteps ? Number(rawSteps) : null,
      web_tools_enabled: form.elements.web_tools_enabled.checked,
      files_enabled: form.elements.files_enabled.checked,
      code_mode_enabled: form.elements.code_mode_enabled.checked,
      mcp_enabled: form.elements.mcp_enabled.checked,
    }
    const { agent } = await api('/local/v1/agent', 'PUT', payload)
    el('agent-meta').textContent = 'Agent ID: ' + agent.id + ' · Workspace ID: ' + agent.workspace_id
    status('Agent configuration saved.', 'ok')
  })
}

el('monitor').onsubmit = event => {
  event.preventDefault()
  const form = event.currentTarget
  void perform(async () => {
    const input = Object.fromEntries(new FormData(form))
    input.threshold = Number(input.threshold)
    input.delay_seconds = Number(input.delay_seconds)
    input.value = JSON.parse(input.value)
    await api('/local/v1/monitors', 'POST', input)
    await loadMonitoring()
    status('Monitor created.', 'ok')
  })
}

let pending = null
el('chat').onsubmit = event => {
  event.preventDefault()
  void perform(async () => {
    const button = event.currentTarget.querySelector('button[type="submit"]')
    const path = threadPath()
    const content = el('message').value
    if (!pending || pending.path !== path || pending.content !== content) {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
      pending = { path, content, id }
    }
    button.disabled = true
    try {
      let run = await api(path, 'POST', { id: pending.id, content })
      while (run.status === 'queued' || run.status === 'running') {
        status('Run ' + run.status + '…')
        await new Promise(resolve => setTimeout(resolve, 1000))
        run = await api('/local/v1/runs/' + run.id)
      }
      status('Run ' + run.status + '.', run.status === 'succeeded' ? 'ok' : 'err')
      pending = null
      if (el('message').value === content && path === threadPath()) el('message').value = ''
      await Promise.all([loadThreads(), loadMessages(path)])
    } finally {
      button.disabled = false
    }
  })
}

el('schedule').onsubmit = event => {
  event.preventDefault()
  void perform(async () => {
    await api('/local/v1/schedules', 'POST', {
      content: el('task').value,
      cron: el('cron').value,
      timezone: el('timezone').value,
    })
    el('task').value = ''
    await loadSchedules()
    status('Schedule added.', 'ok')
  })
}
`
