import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BootError, loadConfig, workspaceAgentStub } from '../src/env.ts'

test('a missing required variable is named in one boot line', () => {
  assert.throws(
    () => loadConfig({}),
    (error: unknown) => {
      assert.ok(error instanceof BootError)
      assert.equal(error.message.split('\n').length, 1)
      for (const name of [
        'WORKER_TOKEN',
        'PROVIDER_MODEL_API_KEY (or MODEL_API_KEY)',
        'URL_BACKEND',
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
    URL_BACKEND: 'https://api.example.test',
    WAKE_CALLBACK_URL: 'https://worker.example.test/v1/wake',
  })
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
    URL_BACKEND: 'https://api.example.test',
    WORKER_BASE_URL: 'https://worker.example.test',
  }
  assert.throws(() => loadConfig({ ...base, WORKER_BASE_URL: 'https://worker.example.test/some/path' }), BootError)
  assert.throws(() => loadConfig({ ...base, URL_BACKEND: 'not a url' }), BootError)
  assert.throws(() => loadConfig({ ...base, PORT: 'eighty' }), BootError)
})

test('the Durable Object namespace stub names the method that is missing', () => {
  const namespace = workspaceAgentStub()
  assert.throws(() => (namespace.getByName as (name: string) => unknown)('w:x:a:y'), /durable object not implemented yet: getByName/)
})
