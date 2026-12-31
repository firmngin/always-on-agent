/**
 * Attachments the owner uploaded with a turn: images (sent to a vision model as
 * image blocks) and files (text inlined into the prompt, bounded, with any cut
 * stated so the model can continue with the attachment tools).
 *
 * The bytes live in this workspace's own chat storage as `file:<id>` objects
 * (the same store `/v1/chat-storage` serves), and the claim names them by id:
 * `claim.message.attachments = [{ id, name?, media_type?, size? }]`. Nothing is
 * fetched from Firmngin: the runtime already owns the bucket/directory.
 *
 * Text is decided by CONTENT, not by extension or declared type: a valid UTF-8
 * prefix with no NUL and practically no other control characters (or a UTF-16
 * BOM) is text whatever it is called; a PDF or a real binary is not. A declared
 * text type with a few invalid bytes (a Latin-1 CSV) is still decoded as today.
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
  /** Text files and notes appended to the user prompt, bounded. */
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

export const MAX_ATTACHMENTS = 20
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024
export const MAX_IMAGE_TOTAL_BYTES = 16 * 1024 * 1024
/** Inline budget per message, shared fairly across text files (water-filling). */
export const MAX_TEXT_FILE_CHARS = 20_000
export const MAX_TEXT_MESSAGE_CHARS = 60_000
/**
 * Bytes read from one text attachment for inline resolution. Plenty for the
 * per-file character budget (at most 4 UTF-8 bytes per character); a larger
 * file contributes its beginning rather than being dropped.
 */
export const MAX_TEXT_SOURCE_BYTES = 256 * 1024
/** How much of a file is inspected to decide whether its content is text. */
const SNIFF_BYTES = 64 * 1024

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const TEXT_TYPES = new Set([
  'application/json', 'application/x-ndjson', 'application/xml', 'application/csv',
  'application/x-yaml', 'application/yaml', 'application/javascript', 'application/x-sh',
])
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] // %PDF-

export type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be'

export interface ResolveAttachmentOptions {
  /**
   * Whether this turn really offers the attachment tools. A manager turn is
   * tool-less, so its cut notices must not tell the model to call tools it lacks.
   */
  continueWithTools?: boolean
}

export function isAttachmentId(value: string): boolean {
  return UUID_SHAPE.test(String(value || '').trim())
}

/** The name as one safe line of text: control characters and newlines cannot forge a header. */
export function safeAttachmentName(raw: unknown): string {
  const text = String(raw ?? 'file')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return (text || 'file').slice(0, 200)
}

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

/** True for a PDF's `%PDF-` header: PDFs start as ASCII and must not be mistaken for text. */
export function isPdfBytes(bytes: Uint8Array): boolean {
  if (bytes.length < PDF_MAGIC.length) return false
  return PDF_MAGIC.every((byte, index) => bytes[index] === byte)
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

function declaredTextType(mediaType: string): boolean {
  if (!mediaType) return false
  return mediaType.startsWith('text/') || TEXT_TYPES.has(mediaType)
}

/** UTF-16 BOM, or null. Checked before UTF-8: a UTF-16 BOM is not valid UTF-8 text. */
function utf16BomEncoding(bytes: Uint8Array): TextEncoding | null {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  return null
}

/**
 * Trims bytes left incomplete at the end of a sampled/capped prefix, so cutting
 * a multibyte character at the edge is never read as invalid UTF-8 or a U+FFFD.
 */
function trimIncompleteUtf8(bytes: Uint8Array): Uint8Array {
  if (!bytes.length) return bytes
  let index = bytes.length - 1
  let continuations = 0
  while (index >= 0 && continuations < 3 && (bytes[index] & 0xc0) === 0x80) {
    index--
    continuations++
  }
  if (index < 0) return bytes.subarray(0, 0)
  const lead = bytes[index]
  const needed = lead <= 0x7f ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 0
  if (needed > 0 && bytes.length - index < needed) return bytes.subarray(0, index)
  return bytes
}

/** Trims an odd trailing UTF-16 code unit when the prefix was cut mid-character. */
function trimIncompleteUtf16(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 2) return bytes.subarray(0, 0)
  const body = bytes.length % 2 === 0 ? bytes.length : bytes.length - 1
  return bytes.subarray(0, body)
}

/**
 * Control-character test on a decoded text sample: NUL is never text, and the
 * allowed whitespace/escape controls are tab, LF, CR, FF and ESC. A stray other
 * control is tolerated only at a practical-zero rate (one per thousand chars).
 */
function looksLikeTextSample(text: string): boolean {
  if (!text.length) return true
  let disallowed = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code === 0) return false
    if (code < 0x20) {
      if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c || code === 0x1b) continue
      disallowed++
    } else if (code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      disallowed++
    }
  }
  return disallowed <= Math.max(1, Math.floor(text.length / 1000))
}

