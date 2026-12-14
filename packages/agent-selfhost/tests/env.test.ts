import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BootError, loadConfig } from '../src/env.ts'
import { createObjectNamespace } from '../src/namespace.ts'
import { openDatabase } from '../src/sqlite.ts'

test('a missing required variable is named in one boot line', () => {
  assert.throws(
    () => loadConfig({}),
    (error: unknown) => {
      assert.ok(error instanceof BootError)
      assert.equal(error.message.split('\n').length, 1)
      for (const name of [
        'WORKER_TOKEN',
        'PROVIDER_MODEL_API_KEY (or MODEL_API_KEY)',
        'WORKER_BASE_URL (or WAKE_CALLBACK_URL)',
      ]) {
        assert.ok(error.message.includes(name), `${name} missing from ${error.message}`)
      }
      return true
    },
  )
})

test('the legacy model key and the documented defaults are used', () => {
  const config = loadConfig({
    WORKER_TOKEN: 'fng_aow_legacy',
    MODEL_API_KEY: 'sk-legacy',
    WAKE_CALLBACK_URL: 'https://worker.example.test/v1/wake',
  })
  assert.equal(config.env.URL_BACKEND, 'https://api.firmngin.dev')
  assert.equal(config.env.PROVIDER_MODEL_API_KEY, 'sk-legacy')
  assert.equal(config.env.WAKE_CALLBACK_URL, 'https://worker.example.test/v1/wake')
  assert.equal(config.env.WORKER_BASE_URL, undefined)
  assert.equal(config.port, 8787)
  assert.match(config.dataDir, /\/data$/)
})

test('an unusable wake URL, backend URL or port fails at boot, not at runtime', () => {
  const base = {
    WORKER_TOKEN: 'fng_aow_token',
    PROVIDER_MODEL_API_KEY: 'sk-key',
    URL_SERVICES: 'https://api.example.test',
    WORKER_BASE_URL: 'https://worker.example.test',
  }
  assert.throws(() => loadConfig({ ...base, WORKER_BASE_URL: 'https://worker.example.test/some/path' }), BootError)
  assert.throws(() => loadConfig({ ...base, URL_SERVICES: 'not a url' }), BootError)
  assert.throws(() => loadConfig({ ...base, PORT: 'eighty' }), BootError)
})

test('the WORKSPACE_AGENT binding is a real object namespace, addressed by name', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agent-selfhost-env-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const config = loadConfig({
    DATA_DIR: dataDir,
    WORKER_TOKEN: 'fng_aow_namespace',
    PROVIDER_MODEL_API_KEY: 'sk-key',
    URL_SERVICES: 'https://api.example.test',
    WORKER_BASE_URL: 'https://worker.example.test',
  })
  const db = openDatabase(join(dataDir, 'chat.sqlite'))
  t.after(() => db.close())
  const namespace = createObjectNamespace({ db, env: config.env })
  t.after(() => namespace.shutdown())

  const object = namespace.getByName('w:workspace:a:agent')
  assert.equal(object.id.name, 'w:workspace:a:agent')
  // Every RPC method the Worker's Durable Object exposes is callable here.
  for (const method of ['authorizeWake', 'getPendingReport', 'claimToolEffect', 'syncSchedules', 'getRuntimeState']) {
    assert.equal(typeof object[method], 'function', `${method} missing from the namespace stub`)
  }
  assert.equal(namespace.getByName('w:workspace:a:agent'), object)
  assert.throws(() => (namespace.get as (id: unknown) => unknown)({}), /addressed by name/)
})

test('URL_SERVICES is the one name; an old URL_BACKEND line is ignored, not inherited', () => {
  const base = {
    WORKER_TOKEN: 'fng_aow_test',
    PROVIDER_MODEL_API_KEY: 'sk-test',
    WORKER_BASE_URL: 'https://worker.example.test',
  }
  // No URL_SERVICES: the production default fills in.
  assert.equal(loadConfig(base).env.URL_BACKEND, 'https://api.firmngin.dev')
  const config = loadConfig({ ...base, URL_SERVICES: 'https://services.example.test' })
  assert.equal(config.env.URL_BACKEND, 'https://services.example.test')
  // A leftover URL_BACKEND from a pre-rename .env must not win over the default.
  assert.equal(loadConfig({ ...base, URL_BACKEND: 'https://old.example.test' }).env.URL_BACKEND, 'https://api.firmngin.dev')
  assert.throws(() => loadConfig({ ...base, URL_SERVICES: 'invalid' }), /URL_SERVICES/)
})
