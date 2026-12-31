/**
 * One read window of a UTF-8 text file, shared by both hosts' `read_file`
 * (`runtime/agent-files.ts` on R2, `channel/files-tools.ts` on disk).
 *
 * A window is bounded by whole lines that fit under `maxBytes`: `returned_lines`
 * counts only the lines in `content`, `truncated` says more of the file was left
 * out, and `next_offset` is where the next page starts (null at end of file). A
 * first line too large for the bound is returned as its cut head with
 * `line_truncated: true` and `returned_lines: 1`, so paging always advances.
 *
 * Byte counting is linear in the text's length and never splits a UTF-8
 * character or a surrogate pair: an unpaired surrogate counts as the 3 bytes
 * its replacement character takes.
 */

export interface ReadFileWindowInput {
  lines: string[]
  offset?: unknown
  limit?: unknown
  defaultLines: number
  maxLines: number
  maxBytes: number
}

export interface ReadFileWindowResult {
  offset: number
  content: string
  returned_lines: number
  truncated: boolean
  next_offset: number | null
  line_truncated?: true
}

/** UTF-8 bytes of a JS string without allocating a TextEncoder. */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code <= 0x7f) bytes += 1
    else if (code <= 0x7ff) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index++
      } else bytes += 3
    } else bytes += 3
  }
  return bytes
}

/** The longest prefix of `text` whose UTF-8 length fits in `maxBytes`, on a character boundary. */
export function cutUtf8Prefix(text: string, maxBytes: number): string {
  if (!(maxBytes > 0)) return ''
  let bytes = 0
  let end = 0
  while (end < text.length) {
    const code = text.charCodeAt(end)
    let width: number
    let units = 1
    if (code <= 0x7f) width = 1
    else if (code <= 0x7ff) width = 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = end + 1 < text.length ? text.charCodeAt(end + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        width = 4
        units = 2
      } else width = 3
    } else width = 3
    if (bytes + width > maxBytes) break
    bytes += width
    end += units
  }
  return text.slice(0, end)
}

/** Resolves one read_file window: whole lines that fit, or a cut head of the first oversized line. */
export function readFileWindow(input: ReadFileWindowInput): ReadFileWindowResult {
  const offset = typeof input.offset === 'number' && Number.isInteger(input.offset) && input.offset >= 1
    ? input.offset
    : 1
  const rawLimit = typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit >= 1
    ? input.limit
    : input.defaultLines
  const limit = Math.min(rawLimit, input.maxLines)
  const start = offset - 1
  const slice = input.lines.slice(start, start + limit)

  let used = 0
  let count = 0
  for (let index = 0; index < slice.length; index++) {
    const lineBytes = utf8ByteLength(slice[index])
    const separator = count === 0 ? 0 : 1
    if (used + separator + lineBytes > input.maxBytes) break
    used += separator + lineBytes
    count++
  }

  if (count === 0 && slice.length > 0) {
    // The first line alone exceeds the byte bound: return its cut head and say so.
    return {
      offset,
      content: cutUtf8Prefix(slice[0], input.maxBytes),
      returned_lines: 1,
      truncated: true,
      next_offset: offset < input.lines.length ? offset + 1 : null,
      line_truncated: true,
    }
  }

  const content = slice.slice(0, count).join('\n')
  const moreLines = start + slice.length < input.lines.length
  return {
    offset,
    content,
    returned_lines: count,
    truncated: count < slice.length || moreLines,
    next_offset: start + count < input.lines.length ? offset + count : null,
  }
}
