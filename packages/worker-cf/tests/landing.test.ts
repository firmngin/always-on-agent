import assert from 'node:assert/strict'
import test from 'node:test'
import worker from '../src/index.ts'

function getRoot(accept?: string, env: Record<string, unknown> = {}) {
  const request = new Request('https://worker.test/', { headers: accept ? { Accept: accept } : {} })
  return worker.fetch(request, {
    URL_BACKEND: 'https://backend.test',
    WORKER_TOKEN: '',
    ...env,
  } as Parameters<typeof worker.fetch>[1], {} as Parameters<typeof worker.fetch>[2])
}

test('browser navigation shows the standalone Always-On illustration', async () => {
  const response = await getRoot('text/html,application/xhtml+xml,*/*;q=0.8')
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/html/)
  assert.equal(response.headers.get('vary'), 'Accept')
  const html = await response.text()
  assert.match(html, /<svg\b/)
  assert.match(html, />AI<\/text>/)
  assert.equal(html.match(/data:image\/png;base64,/g)?.length, 2)
  assert.doesNotMatch(html, /backend\.test|token_configured/)
})

test('the landing page offers Sign in or Open Chat for the self-hosted chat UI', async () => {
  const html = await (await getRoot('text/html')).text()
  assert.match(html, /id="landing-auth"[^>]*href="\/login"/)
  assert.match(html, /id="landing-chat"[^>]*href="\/chats"/)
  assert.match(html, /localStorage\.getItem\('auth'\)/)
  assert.match(html, /session\.accessToken \|\| session\.refreshToken/)
  assert.match(html, /fetch\('\/ui\/config'/)
})

test('the landing page shows the version and has no analytics link', async () => {
  const html = await (await getRoot('text/html')).text()
  assert.doesNotMatch(html, /landing-analytics/)
  assert.doesNotMatch(html, /Analytics/)
  assert.doesNotMatch(html, /analytics_url/)
  assert.match(html, /class="foot-version">v2\.8\.0</)
  // The /ui/config gate stays for Sign in / Open Chat.
  assert.match(html, /fetch\('\/ui\/config'/)
})

test('health JSON reports the build commit only when BUILD_SHA is set', async () => {
  const withBuild = await (await getRoot(undefined, { BUILD_SHA: 'abc123def456' })).json()
  assert.equal(withBuild.version, 'firmngin-data-agent-worker/2.8.0')
  assert.equal(withBuild.build, 'abc123def456')
  const withoutBuild = await (await getRoot()).json()
  assert.equal('build' in withoutBuild, false)
  assert.equal(withoutBuild.version, 'firmngin-data-agent-worker/2.8.0')
})

test('deployment probes and default requests still receive health JSON', async () => {
  for (const accept of ['application/json', '*/*', undefined, 'text/html;q=0']) {
    const response = await getRoot(accept)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('vary'), 'Accept')
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/)
    const health = await response.json()
    assert.equal(health.ok, true)
    assert.equal(health.token_configured, false)
    assert.equal(typeof health.version, 'string')
  }
})
