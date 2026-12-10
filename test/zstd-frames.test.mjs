/**
 * Multi-frame zstd decoding of session logs.
 */

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { completeLinesOf, decompressZstdFrames, discriminateFrameEnd, inspectZstdFrames, walkFrame, ZSTD_MAGIC } from '../src/zstd-frames.js'
import { FIXTURES, otherEvent, sessionHeader, toLines } from './helpers.mjs'

const enc = text => zstdCompressSync(Buffer.from(text))
const lines = [
  '{"type":"session","version":4}\n',
  '{"type":"user/message","seq":1,"time":1}\n',
  '{"type":"user/message","seq":2,"time":2}\n',
]

/** A valid single-block zstd frame whose RAW block contains the frame magic. */
function fakeMagicFrame() {
  const payload = Buffer.concat([Buffer.from('before '), ZSTD_MAGIC, Buffer.from(' after\n')])
  // magic | descriptor 0x20 (single segment, 1-byte content size) | size |
  // last RAW block header (size << 3 | type 0 << 1 | last 1)
  const header = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x20, payload.length & 0xff, (payload.length << 3) | 1, payload.length >> 5, 0])
  return { frame: Buffer.concat([header, payload]), payload }
}

test('Node itself stops after the first frame — the reason this module exists', () => {
  const raw = Buffer.concat([enc(lines[0]), enc(lines[1]), enc(lines[2])])
  const single = zstdDecompressSync(raw)
  assert.equal(single.toString(), lines[0], 'zstdDecompressSync returns only the first frame')
})

test('single frame, double frame and triple frame inputs decode completely', () => {
  assert.equal(decompressZstdFrames(enc('one')).toString(), 'one')
  const two = inspectZstdFrames(Buffer.concat([enc(lines[0]), enc(lines[1])]))
  assert.equal(two.frames, 2)
  assert.equal(two.buffer.toString(), lines[0] + lines[1])
  assert.deepEqual(two.warnings, [])
  assert.equal(two.truncated, false)
  const three = decompressZstdFrames(Buffer.concat(lines.map(enc)))
  assert.equal(three.toString(), lines.join(''))
  assert.equal(countObjects(three.toString()), 3)
})

function countObjects(text) {
  return text.split('{"type"').length - 1
}

test('many small frames decode in linear time', () => {
  const events = Array.from({ length: 1_500 }, (_, index) => otherEvent({ seq: index, time: 1_700_000_000_000 + index * 1_000 }))
  const all = [sessionHeader({ id: 'session-fixture-many' }), ...events]
  const raw = Buffer.concat(toLines(all).map(enc))
  const started = process.hrtime.bigint()
  const result = inspectZstdFrames(raw)
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  assert.equal(result.frames, all.length)
  assert.equal(result.buffer.toString(), toLines(all).join(''))
  assert.deepEqual(result.warnings, [])
  assert.ok(ms < 2_000, `1500 frames decode quickly (took ${ms.toFixed(0)} ms)`)
})

