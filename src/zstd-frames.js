/**
 * Multi-frame zstd decoding for DSH session logs.
 *
 * DSH appends one independent zstd frame to `session.v*.jsonl.zstd` on every
 * flush, so a log is a long concatenation of frames. `zstdDecompressSync` stops
 * after the first frame: a 1.7 MB log yields its first 245 bytes and history
 * scans miss almost every event.
 *
 * The decoder needs frame boundaries, and it must not be fooled:
 *
 * 1. Scanning for the 4-byte magic alone is wrong — compressed payloads can
 *    contain the same four bytes by chance (a "fake magic").
 * 2. Node does not fail on a truncated frame on every version: some return the
 *    prefix decoded so far, so a wrong cut can look like a success.
 *
 * Strategy, most exact first:
 *
 * - **Frame walk.** A zstd frame is self-delimiting (RFC 8878): the frame
 *   header gives the dictionary id and content size, and 3-byte block headers
 *   give every block length up to the last block. Walking that structure is
 *   O(frames), cannot be distracted by fake magic, and also tells a truncated
 *   tail from a complete frame. Each slice is then decompressed on its own and
 *   checked against the declared content size.
 * - **Boundary discrimination (fallback).** When the structure cannot be
 *   walked (reserved bit or block type set, or the walk disagrees with the
 *   decoder), fall back to comparing two decodes: "frame start → candidate
 *   cut" against "frame start → end of file". A frame is self-delimiting, so
 *   the second decode stops at the real frame end; the cut is a true boundary
 *   only if both outputs are byte-identical. This discriminator is borrowed
 *   from the MIT-licensed `dsh-token-metrics` (see THIRD_PARTY_NOTICES.md) and
 *   re-implemented per frame here.
 * - **Truncated tail.** A last frame that runs past the end of the buffer is
 *   decoded as far as Node allows. Node does not fail on a cut frame: it
 *   returns the bytes decoded so far, which end inside a line. A torn line is
 *   no record, so only the output up to its last line break is kept (nothing
 *   at all when no whole line came out) and a warning is recorded. The caller
 *   re-reads the file once it grows.
 */

import { zstdDecompressSync } from 'node:zlib'

export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const SKIPPABLE_MIN = 0x184d2a50
const SKIPPABLE_MAX = 0x184d2a5f
const MAX_BLOCKS = 1 << 24
/** Warnings are diagnostics, not a log of every damaged byte. */
const WARNING_LIMIT = 50

function isMagicAt(raw, at) {
  return at + 4 <= raw.length && raw[at] === 0x28 && raw[at + 1] === 0xb5 && raw[at + 2] === 0x2f && raw[at + 3] === 0xfd
}

function isSkippableAt(raw, at) {
  if (at + 8 > raw.length) return false
  const value = raw.readUInt32LE(at)
  return value >= SKIPPABLE_MIN && value <= SKIPPABLE_MAX
}

function safeDecode(decode, input) {
  try {
    return decode(input)
  } catch {
    return undefined
  }
}

/**
 * `buffer` up to and including its last line break — the whole records of a
 * JSONL stream. Empty when the buffer holds no complete line.
 */
export function completeLinesOf(buffer) {
  const end = buffer.lastIndexOf(0x0a)
  return end === -1 ? Buffer.alloc(0) : buffer.subarray(0, end + 1)
}

function defaultDecompress(input) {
  return zstdDecompressSync(input)
}

/**
 * Walk one frame's structure from `start`.
 *
 * @returns {{ state: 'ok', end: number, contentSize: number|null }
 *           | { state: 'truncated' }
 *           | { state: 'invalid' }}
 */
export function walkFrame(raw, start) {
  const len = raw.length
  if (start + 5 > len) return { state: 'truncated' }
  if (!isMagicAt(raw, start)) return { state: 'invalid' }
  const descriptor = raw[start + 4]
  const fcsFlag = descriptor >> 6
  const singleSegment = (descriptor >> 5) & 1
  const reserved = (descriptor >> 3) & 1
  const checksum = (descriptor >> 2) & 1
  const dictFlag = descriptor & 3
  if (reserved === 1) return { state: 'invalid' }
  let cursor = start + 5
  if (!singleSegment) cursor += 1 // Window_Descriptor
  cursor += [0, 1, 2, 4][dictFlag]
  const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
  if (cursor + fcsSize > len) return { state: 'truncated' }
  let contentSize = null
  if (fcsSize > 0) {
    contentSize = 0
    for (let index = 0; index < fcsSize; index += 1) contentSize += raw[cursor + index] * 2 ** (8 * index)
    if (fcsSize === 2) contentSize += 256 // RFC 8878: only the 2-byte form carries the +256 offset
  }
  cursor += fcsSize

  let last = false
  for (let blocks = 0; !last; blocks += 1) {
    if (blocks > MAX_BLOCKS || cursor + 3 > len) return { state: 'truncated' }
    const header = raw[cursor] | (raw[cursor + 1] << 8) | (raw[cursor + 2] << 16)
    last = (header & 1) === 1
    const type = (header >> 1) & 3
    const size = header >> 3
    if (type === 3) return { state: 'invalid' }
    cursor += 3 + (type === 1 ? 1 : size)
    if (cursor > len) return { state: 'truncated' }
  }
  if (checksum) cursor += 4
  if (cursor > len) return { state: 'truncated' }
  return { state: 'ok', end: cursor, contentSize }
}

