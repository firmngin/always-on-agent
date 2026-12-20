/**
 * Text-to-image generation through the workspace's own BYOK provider.
 *
 * Two wire protocols cover the providers this runtime already speaks:
 *  - OpenRouter (and hosts reached through it) generate images on the chat
 *    completions endpoint with `modalities: ["image", "text"]`; the image
 *    arrives in `choices[0].message.images` as a data URL.
 *  - An OpenAI-compatible base URL uses `POST /images/generations`
 *    (`{ model, prompt, n, size }`), reading `data[0].b64_json` or fetching
 *    `data[0].url` when the provider returns a hosted link.
 *
 * Anthropic's Messages API has no image-generation model: the caller does not
 * offer the tool on that protocol. Every returned image is checked against the
 * allowlist and its magic bytes, bounded in size, and re-encoded as clean
 * base64 — bytes a provider sent are never trusted as an image just because the
 * JSON claimed so.
 */

import { fetchWithBudget, type SubrequestBudget } from '../runtime/subrequest-budget'
import {
  base64ToBytes,
  bytesToBase64,
  imageMimeAllowed,
  sniffImageType,
  type MessageImage,
} from '../runtime/attachments'
import type { ModelConnection } from './stream-fn'

export const DEFAULT_OPENROUTER_IMAGE_MODEL = 'google/gemini-2.5-flash-image'
export const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-1'
export const IMAGE_GENERATION_MAX_BYTES = 8 * 1024 * 1024
export const IMAGE_SIZES = ['1024x1024', '1024x1536', '1536x1024', '512x512'] as const

export function providerIsOpenRouter(provider: string | undefined, baseUrl: string): boolean {
  if (String(provider || '').trim().toLowerCase() === 'openrouter') return true
  try {
    return new URL(baseUrl).hostname.toLowerCase().endsWith('openrouter.ai')
  } catch {
    return false
  }
}

/** The configured image model, else a provider-appropriate default. */
export function resolveImageModel(configured: string | undefined, provider: string | undefined, baseUrl: string): string {
  const value = String(configured || '').trim()
  if (value) return value
  return providerIsOpenRouter(provider, baseUrl) ? DEFAULT_OPENROUTER_IMAGE_MODEL : DEFAULT_OPENAI_IMAGE_MODEL
}

export interface GenerateImageOptions {
  connection: ModelConnection
  provider?: string
  baseUrl?: string
  model: string
  prompt: string
  size?: string
  budget: SubrequestBudget
  signal?: AbortSignal
}

export async function generateImage(options: GenerateImageOptions): Promise<MessageImage> {
  const base = String(options.baseUrl || options.connection.baseUrl || '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('Image generation is not configured: the provider has no base URL')
  if (options.connection.protocol === 'anthropic') {
    throw new Error('Image generation is not supported through the Anthropic Messages protocol')
  }
  return providerIsOpenRouter(options.provider, base)
    ? await generateThroughChat(base, options)
    : await generateThroughImagesEndpoint(base, options)
}

async function generateThroughChat(base: string, options: GenerateImageOptions): Promise<MessageImage> {
  const response = await fetchWithBudget(options.budget, `${base}/chat/completions`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${options.connection.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: options.model,
      modalities: ['image', 'text'],
      messages: [{ role: 'user', content: options.prompt }],
      stream: false,
    }),
    signal: options.signal,
  }, 'essential')
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Image generation failed (${response.status})`)
  }
  const body = await response.json().catch(() => null) as any
  const message = body?.choices?.[0]?.message
  const candidates: unknown[] = [
    ...(Array.isArray(message?.images) ? message.images : []),
    ...(Array.isArray(message?.content) ? message.content : []),
  ]
  for (const candidate of candidates) {
    const image = imageFromChatItem(candidate)
    if (image) return image
  }
  throw new Error('Image generation returned no image')
}

async function generateThroughImagesEndpoint(base: string, options: GenerateImageOptions): Promise<MessageImage> {
  const payload: Record<string, unknown> = { model: options.model, prompt: options.prompt, n: 1 }
  if (options.size) payload.size = options.size
  const response = await fetchWithBudget(options.budget, `${base}/images/generations`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${options.connection.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: options.signal,
  }, 'essential')
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Image generation failed (${response.status})`)
  }
  const body = await response.json().catch(() => null) as any
  const item = body?.data?.[0]
  if (typeof item?.b64_json === 'string') {
    const bytes = base64ToBytes(item.b64_json)
    if (!bytes) throw new Error('Image generation returned invalid image data')
    return imageFromBytes(bytes)
  }
  if (typeof item?.url === 'string' && item.url) {
    const imageUrl = String(item.url)
    let bytes: Uint8Array
    if (imageUrl.startsWith('data:')) {
      const decoded = base64ToBytes(imageUrl)
      if (!decoded) throw new Error('Image generation returned invalid image data')
      bytes = decoded
    } else {
      const fetched = await fetchWithBudget(options.budget, imageUrl, { method: 'GET', redirect: 'manual', signal: options.signal }, 'essential')
      if (!fetched.ok) {
        await fetched.body?.cancel().catch(() => {})
        throw new Error(`Image generation image download failed (${fetched.status})`)
      }
      bytes = new Uint8Array(await fetched.arrayBuffer())
    }
    return imageFromBytes(bytes)
  }
  throw new Error('Image generation returned no image')
}

interface ChatImageItem {
  type?: unknown
  image_url?: string | { url?: string }
  url?: string
  data?: string
  mimeType?: string
  b64_json?: string
}

function imageFromChatItem(value: unknown): MessageImage | null {
  if (typeof value === 'string') return imageFromDataUrl(value)
  if (!value || typeof value !== 'object') return null
  const item = value as ChatImageItem
  if (item.type === 'text') return null
  const source = item.image_url
  const url = typeof source === 'string' ? source : source?.url ?? item.url
  if (typeof url === 'string') {
    const byUrl = imageFromDataUrl(url)
    if (byUrl) return byUrl
  }
  if (typeof item.data === 'string' && typeof item.mimeType === 'string') {
    const bytes = base64ToBytes(item.data)
    if (bytes) return imageFromBytes(bytes, item.mimeType)
  }
  if (typeof item.b64_json === 'string') {
    const bytes = base64ToBytes(item.b64_json)
    if (bytes) return imageFromBytes(bytes)
  }
  return null
}

function imageFromDataUrl(value: string): MessageImage | null {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(String(value || '').trim())
  if (!match) return null
  const bytes = base64ToBytes(match[2] || '')
  if (!bytes) return null
  return imageFromBytes(bytes, match[1])
}

function imageFromBytes(bytes: Uint8Array, declared?: string): MessageImage {
  if (!bytes.length) throw new Error('Image generation returned empty image data')
  if (bytes.length > IMAGE_GENERATION_MAX_BYTES) {
    throw new Error(`The generated image is larger than the ${IMAGE_GENERATION_MAX_BYTES}-byte limit`)
  }
  const mediaType = sniffImageType(bytes)
  if (!mediaType || !imageMimeAllowed(mediaType)) {
    const kind = declared ? ` (${declared})` : ''
    throw new Error(`Image generation returned data that is not a supported image${kind}`)
  }
  return { media_type: mediaType, data: bytesToBase64(bytes) }
}
