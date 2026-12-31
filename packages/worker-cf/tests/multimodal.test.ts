/**
 * Multimodal input and output through the signed wake:
 *  - an uploaded image/file on the claim reaches the model as a vision block or
 *    inline text, from the conversation's own chat storage;
 *  - generate_image (or an MCP tool returning an image) stores the image as a
 *    chat-storage file and emits an `image` event the backend relays.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AGENT_ID,
  CONVERSATION_ID,
  WORKSPACE_ID,
  TINY_PNG_BASE64,
  completionText,
  completionToolCall,
  installMockBackend,
  memoryChatFiles,
  runWake,
  wakeNamespaceStub,
} from './support/worker-harness.ts'
import {
  MAX_ATTACHMENTS,
  base64ToBytes,
  bytesToBase64,
  resolveAttachments,
  sniffImageType,
} from '../src/runtime/attachments.ts'
import { toAnthropicMessages } from '../src/pi/stream-fn.ts'

const PREFIX = `chat/${WORKSPACE_ID}/${AGENT_ID}/${CONVERSATION_ID}/`
const ATTACHMENT_ID = '12345678-1234-4123-8123-123456789abc'

function pngBytes(): Uint8Array {
  const bytes = base64ToBytes(TINY_PNG_BASE64)
  if (!bytes) throw new Error('fixture png did not decode')
  return bytes
}

function lastCompletionBody(mock: ReturnType<typeof installMockBackend>): Record<string, any> {
  const request = mock.requests.filter((entry) => entry.url.endsWith('/chat/completions')).at(-1)
  assert.ok(request, 'the provider received the chat completion request')
  return JSON.parse(request.body)
}

test('an uploaded image reaches the model as a vision block from chat storage', async () => {
  const chatFiles = memoryChatFiles()
  await chatFiles.bucket.put(`${PREFIX}file:${ATTACHMENT_ID}`, pngBytes())
  const mock = installMockBackend({
    completions: [completionText('I see a tiny image.')],
    messageAttachments: [{ id: ATTACHMENT_ID, name: 'pixel.png', media_type: 'image/png', size: 70 }],
    env: { CHAT_FILES: chatFiles.bucket },
  })
  try {
    await runWake(mock.env)
    const body = lastCompletionBody(mock)
    const user = body.messages.at(-1)
    assert.equal(user.role, 'user')
    assert.ok(Array.isArray(user.content), 'the user message travels as content parts')
    const image = user.content.find((part: any) => part.type === 'image_url')
    assert.ok(image, 'an image_url part was sent')
    assert.equal(image.image_url.url, `data:image/png;base64,${TINY_PNG_BASE64}`)
    assert.ok(user.content.some((part: any) => part.type === 'text' && part.text.includes('Which devices')))
    assert.equal(mock.patches.at(-1)?.body?.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('a text file attachment is inlined into the prompt', async () => {
  const chatFiles = memoryChatFiles()
  await chatFiles.bucket.put(
    `${PREFIX}file:${ATTACHMENT_ID}`,
    new TextEncoder().encode('- sensor-1 failed at 09:15\n- sensor-2 recovered'),
  )
  const mock = installMockBackend({
    completions: [completionText('Both events are in the log.')],
    messageAttachments: [{ id: ATTACHMENT_ID, name: 'events.txt', media_type: 'text/plain', size: 44 }],
    env: { CHAT_FILES: chatFiles.bucket },
  })
  try {
    await runWake(mock.env)
    const body = lastCompletionBody(mock)
    const user = body.messages.at(-1)
    assert.equal(typeof user.content, 'string')
    assert.match(user.content, /Attached file: events\.txt/)
    assert.match(user.content, /sensor-1 failed at 09:15/)
  } finally {
    mock.restore()
  }
})

test('attachment resolution sniffs images, inlines text, and notes what it cannot read', async () => {
  const chatFiles = memoryChatFiles()
  await chatFiles.bucket.put(`${PREFIX}file:${ATTACHMENT_ID}`, pngBytes())
  await chatFiles.bucket.put(
    `${PREFIX}file:22345678-1234-4123-8123-123456789abc`,
    new TextEncoder().encode('hello notes'),
  )
  await chatFiles.bucket.put(
    `${PREFIX}file:32345678-1234-4123-8123-123456789abc`,
    new Uint8Array([0, 1, 2, 3]),
  )
  const resolved = await resolveAttachments(chatFiles.bucket, PREFIX, [
    { id: ATTACHMENT_ID, name: 'pixel.png', media_type: 'image/png' },
    { id: '22345678-1234-4123-8123-123456789abc', name: 'notes.txt', media_type: 'text/plain' },
    { id: '32345678-1234-4123-8123-123456789abc', name: 'blob.bin', media_type: 'application/octet-stream' },
    { id: 'not-a-file-id', name: 'bad.png', media_type: 'image/png' },
  ])
  assert.equal(resolved.images.length, 1)
  const image = resolved.images[0]
  assert.ok(image)
  assert.equal(image.media_type, 'image/png')
  assert.equal(image.data, TINY_PNG_BASE64)
  assert.match(resolved.text, /Attached file: notes\.txt/)
  assert.match(resolved.text, /hello notes/)
  assert.match(resolved.text, /blob\.bin/)
  assert.match(resolved.text, /invalid file id/)

  const missing = await resolveAttachments(chatFiles.bucket, PREFIX, [
    { id: '42345678-1234-4123-8123-123456789abc', name: 'gone.png', media_type: 'image/png' },
  ])
  assert.match(missing.text, /not found/)
})

test('attachments beyond the per-message cap are ignored with a note', async () => {
  const chatFiles = memoryChatFiles()
  const resolved = await resolveAttachments(
    chatFiles.bucket,
    PREFIX,
    Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      name: `f${index}.png`,
      media_type: 'image/png',
    })),
  )
  assert.equal(resolved.images.length, 0)
  assert.match(resolved.text, /more attachment\(s\) were ignored/)
})

test('the Anthropic protocol carries the image as a base64 image block', () => {
  const converted = toAnthropicMessages([
    {
      role: 'user',
      content: 'what is this?',
      images: [{ media_type: 'image/png', data: TINY_PNG_BASE64 }],
    },
  ])
  const user = converted.messages.at(-1)
  assert.ok(Array.isArray(user?.content))
  const blocks = user.content as Array<Record<string, any>>
  assert.deepEqual(blocks.find((block) => block.type === 'text'), { type: 'text', text: 'what is this?' })
  const image = blocks.find((block) => block.type === 'image')
  assert.deepEqual(image, {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_BASE64 },
  })
})

test('generate_image stores the image, emits an image event, and continues the answer', async () => {
  const chatFiles = memoryChatFiles()
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_img', 'generate_image', { prompt: 'a red cube on a white table' }),
      completionText('Here is your image.'),
    ],
    claimProvider: 'openai-compatible',
    env: { CHAT_FILES: chatFiles.bucket, IMAGE_MODEL: 'gpt-image-1' },
  })
  try {
    await runWake(mock.env)
    const imageRequest = mock.requests.find((entry) => entry.url.endsWith('/images/generations'))
    assert.ok(imageRequest, 'the OpenAI images endpoint was called')
    const sent = JSON.parse(imageRequest.body)
    assert.equal(sent.model, 'gpt-image-1')
    assert.equal(sent.prompt, 'a red cube on a white table')

    const event = mock.events.find((entry) => entry.type === 'image')
    assert.ok(event, 'an image event was posted')
    const payload = JSON.parse(event.content)
    assert.equal(payload.media_type, 'image/png')
    assert.match(payload.file_id, /^[0-9a-f-]{36}$/)

    const stored = chatFiles.files.get(`${PREFIX}file:${payload.file_id}`)
    assert.ok(stored, 'the image bytes were stored in chat storage as file:<id>')
    assert.deepEqual([...stored], [...pngBytes()])

    // The model read the tool result with the attachment note.
    const body = lastCompletionBody(mock)
    const toolMessage = body.messages.find((message: any) => message.role === 'tool')
    assert.match(toolMessage.content, /Image generated\./)
    assert.match(toolMessage.content, /\[image: image\/png attached to the reply\]/)
    assert.equal(mock.patches.at(-1)?.body?.status, 'succeeded')
    assert.equal(mock.patches.at(-1)?.body?.content, 'Here is your image.')
  } finally {
    mock.restore()
  }
})

test('generate_image uses the chat modalities path on OpenRouter', async () => {
  const chatFiles = memoryChatFiles()
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_img', 'generate_image', { prompt: 'a blue sky' }),
      completionText('Done.'),
    ],
    claimProvider: 'openrouter',
    env: { CHAT_FILES: chatFiles.bucket, IMAGE_MODEL: 'google/gemini-2.5-flash-image' },
  })
  try {
    await runWake(mock.env)
    const imageRequest = mock.requests.find((entry) => {
      if (!entry.url.endsWith('/chat/completions')) return false
      try {
        const parsed = JSON.parse(entry.body)
        return Array.isArray(parsed.modalities) && parsed.modalities.includes('image')
      } catch {
        return false
      }
    })
    assert.ok(imageRequest, 'an image-modality chat completion was sent')
    const sent = JSON.parse(imageRequest.body)
    assert.equal(sent.model, 'google/gemini-2.5-flash-image')
    assert.deepEqual(sent.modalities, ['image', 'text'])
    assert.equal(sent.stream, false)
    assert.ok(mock.events.some((entry) => entry.type === 'image'))
    assert.equal(mock.patches.at(-1)?.body?.status, 'succeeded')
  } finally {
    mock.restore()
  }
})

test('an MCP tool returning an image delivers it the same way', async () => {
  const chatFiles = memoryChatFiles()
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_snap', 'take_snapshot', {}),
      completionText('Snapshot attached.'),
    ],
    mcpImageTool: 'take_snapshot',
    env: { CHAT_FILES: chatFiles.bucket },
  })
  try {
    await runWake(mock.env)
    const event = mock.events.find((entry) => entry.type === 'image')
    assert.ok(event, 'the MCP image produced an image event')
    const payload = JSON.parse(event.content)
    const stored = chatFiles.files.get(`${PREFIX}file:${payload.file_id}`)
    assert.ok(stored)
    assert.deepEqual([...stored], [...pngBytes()])
    const body = lastCompletionBody(mock)
    const toolMessage = body.messages.find((message: any) => message.role === 'tool')
    assert.match(toolMessage.content, /snapshot taken/)
    assert.match(toolMessage.content, /\[image: image\/png attached to the reply\]/)
  } finally {
    mock.restore()
  }
})

test('without chat storage the turn still answers and no image event is sent', async () => {
  const mock = installMockBackend({
    completions: [
      completionToolCall('call_img', 'generate_image', { prompt: 'a tree' }),
      completionText('I drew it, but it could not be saved.'),
    ],
    claimProvider: 'openai-compatible',
  })
  try {
    await runWake({ ...mock.env, WORKSPACE_AGENT: wakeNamespaceStub() })
    assert.equal(mock.events.some((entry) => entry.type === 'image'), false)
    assert.equal(mock.patches.at(-1)?.body?.status, 'succeeded')
    const body = lastCompletionBody(mock)
    const toolMessage = body.messages.find((message: any) => message.role === 'tool')
    assert.match(toolMessage.content, /\[image: image\/png\]/)
  } finally {
    mock.restore()
  }
})

test('sniffImageType trusts bytes, and base64 helpers round-trip', () => {
  assert.equal(sniffImageType(pngBytes()), 'image/png')
  assert.equal(sniffImageType(new TextEncoder().encode('not an image')), null)
  assert.equal(bytesToBase64(pngBytes()), TINY_PNG_BASE64)
})