/**
 * Boundary discriminator: find where the frame starting at `start` ends by
 * comparing a candidate cut with the decode-to-end of the same start.
 */
export function discriminateFrameEnd(raw, start, decompress) {
  const decode = typeof decompress === 'function' ? decompress : defaultDecompress
  const full = safeDecode(decode, raw.subarray(start))
  for (let cut = raw.indexOf(ZSTD_MAGIC, start + 4); cut !== -1; cut = raw.indexOf(ZSTD_MAGIC, cut + 4)) {
    const part = safeDecode(decode, raw.subarray(start, cut))
    if (part === undefined) continue
    if (full === undefined) {
      // Decode-to-end failed (tail garbage or damage), so equality cannot
      // verify the cut: accept the first decodable one to keep earlier frames.
      return { output: part, end: cut, verified: false }
    }
    if (part.length === full.length && part.equals(full)) return { output: full, end: cut, verified: true }
  }
  return { output: full, end: null, verified: false }
}

/**
 * Decode every frame of `raw`.
 *
 * @param {Buffer} raw concatenated zstd frames
 * @param {(input: Buffer) => Buffer} [decompress] injectable decoder (tests)
 * @returns {Buffer} all frames concatenated
 */
export function decompressZstdFrames(raw, decompress) {
  return inspectZstdFrames(raw, decompress).buffer
}

/**
 * Decode every frame and report how it went.
 *
 * @returns {{ buffer: Buffer, frames: number, warnings: string[], truncated: boolean }}
 */
export function inspectZstdFrames(raw, decompress) {
  const decode = typeof decompress === 'function' ? decompress : defaultDecompress
  const input = Buffer.isBuffer(raw) ? raw : Buffer.from(raw ?? [])
  const parts = []
  const warnings = []
  const note = message => {
    if (warnings.length < WARNING_LIMIT) warnings.push(message)
  }
  let cursor = 0
  let frames = 0
  let truncated = false

  while (cursor < input.length) {
    if (isSkippableAt(input, cursor)) {
      const end = cursor + 8 + input.readUInt32LE(cursor + 4)
      if (end > input.length) {
        truncated = true
        note('truncated-skippable-frame')
        break
      }
      cursor = end
      continue
    }
    if (!isMagicAt(input, cursor)) {
      const next = input.indexOf(ZSTD_MAGIC, cursor)
      if (next === -1) {
        if (cursor > 0) {
          // Trailing bytes after the last frame: nothing more to decode.
          note(`trailing-bytes:${input.length - cursor}`)
          break
        }
        // Not a frame stream at all: let the decoder try the whole buffer.
        const whole = safeDecode(decode, input)
        if (whole !== undefined && whole.length > 0) {
          parts.push(whole)
          frames += 1
        } else {
          note('no-zstd-frame')
        }
        break
      }
      note(`skipped-bytes:${next - cursor}`)
      cursor = next
      continue
    }

    const walk = walkFrame(input, cursor)
    if (walk.state === 'truncated') {
      // The last frame runs past the end of the buffer (a log read while it is
      // being flushed). Keep the whole lines the decoder still produced and
      // drop the torn one it stopped in: a partial line is not a record, and
      // importing it would put a truncated JSON object into the stream.
      const tail = safeDecode(decode, input.subarray(cursor))
      frames += 1
      truncated = true
      if (tail === undefined) note('truncated-tail-frame:undecodable')
      else {
        const kept = completeLinesOf(tail)
        if (kept.length > 0) parts.push(kept)
        note(`truncated-tail-frame:${kept.length}bytes`)
      }
      break
    }

    // Preferred path: trust the structure walk once the decoder agrees with it
    // (the slice decodes and matches the declared content size).
    let output
    let end = null
    let problem = null
    if (walk.state === 'ok') {
      output = safeDecode(decode, input.subarray(cursor, walk.end))
      if (output !== undefined && (walk.contentSize === null || output.length === walk.contentSize)) end = walk.end
      else problem = `frame-walk-mismatch:${frames}`
    } else {
      problem = `frame-structure-invalid:${frames}`
    }
    if (end === null) {
      // Fallback: byte equality decides where this frame ends.
      note(problem)
      const found = discriminateFrameEnd(input, cursor, decode)
      output = found.output
      const next = input.indexOf(ZSTD_MAGIC, cursor + 4)
      if (output === undefined) {
        frames += 1
        if (next === -1) {
          truncated = true
          note('truncated-tail-frame:undecodable')
          break
        }
        // Undecodable and unbounded: drop this frame and resume at the next magic.
        note(`undecodable-frame:${frames - 1}`)
        cursor = next
        continue
      }
      if (found.end === null) {
        // Decoded, and no later frame bounds it: this was the last frame.
        frames += 1
        parts.push(output)
        if (!found.verified) note(`unverified-frame-end:${frames - 1}`)
        break
      }
      end = found.end
      if (!found.verified) note(`unverified-frame-end:${frames}`)
    }
    parts.push(output)
    frames += 1
    cursor = end
  }

  return { buffer: Buffer.concat(parts), frames, warnings, truncated }
}

export default decompressZstdFrames