/**
 * Decides whether bytes are text by content. `prefixTruncated` says the input
 * was a sampled/capped prefix, so a multibyte character may be cut at its edge.
 */
export function probeTextEncoding(
  bytes: Uint8Array,
  declaredMediaType = '',
  prefixTruncated = false,
): TextEncoding | null {
  if (!bytes.length) return null
  if (isPdfBytes(bytes)) return null
  const declared = String(declaredMediaType || '').trim().toLowerCase()
  const bom = utf16BomEncoding(bytes)
  if (bom) {
    const sample = prefixTruncated ? trimIncompleteUtf16(bytes) : bytes
    if (sample.length < 2) return null
    try {
      const text = new TextDecoder(bom, { fatal: true, ignoreBOM: true }).decode(sample)
      return looksLikeTextSample(text) ? bom : null
    } catch {
      if (!declaredTextType(declared)) return null
      const text = new TextDecoder(bom, { fatal: false, ignoreBOM: true }).decode(sample)
      return looksLikeTextSample(text) ? bom : null
    }
  }
  const sample = prefixTruncated ? trimIncompleteUtf8(bytes) : bytes
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(sample)
    return looksLikeTextSample(text) ? 'utf-8' : null
  } catch {
    // A declared text type with a few invalid bytes (Latin-1 CSV) stays readable as
    // it is today; anything else invalid is a binary.
    if (!declaredTextType(declared)) return null
    const text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(sample)
    return looksLikeTextSample(text) ? 'utf-8' : null
  }
}

/** Decodes text bytes with the encoding probe selected, trimming a cut edge. */
export function decodeTextBytes(bytes: Uint8Array, encoding: TextEncoding, prefixTruncated = false): string {
  const source = encoding === 'utf-8'
    ? (prefixTruncated ? trimIncompleteUtf8(bytes) : bytes)
    : (prefixTruncated ? trimIncompleteUtf16(bytes) : bytes)
  return new TextDecoder(encoding, { fatal: false, ignoreBOM: false }).decode(source)
}

/** Cuts text at `maxChars` without splitting a surrogate pair. */
export function cutTextAt(text: string, maxChars: number): string {
  const max = Math.max(0, Math.floor(maxChars))
  if (text.length <= max) return text
  if (max > 0) {
    const last = text.charCodeAt(max - 1)
    if (last >= 0xd800 && last <= 0xdbff) return text.slice(0, max - 1)
  }
  return text.slice(0, max)
}

/** Splits `room` characters over `lengths`: short files keep all they have. */
function allocateShares(lengths: number[], room: number): number[] {
  const shares = lengths.map(() => 0)
  let pending = lengths.map((_length, index) => index)
  let left = Math.max(0, room)
  while (pending.length) {
    const share = Math.floor(left / pending.length)
    const fits = pending.filter((index) => lengths[index] <= share)
    if (!fits.length) {
      for (const index of pending) shares[index] = Math.max(0, share)
      break
    }
    for (const index of fits) {
      shares[index] = lengths[index]
      left -= lengths[index]
    }
    pending = pending.filter((index) => !fits.includes(index))
  }
  return shares
}

type TextEntry = {
  kind: 'text'
  name: string
  id: string
  content: string
  /** Total characters when known (bytes were not clipped), else undefined. */
  totalChars?: number
  totalBytes: number
  /** True when the source was clipped by the byte bound or the file has more chars. */
  more: boolean
}
type NoteEntry = { kind: 'note'; text: string }
type Entry = TextEntry | NoteEntry

function cutNotice(entry: TextEntry, shownChars: number, continueWithTools: boolean): string {
  const total = entry.totalChars !== undefined ? ` of ${entry.totalChars}` : ''
  const bytes = entry.totalBytes > 0 ? ` (${entry.totalBytes} bytes)` : ''
  const next = continueWithTools
    ? ' Use search_attachment to find text, then read_attachment (pass its next_offset as offset) for more.'
    : ''
  return `[File "${entry.name}": showing the first ${shownChars}${total} characters${bytes}; the rest was not included.${next}]`
}

/**
 * Loads the turn's attachments from chat storage one at a time. Images become
 * vision blocks (magic-byte checked, 4 MiB each, at most 16 MiB of image bytes
 * per message); text files are inlined by content, sharing 60,000 characters
 * across smaller files first (20,000 per file), with every cut stated in the
 * text. Anything else, missing, or oversize becomes a note the model reads
 * instead of the turn failing.
 */
