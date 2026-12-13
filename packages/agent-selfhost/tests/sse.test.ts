import assert from 'node:assert/strict'
import { get } from 'node:http'
import { test } from 'node:test'
import { listen } from './support/harness.ts'
import type { WorkerLike } from '../src/server.ts'

function withTimeout<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      setTimeout(() => reject(new Error('timed out: a streamed chunk never arrived')), ms).unref()
    }),
  ])
}

test('an event-stream response is flushed and piped before the body ends', async (t) => {
  const encoder = new TextEncoder()
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const streamingWorker: WorkerLike = {
    async fetch() {
      return new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode('data: first\n\n'))
            await gate
            controller.enqueue(encoder.encode('data: second\n\n'))
            controller.close()
          },
        }),
        { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } },
      )
    },
  }
  const bridge = await listen(t, { worker: streamingWorker, env: {} })

  // Headers arrive while the stream is still open: that is `flushHeaders()`.
  const response = await withTimeout(
    new Promise<Awaited<ReturnType<typeof get>> extends never ? never : import('node:http').IncomingMessage>((resolve, reject) => {
      get(`${bridge.url}/events`, resolve).on('error', reject)
    }),
  )
  assert.equal(response.statusCode, 200)
  assert.equal(response.headers['content-type'], 'text/event-stream')

  let ended = false
  response.on('end', () => {
    ended = true
  })
  const reader = response[Symbol.asyncIterator]()

  // The first chunk is readable while the stream is still open, i.e. nothing
  // buffered `response.text()` before writing.
  const first = await withTimeout(reader.next())
  assert.equal(first.done, false)
  assert.equal(String(first.value), 'data: first\n\n')
  assert.equal(ended, false)
  assert.equal(response.complete, false)

  release()
  const second = await withTimeout(reader.next())
  assert.equal(String(second.value), 'data: second\n\n')
  const end = await withTimeout(reader.next())
  assert.equal(end.done, true)
})
