/**
 * Attachments the owner uploaded with a turn: images (sent to a vision model as
 * image blocks) and files (small text files inlined into the prompt).
 *
 * The bytes live in this workspace's own chat storage as `file:<id>` objects
 * (the same store `/v1/chat-storage` serves), and the claim names them by id:
 * `claim.message.attachments = [{ id, name?, media_type?, size? }]`. Nothing is
 * fetched from Firmngin: the runtime already owns the bucket/directory.
 *
 * Every failure degrades to a note the model reads instead of failing the turn:
 * a missing file or an unreadable type costs the attachment, not the answer.
 */

/** One attachment as the claim names it. `id` is the chat-storage file id (a uuid). */
export interface ClaimAttachment {
  id: string
  name?: string
  media_type?: string
  size?: number
}

/** An image ready for a provider request: base64 bytes and their media type. */
export interface MessageImage {
  media_type: string
  data: string
}

export interface ResolvedAttachments {
  images: MessageImage[]
  /** Text files appended to the user prompt, bounded. */
  text: string
}

/** The bucket surface attachment resolution needs (`CHAT_FILES`). */
export interface ChatFileBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>
}

/** The bucket surface image delivery needs (`CHAT_FILES`). */
export interface ChatFileWriter extends ChatFileBucket {
  put(key: string, value: Uint8Array): Promise<unknown>
}

export const MAX_ATTACHMENTS = 4
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024
export const MAX_TEXT_FILE_BYTES = 256 * 1024
export const MAX_TEXT_FILE_CHARS = 20_000

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const TEXT_TYPES = new Set([
  'application/json', 'application/x-ndjson', 'application/xml', 'application/csv',
  'application/x-yaml', 'application/yaml',
])
const TEXT_EXTENSIONS = ['.txt', '.md', '.markdown', '.csv', '.json', '.log', '.yaml', '.yml', '.xml', '.tsv', '.ini', '.conf']

export function imageMimeAllowed(mediaType: string): boolean {
  return IMAGE_TYPES.has(String(mediaType || '').trim().toLowerCase())
}

/** The image type the bytes really are, or null: a declared type is never trusted over this. */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return null
}

/** Standard base64 of arbitrary bytes, chunked so a large image never overflows the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

/** Decoded base64 (whitespace tolerated, data-URL prefix stripped), or null when invalid. */
export function base64ToBytes(input: string): Uint8Array | null {
  let value = String(input || '').trim()
  const comma = value.startsWith('data:') ? value.indexOf(',') : -1
  if (comma >= 0) value = value.slice(comma + 1)
  value = value.replace(/\s+/g, '')
  if (!value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null
  try {
    const binary = atob(value)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
    return bytes
  } catch {
    return null
  }
}

function textLike(attachment: ClaimAttachment, mediaType: string): boolean {
  if (mediaType.startsWith('text/') || TEXT_TYPES.has(mediaType)) return true
  const name = String(attachment.name || '').toLowerCase()
  return TEXT_EXTENSIONS.some((extension) => name.endsWith(extension))
}

/**
 * Loads the turn's attachments from chat storage. Images become vision blocks
 * (magic-byte checked, 4 MiB each, at most 4); small text files are inlined;
 * anything else is noted so the model knows the owner attached something it
 * cannot see, instead of silently ignoring it.
 */
export async function resolveAttachments(
  bucket: ChatFileBucket | null | undefined,
  prefix: string,
  attachments: ClaimAttachment[] | undefined,
): Promise<ResolvedAttachments> {
  const images: MessageImage[] = []
  const notes: string[] = []
  const list = Array.isArray(attachments) ? attachments.slice(0, MAX_ATTACHMENTS) : []
  if (Array.isArray(attachments) && attachments.length > MAX_ATTACHMENTS) {
    notes.push(`[${attachments.length - MAX_ATTACHMENTS} more attachment(s) were ignored: at most ${MAX_ATTACHMENTS} per message]`)
  }
  for (const attachment of list) {
    const id = String(attachment?.id || '').trim()
    const name = String(attachment?.name || 'file').slice(0, 200)
    const declared = String(attachment?.media_type || '').trim().toLowerCase()
    if (!UUID_SHAPE.test(id)) {
      notes.push(`[Attachment "${name}" was ignored: invalid file id]`)
      continue
    }
    if (!bucket) {
      notes.push(`[Attachment "${name}" was not loaded: chat storage is unavailable]`)
      continue
    }
    let bytes: Uint8Array
    try {
      const object = await bucket.get(`${prefix}file:${id}`)
      if (!object) {
        notes.push(`[Attachment "${name}" was not found in chat storage]`)
        continue
      }
      bytes = new Uint8Array(await object.arrayBuffer())
    } catch {
      notes.push(`[Attachment "${name}" could not be read from chat storage]`)
      continue
    }
    const sniffed = sniffImageType(bytes)
    const mediaType = sniffed || (declared.startsWith('image/') ? declared : '')
    if (mediaType && IMAGE_TYPES.has(mediaType)) {
      if (bytes.length > MAX_IMAGE_BYTES) {
        notes.push(`[Image "${name}" (${bytes.length} bytes) is larger than the ${MAX_IMAGE_BYTES}-byte image limit and was not attached]`)
        continue
      }
      if (images.length >= MAX_ATTACHMENTS) {
        notes.push(`[Image "${name}" was ignored: at most ${MAX_ATTACHMENTS} images per message]`)
        continue
      }
      images.push({ media_type: mediaType, data: bytesToBase64(bytes) })
      continue
    }
    if (textLike(attachment, declared)) {
      if (bytes.length > MAX_TEXT_FILE_BYTES) {
        notes.push(`[File "${name}" (${bytes.length} bytes) is larger than the ${MAX_TEXT_FILE_BYTES}-byte text-file limit and was not included]`)
        continue
      }
      const content = new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(bytes).slice(0, MAX_TEXT_FILE_CHARS)
      notes.push(`--- Attached file: ${name} ---\n${content}`)
      continue
    }
    notes.push(`[Attachment "${name}" (${declared || 'unknown type'}, ${bytes.length} bytes) is not an image or readable text file and was not included]`)
  }
  return { images, text: notes.join('\n\n') }
}
