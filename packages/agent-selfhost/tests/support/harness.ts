/**
 * Shared fixtures for this package's tests: a real Worker env built from an
 * environment source, signed chat-storage requests, and a listening bridge.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { deriveWakeSigningKey, wakeCanonical } from '../../../worker-cf/src/runtime/wake-auth.ts'
import { loadConfig } from '../../src/env.ts'
import { createFilesBucket } from '../../src/files.ts'
import { createObjectNamespace, type ObjectNamespace } from '../../src/namespace.ts'
import { createServer, type ExecutionContextLike, type SelfHostServer, type WorkerLike } from '../../src/server.ts'
import { openDatabase, type D1DatabaseLike } from '../../src/sqlite.ts'

export const WORKER_TOKEN = 'fng_aow_selfhost_test_token_0123456789abcdef'
export const WORKSPACE_ID = '3f2f1c1a-1111-4111-8111-aaaaaaaaaaaa'
export const DEPLOYMENT_ID = '4a3a2b2c-2222-4222-8222-bbbbbbbbbbbb'
export const AGENT_ID = '5b4b3c3d-3333-4333-8333-cccccccccccc'
export const CONVERSATION_ID = '6c5c4d4e-4444-4444-8444-dddddddddddd'
export const CHAT_PATH = '/v1/chat-storage'

export function tempDataDir(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'agent-selfhost-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

/** The process environment an operator of this service would provide. */
export function envSource(dataDir: string): Record<string, string> {
  return {
    DATA_DIR: dataDir,
    WORKER_TOKEN,
    PROVIDER_MODEL_API_KEY: 'sk-selfhost-test-model-key',
    MODEL_PROVIDER: 'openrouter',
    // Nothing in these tests may reach the network: port 1 refuses immediately.
    URL_SERVICES: 'http://127.0.0.1:1',
    WORKER_BASE_URL: 'https://selfhost.example.test',
  }
}

export interface ShimWorker {
  env: Record<string, unknown>
  db: D1DatabaseLike
  files: ReturnType<typeof createFilesBucket>
  /** The agent objects: the Worker's own core, over this data directory. */
  namespace: ObjectNamespace
}

/** `loadConfig` + the three bindings, exactly as `main.ts` assembles them. */
export function shimWorker(dataDir: string, overrides: Record<string, string> = {}): ShimWorker {
  const config = loadConfig({ ...envSource(dataDir), ...overrides })
  const db = openDatabase(join(dataDir, 'chat.sqlite'))
  const files = createFilesBucket(dataDir)
  const namespace = createObjectNamespace({ db, env: config.env })
  return {
    db,
    files,
    namespace,
    env: { ...config.env, CHAT_DB: db, CHAT_FILES: files, WORKSPACE_AGENT: namespace },
  }
}

/** The `ExecutionContext` the Worker receives: collect `waitUntil` work. */
export function fakeContext(): ExecutionContextLike & { tasks: Promise<unknown>[] } {
  const tasks: Promise<unknown>[] = []
  return {
    tasks,
    waitUntil(promise) {
      tasks.push(promise)
    },
    passThroughOnException() {},
  }
}

export interface ListeningServer {
  url: string
  server: SelfHostServer
  close(): Promise<void>
}

export async function listen(
  t: TestContext,
  input: { worker: WorkerLike, env: unknown },
): Promise<ListeningServer> {
  const server = createServer({ worker: input.worker, env: input.env })
  const port = await server.listen(0, '127.0.0.1')
  const close = async () => {
    await server.shutdown(2_000)
  }
  t.after(close)
  return { url: `http://127.0.0.1:${port}`, server, close }
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
}

export function nonce(): string {
  return crypto.randomUUID().replace(/-/g, '')
}

/**
 * The headers `POST /v1/chat-storage` must carry, built with the Worker's own
 * canonical string and its derived signing key — the same rules the backend
 * follows, so a mismatch would be a real signature failure.
 */
export async function signedChatHeaders(body: string, options: { nonce?: string, timestamp?: number } = {}): Promise<Record<string, string>> {
  return signedWorkerHeaders(CHAT_PATH, body, options)
}

/** The same signing rule for any signed route (the wake path included). */
export async function signedWorkerHeaders(
  path: string,
  body: string,
  options: { nonce?: string, timestamp?: number } = {},
): Promise<Record<string, string>> {
  const secret = await deriveWakeSigningKey(WORKER_TOKEN)
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000)
  const usedNonce = options.nonce ?? nonce()
  const bodyHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))))
  const canonical = wakeCanonical('POST', path, String(timestamp), usedNonce, bodyHash, DEPLOYMENT_ID, WORKSPACE_ID)
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(canonical))))
  return {
    'content-type': 'application/json',
    'content-length': String(new TextEncoder().encode(body).byteLength),
    'x-firmngin-timestamp': String(timestamp),
    'x-firmngin-nonce': usedNonce,
    'x-firmngin-deployment-id': DEPLOYMENT_ID,
    'x-firmngin-workspace-id': WORKSPACE_ID,
    'x-firmngin-body-sha256': bodyHash,
    'x-firmngin-signature': `v1=${signature}`,
  }
}

/** One signed chat-storage call against the bridge. The body is signed verbatim. */
export async function postChatStorage(
  baseUrl: string,
  body: string,
  headers: Record<string, string>,
): Promise<{ status: number, body: any }> {
  const response = await fetch(`${baseUrl}${CHAT_PATH}`, { method: 'POST', headers, body })
  return { status: response.status, body: await response.json() }
}

/** A chat-storage body for this fixture's scope. */
export function chatBody(op: 'put' | 'get' | 'delete', items: { key: string, value?: string }[]): string {
  return JSON.stringify({
    op,
    workspace_id: WORKSPACE_ID,
    agent_id: AGENT_ID,
    conversation_id: CONVERSATION_ID,
    items,
  })
}