export async function resolveAttachments(
  bucket: ChatFileBucket | null | undefined,
  prefix: string,
  attachments: ClaimAttachment[] | undefined,
  options: ResolveAttachmentOptions = {},
): Promise<ResolvedAttachments> {
  const continueWithTools = options.continueWithTools !== false
  const images: MessageImage[] = []
  const entries: Entry[] = []
  const list = Array.isArray(attachments) ? attachments.slice(0, MAX_ATTACHMENTS) : []
  if (Array.isArray(attachments) && attachments.length > MAX_ATTACHMENTS) {
    entries.push({ kind: 'note', text: `[${attachments.length - MAX_ATTACHMENTS} more attachment(s) were ignored: at most ${MAX_ATTACHMENTS} per message]` })
  }
  let imageBytes = 0
  for (const attachment of list) {
    try {
      const id = String(attachment?.id || '').trim()
      const name = safeAttachmentName(attachment?.name || 'file')
      const declared = String(attachment?.media_type || '').trim().toLowerCase()
      if (!UUID_SHAPE.test(id)) {
        entries.push({ kind: 'note', text: `[Attachment "${name}" was ignored: invalid file id]` })
        continue
      }
      if (!bucket) {
        entries.push({ kind: 'note', text: `[Attachment "${name}" was not loaded: chat storage is unavailable]` })
        continue
      }
      let bytes: Uint8Array
      try {
        const object = await bucket.get(`${prefix}file:${id}`)
        if (!object) {
          entries.push({ kind: 'note', text: `[Attachment "${name}" was not found in chat storage]` })
          continue
        }
        bytes = new Uint8Array(await object.arrayBuffer())
      } catch {
        entries.push({ kind: 'note', text: `[Attachment "${name}" could not be read from chat storage]` })
        continue
      }
      const sniffed = sniffImageType(bytes)
      const mediaType = sniffed || (declared.startsWith('image/') ? declared : '')
      if (mediaType && IMAGE_TYPES.has(mediaType)) {
        if (bytes.length > MAX_IMAGE_BYTES) {
          entries.push({ kind: 'note', text: `[Image "${name}" (${bytes.length} bytes) is larger than the ${MAX_IMAGE_BYTES}-byte image limit and was not attached]` })
          continue
        }
        if (imageBytes + bytes.length > MAX_IMAGE_TOTAL_BYTES) {
          entries.push({ kind: 'note', text: `[Image "${name}" (${bytes.length} bytes) was not attached: images in one message may total at most ${MAX_IMAGE_TOTAL_BYTES} bytes]` })
          continue
        }
        imageBytes += bytes.length
        images.push({ media_type: mediaType, data: bytesToBase64(bytes) })
        continue
      }
      if (isPdfBytes(bytes)) {
        entries.push({ kind: 'note', text: `[Attachment "${name}" (application/pdf, ${bytes.length} bytes) is a PDF document and was not included as text]` })
        continue
      }
      const moreBytes = bytes.length > MAX_TEXT_SOURCE_BYTES
      const source = moreBytes ? bytes.subarray(0, MAX_TEXT_SOURCE_BYTES) : bytes
      const sampleTruncated = bytes.length > SNIFF_BYTES
      const sample = sampleTruncated ? bytes.subarray(0, SNIFF_BYTES) : bytes
      const encoding = probeTextEncoding(sample, declared, sampleTruncated)
      if (!encoding) {
        entries.push({ kind: 'note', text: `[Attachment "${name}" (${declared || 'unknown type'}, ${bytes.length} bytes) is not an image or readable text file and was not included]` })
        continue
      }
      const decoded = decodeTextBytes(source, encoding, moreBytes)
      const moreChars = decoded.length > MAX_TEXT_FILE_CHARS
      const content = cutTextAt(decoded, MAX_TEXT_FILE_CHARS)
      entries.push({
        kind: 'text',
        name,
        id,
        content,
        ...(!moreBytes ? { totalChars: decoded.length } : {}),
        totalBytes: bytes.length,
        more: moreBytes || moreChars,
      })
    } catch {
      // One attachment can never cost the others or the turn.
      const name = safeAttachmentName(attachment?.name || 'file')
      entries.push({ kind: 'note', text: `[Attachment "${name}" could not be processed and was not included]` })
    }
  }
  const textEntries = entries.filter((entry): entry is TextEntry => entry.kind === 'text')
  const shares = allocateShares(textEntries.map((entry) => entry.content.length), MAX_TEXT_MESSAGE_CHARS)
  let textIndex = 0
  const notes: string[] = []
  for (const entry of entries) {
    if (entry.kind === 'note') {
      notes.push(entry.text)
      continue
    }
    const share = shares[textIndex++] ?? 0
    const shown = cutTextAt(entry.content, share)
    const cut = shown.length < entry.content.length || entry.more
    const body = cut ? `${shown}\n${cutNotice(entry, shown.length, continueWithTools)}` : shown
    notes.push(`--- Attached file: ${entry.name} ---\n${body}`)
  }
  return { images, text: notes.join('\n\n') }
}