test('a truncated last frame keeps the complete frames before it and reports a warning', () => {
  const first = enc(lines[0])
  const second = enc(lines[1])
  const third = enc(lines[2])
  // The tiny tail frame is cut inside its compressed block. Node does not
  // fail on it: it returns the torn first line of the frame, which is no
  // record — nothing of that frame is kept.
  const cutTail = inspectZstdFrames(Buffer.concat([first, second, third.subarray(0, third.length - 6)]))
  assert.equal(cutTail.frames, 3)
  assert.equal(cutTail.truncated, true)
  assert.equal(cutTail.buffer.toString(), lines[0] + lines[1], 'the complete frames survive')
  assert.deepEqual(cutTail.warnings, ['truncated-tail-frame:0bytes'])
  // A large multi-block frame cut in half still decoded thousands of whole
  // lines. Those are kept byte-exact; only the line it was cut in is dropped.
  const random = randomBytes(600_000).toString('base64')
  const payload = random.match(/.{1,100}/g).map((chunk, index) => `${chunk} ${index}\n`).join('')
  const big = enc(payload)
  const cutBig = inspectZstdFrames(Buffer.concat([first, big.subarray(0, big.length >> 1)]))
  assert.equal(cutBig.frames, 2)
  assert.equal(cutBig.truncated, true)
  const text = cutBig.buffer.toString()
  assert.ok(text.startsWith(lines[0]), 'the complete frame before the cut survives')
  const kept = text.slice(lines[0].length)
  assert.ok(kept.length > 0, 'the whole lines of the cut frame are kept')
  assert.ok(kept.length < payload.length, '…and not the torn tail')
  assert.ok(payload.startsWith(kept), 'what is kept is a byte-exact prefix of the frame content')
  assert.ok(kept.endsWith('\n'), 'it ends on a line boundary')
  assert.deepEqual(cutBig.warnings, [`truncated-tail-frame:${Buffer.byteLength(kept)}bytes`])
  for (const record of kept.split('\n').filter(record => record !== '')) assert.ok(/^([A-Za-z0-9+/]{100}) \d+$/.test(record), 'every kept line is a complete record')
  // A buffer holding only a frame header decodes to nothing without throwing.
  const headerOnly = inspectZstdFrames(Buffer.concat([ZSTD_MAGIC, Buffer.from([0x20, 0x05])]))
  assert.deepEqual(headerOnly.buffer, Buffer.alloc(0))
  assert.equal(headerOnly.truncated, true)
  // The rule in isolation: whole lines only.
  assert.equal(completeLinesOf(Buffer.from('no line break')).length, 0)
  assert.equal(completeLinesOf(Buffer.from('one\ntwo\nthr')).toString(), 'one\ntwo\n')
  assert.equal(completeLinesOf(Buffer.from('one\n')).toString(), 'one\n')
})

test('fake magic inside a frame does not split it', () => {
  const { frame, payload } = fakeMagicFrame()
  assert.equal(zstdDecompressSync(frame).toString(), payload.toString(), 'the hand-built frame is valid zstd')
  assert.equal(walkFrame(frame, 0).state, 'ok')
  const result = inspectZstdFrames(Buffer.concat([frame, enc(lines[1])]))
  assert.equal(result.frames, 2)
  assert.equal(result.buffer.toString(), payload.toString() + lines[1])
  assert.deepEqual(result.warnings, [])
})

test('the boundary discriminator alone also rejects fake magic', () => {
  const { frame, payload } = fakeMagicFrame()
  const raw = Buffer.concat([frame, enc(lines[1])])
  const found = discriminateFrameEnd(raw, 0)
  assert.equal(found.end, frame.length, 'the true boundary, not the magic inside the payload')
  assert.equal(found.verified, true)
  assert.equal(found.output.toString(), payload.toString())
  // The last frame of a file has no following candidate: it runs to the end.
  const last = discriminateFrameEnd(raw, frame.length)
  assert.equal(last.end, null)
  assert.equal(last.output.toString(), lines[1])
  // Nothing decodable at all.
  assert.equal(discriminateFrameEnd(Buffer.from('garbage'), 0).output, undefined)
})

test('a frame whose structure cannot be walked falls back to byte equality', () => {
  const { frame, payload } = fakeMagicFrame()
  const broken = Buffer.from(frame)
  broken[4] |= 0x08 // reserved bit: the structure walk refuses this header
  assert.equal(walkFrame(broken, 0).state, 'invalid')
  const result = inspectZstdFrames(Buffer.concat([broken, enc(lines[1])]))
  assert.ok(result.warnings.includes('frame-structure-invalid:0'), result.warnings.join(', '))
  assert.equal(countObjects(result.buffer.toString()), 1)
  assert.ok(result.buffer.toString().endsWith(lines[1]), 'the intact frame behind the broken one is still decoded')
})

