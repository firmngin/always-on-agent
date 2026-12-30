import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  BootError,
  DEFAULT_ANALYTICS_MAX_BYTES,
  DEFAULT_ANALYTICS_RETENTION_DAYS,
  DEFAULT_ANALYTICS_SAMPLE_INTERVAL_MS,
  loadConfig,
} from '../src/env.ts'
import { createSubrequestBudget } from '../../worker-cf/src/runtime/subrequest-budget.ts'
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
      ]) {
        assert.ok(error.message.includes(name), `${name} missing from ${error.message}`)
      }
      return true
    },
  )
})

test('without a public URL the process runs outbound, with one it stays inbound', () => {
  const base = { WORKER_TOKEN: 'fng_aow_outbound', PROVIDER_MODEL_API_KEY: 'sk-key' }
  const outbound = loadConfig(base)
  // No tunnel, no domain, no port to publish: the runtime dials the backend and
  // the Worker's wake gate treats the socket as its transport.
  assert.deepEqual(outbound.connector, { apiUrl: 'https://api.firmngin.dev' })
  assert.equal(outbound.env.WAKE_OUTBOUND, '1')
  assert.equal(outbound.env.WORKER_BASE_URL, undefined)

  const inbound = loadConfig({ ...base, WORKER_BASE_URL: 'https://worker.example.test' })
  assert.equal(inbound.connector, null)
  assert.equal(inbound.env.WAKE_OUTBOUND, undefined)
  assert.equal(inbound.env.WORKER_BASE_URL, 'https://worker.example.test')

  // Both set is inbound: a server that already has a public URL keeps serving it.
  const both = loadConfig({ ...base, WAKE_CALLBACK_URL: 'https://worker.example.test/v1/wake' })
  assert.equal(both.connector, null)
  assert.equal(both.env.WAKE_CALLBACK_URL, 'https://worker.example.test/v1/wake')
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
  assert.equal(loadConfig(base).bindHost, '127.0.0.1')
  assert.equal(loadConfig({ ...base, BIND_HOST: '0.0.0.0' }).bindHost, '0.0.0.0')
  assert.throws(() => loadConfig({ ...base, BIND_HOST: '192.168.1.5' }), BootError)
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

test('version and analytics defaults are parsed and stay out of the Worker env', () => {
  const base = {
    WORKER_TOKEN: 'fng_aow_version',
    PROVIDER_MODEL_API_KEY: 'sk-key',
    WORKER_BASE_URL: 'https://worker.example.test',
  }
  const config = loadConfig(base)
  assert.deepEqual(config.version, { version: '2.8.0', build: '' })
  assert.deepEqual(config.analytics, {
    enabled: true,
    sampleIntervalMs: DEFAULT_ANALYTICS_SAMPLE_INTERVAL_MS,
    retentionDays: DEFAULT_ANALYTICS_RETENTION_DAYS,
    maxBytes: DEFAULT_ANALYTICS_MAX_BYTES,
  })
  for (const name of [
    'APP_BUILD',
    'APP_VERSION',
    'ANALYTICS_ENABLED',
    'ANALYTICS_SAMPLE_INTERVAL_MS',
    'ANALYTICS_RETENTION_DAYS',
    'ANALYTICS_MAX_BYTES',
  ]) {
    assert.equal(config.env[name], undefined, `${name} leaked into Worker env`)
  }

  const tuned = loadConfig({
    ...base,
    APP_BUILD: 'abc123def456',
    ANALYTICS_ENABLED: 'false',
    ANALYTICS_SAMPLE_INTERVAL_MS: '5000',
    ANALYTICS_RETENTION_DAYS: '3650',
    ANALYTICS_MAX_BYTES: '1048576',
  })
  assert.deepEqual(tuned.version, { version: '2.8.0', build: 'abc123def456' })
  assert.equal(tuned.env.BUILD_SHA, 'abc123def456')
  assert.deepEqual(tuned.analytics, {
    enabled: false,
    sampleIntervalMs: 5000,
    retentionDays: 3650,
    maxBytes: 1048576,
  })
  // Upper bounds parse too.
  const upper = loadConfig({
    ...base,
    ANALYTICS_SAMPLE_INTERVAL_MS: '3600000',
    ANALYTICS_RETENTION_DAYS: '1',
    ANALYTICS_MAX_BYTES: '10737418240',
  })
  assert.equal(upper.analytics.sampleIntervalMs, 3600000)
  assert.equal(upper.analytics.retentionDays, 1)
  assert.equal(upper.analytics.maxBytes, 10737418240)
})

test('invalid analytics settings fail at boot with one named line', () => {
  const base = {
    WORKER_TOKEN: 'fng_aow_analytics',
    PROVIDER_MODEL_API_KEY: 'sk-key',
    WORKER_BASE_URL: 'https://worker.example.test',
  }
  for (const [name, value] of [
    ['ANALYTICS_SAMPLE_INTERVAL_MS', '4999'],
    ['ANALYTICS_SAMPLE_INTERVAL_MS', '3600001'],
    ['ANALYTICS_SAMPLE_INTERVAL_MS', 'soon'],
    ['ANALYTICS_RETENTION_DAYS', '0'],
    ['ANALYTICS_RETENTION_DAYS', '3651'],
    ['ANALYTICS_RETENTION_DAYS', '1.5'],
    ['ANALYTICS_MAX_BYTES', '1048575'],
    ['ANALYTICS_MAX_BYTES', '10737418241'],
    ['ANALYTICS_MAX_BYTES', '100MB'],
  ]) {
    assert.throws(
      () => loadConfig({ ...base, [name]: value }),
      (error: unknown) => error instanceof BootError && error.message.includes(name),
      `${name}=${value} must be rejected`,
    )
  }
})

test('the default budget is uncapped: this host has no Cloudflare subrequest limit', () => {
  const config = loadConfig({
    WORKER_TOKEN: 'fng_aow_budget',
    PROVIDER_MODEL_API_KEY: 'sk-key',
    WORKER_BASE_URL: 'https://worker.example.test',
  })
  const budget = createSubrequestBudget(config.env.SUBREQUEST_BUDGET)
  assert.notEqual(budget.reserveRun('run-uncapped'), null)
  for (let index = 0; index < 500; index += 1) {
    assert.equal(budget.take('essential'), true, `charge ${index + 1} refused`)
  }
  assert.match(budget.describe(), /no cap/)
  // The operator can still impose a cap with the same variable.
  assert.equal(createSubrequestBudget(loadConfig({
    WORKER_TOKEN: 'fng_aow_budget',
    PROVIDER_MODEL_API_KEY: 'sk-key',
    WORKER_BASE_URL: 'https://worker.example.test',
    SUBREQUEST_BUDGET: '20',
  }).env.SUBREQUEST_BUDGET).limit, 20)
})