test('a decode that disagrees with the frame walk triggers the byte-equality fallback', () => {
  // Stand-in for a decoder whose answer for one slice does not match the
  // frame header: equality against the decode-to-end must still deliver every
  // frame exactly once.
  let calls = 0
  const lenient = input => {
    calls += 1
    return zstdDecompressSync(input.subarray(0, Math.max(0, input.length - (calls === 1 ? 4 : 0))))
  }
  const result = inspectZstdFrames(Buffer.concat([enc(lines[0]), enc(lines[1])]), lenient)
  assert.equal(result.frames, 2)
  assert.equal(result.buffer.toString(), lines[0] + lines[1])
  assert.ok(result.warnings.includes('frame-walk-mismatch:0'), result.warnings.join(', '))
  assert.equal(result.truncated, false)
})

test('an undecodable frame in the middle is dropped; the frames after it survive', () => {
  const first = enc(lines[0])
  const middle = enc(lines[1])
  const last = enc(lines[2])
  const picky = input => {
    // Refuse the middle frame and every buffer that starts with it.
    if (input.length >= middle.length && input.subarray(0, middle.length).equals(middle)) throw new Error('corrupted frame')
    return zstdDecompressSync(input)
  }
  const result = inspectZstdFrames(Buffer.concat([first, middle, last]), picky)
  assert.equal(result.buffer.toString(), lines[0] + lines[2])
  assert.ok(result.warnings.some(warning => warning.startsWith('undecodable-frame')), result.warnings.join(', '))
})

test('leading and trailing garbage, skippable frames and non-zstd input', () => {
  const a = enc(lines[0])
  const lead = inspectZstdFrames(Buffer.concat([Buffer.from('junk'), a]))
  assert.equal(lead.buffer.toString(), lines[0])
  assert.deepEqual(lead.warnings, ['skipped-bytes:4'])
  const tail = inspectZstdFrames(Buffer.concat([a, Buffer.from('partial')]))
  assert.equal(tail.frames, 1)
  assert.equal(tail.buffer.toString(), lines[0])
  assert.deepEqual(tail.warnings, ['trailing-bytes:7'])
  // Skippable frame (magic 0x184D2A50–5F): 4-byte magic + 4-byte size + payload.
  const skippable = Buffer.alloc(8 + 3)
  skippable.writeUInt32LE(0x184d2a53, 0)
  skippable.writeUInt32LE(3, 4)
  const withSkippable = inspectZstdFrames(Buffer.concat([a, skippable, enc(lines[1])]))
  assert.equal(withSkippable.frames, 2)
  assert.equal(withSkippable.buffer.toString(), lines[0] + lines[1])
  assert.deepEqual(withSkippable.warnings, [])
  assert.equal(decompressZstdFrames(Buffer.from('plain text, not zstd')).length, 0)
  assert.deepEqual(inspectZstdFrames(Buffer.alloc(0)), { buffer: Buffer.alloc(0), frames: 0, warnings: [], truncated: false })
})

test('the committed fixture decodes to exactly its plain-text twin', () => {
  const plain = readFileSync(join(FIXTURES, 'session-log', 'session.demo.jsonl'), 'utf8')
  const packed = readFileSync(join(FIXTURES, 'session-log', 'session.demo.jsonl.zstd'))
  assert.ok(zstdDecompressSync(packed).length < plain.length, 'the fixture really is multi-frame')
  const result = inspectZstdFrames(packed)
  assert.equal(result.truncated, false)
  assert.deepEqual(result.warnings, [])
  assert.equal(result.frames, 3)
  assert.equal(result.buffer.toString(), plain)
  const parsed = plain.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(parsed[0].type, 'session')
  assert.equal(parsed.filter(event => event.type === 'user/message').length, 3)
})

test('walkFrame reports the declared content size and the frame end', () => {
  const frame = enc(lines[0] + lines[1])
  const info = walkFrame(frame, 0)
  assert.equal(info.state, 'ok')
  assert.equal(info.end, frame.length)
  assert.equal(info.contentSize, (lines[0] + lines[1]).length)
  assert.equal(walkFrame(frame.subarray(0, frame.length - 1), 0).state, 'truncated')
  assert.equal(walkFrame(Buffer.from([1, 2, 3, 4, 5, 6]), 0).state, 'invalid')
  assert.equal(walkFrame(frame.subarray(0, 3), 0).state, 'truncated')
})
