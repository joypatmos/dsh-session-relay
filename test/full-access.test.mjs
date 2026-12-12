/**
 * The read-only host authorization file of the full-access lift:
 * `src/full-access.js` is the whole trust boundary here, so every refusal is
 * pinned together with the valid shape.
 */

import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  FULL_ACCESS_FILE, FULL_ACCESS_MAX_PATHS, fullAccessFilePath, readFullAccessFile,
} from '../src/full-access.js'
import { tempHome, writeFullAccess } from './helpers.mjs'

const dirOf = home => join(home, 'session-relay')

test('an absent file is a normal state: no grants, no error', () => {
  const home = tempHome('full-access-absent')
  const result = readFullAccessFile(fullAccessFilePath(dirOf(home)))
  assert.equal(result.status, 'absent')
  assert.deepEqual(result.paths, [])
  assert.equal(result.grants.size, 0)
  assert.equal(result.error, null)
})

test('a valid file grants its normalized, de-duplicated paths and ignores unknown keys', () => {
  const home = tempHome('full-access-valid')
  const raw = JSON.stringify({
    version: 1,
    paths: ['/srv/a/', '/srv/a', '/srv/b//c', '/srv/b/c'],
    note: 'ignored forward-compatible field',
  })
  writeFullAccess(home, [], { raw })
  const result = readFullAccessFile(fullAccessFilePath(dirOf(home)))
  assert.equal(result.status, 'ok')
  assert.deepEqual(result.paths, ['/srv/a', '/srv/b/c'])
  assert.equal(result.grants.has('/srv/a'), true)
  assert.equal(result.grants.has('/srv/b/c'), true)
  assert.equal(result.error, null)
})

test('malformed shapes fail closed with a stable code', () => {
  const cases = [
    ['{ not json', 'invalid_json'],
    ['[]', 'invalid_shape'],
    ['null', 'invalid_shape'],
    [JSON.stringify({ version: 2, paths: [] }), 'unsupported_version'],
    [JSON.stringify({ version: 1, paths: {} }), 'invalid_paths'],
    [JSON.stringify({ version: 1, paths: ['relative/path'] }), 'invalid_path'],
    [JSON.stringify({ version: 1, paths: [''] }), 'invalid_path'],
    [JSON.stringify({ version: 1, paths: [42] }), 'invalid_path'],
    [JSON.stringify({ version: 1, paths: ['/srv/a', null] }), 'invalid_path'],
  ]
  for (const [raw, code] of cases) {
    const home = tempHome('full-access-bad')
    writeFullAccess(home, [], { raw })
    const result = readFullAccessFile(fullAccessFilePath(dirOf(home)))
    assert.equal(result.status, 'invalid', raw)
    assert.equal(result.error.code, code, raw)
    assert.equal(result.grants.size, 0, 'nothing is granted by an invalid file')
    assert.equal(result.paths.length, 0)
  }
})

test('the size and path-count bounds are enforced', () => {
  const tooLarge = tempHome('full-access-large')
  writeFullAccess(tooLarge, [], { raw: JSON.stringify({ version: 1, paths: ['/srv/a'] }) + ' '.repeat(70 * 1024) })
  assert.equal(readFullAccessFile(fullAccessFilePath(dirOf(tooLarge))).error.code, 'too_large')

  const tooMany = tempHome('full-access-many')
  const paths = Array.from({ length: FULL_ACCESS_MAX_PATHS + 1 }, (_, index) => `/srv/${index}`)
  writeFullAccess(tooMany, paths)
  assert.equal(readFullAccessFile(fullAccessFilePath(dirOf(tooMany))).error.code, 'too_many_paths')
})

test('a symlink, a non-regular file and an insecure mode are refused on POSIX', { skip: process.platform === 'win32' }, () => {
  const home = tempHome('full-access-symlink')
  const target = join(home, 'target.json')
  writeFileSync(target, JSON.stringify({ version: 1, paths: ['/srv/a'] }), { mode: 0o600 })
  chmodSync(target, 0o600)
  mkdirSync(dirOf(home), { recursive: true })
  const link = fullAccessFilePath(dirOf(home))
  symlinkSync(target, link)
  assert.equal(readFullAccessFile(link, { platform: 'linux' }).error.code, 'symlink')

  const dir = tempHome('full-access-directory')
  mkdirSync(fullAccessFilePath(dirOf(dir)), { recursive: true })
  assert.equal(readFullAccessFile(fullAccessFilePath(dirOf(dir)), { platform: 'linux' }).error.code, 'not_regular_file')

  for (const mode of [0o644, 0o640, 0o606, 0o666]) {
    const loose = tempHome('full-access-mode')
    writeFullAccess(loose, ['/srv/a'], { mode })
    const result = readFullAccessFile(fullAccessFilePath(dirOf(loose)), { platform: 'linux' })
    assert.equal(result.status, 'invalid', mode.toString(8))
    assert.equal(result.error.code, 'insecure_mode')
  }
  const owner = tempHome('full-access-owner')
  writeFullAccess(owner, ['/srv/a'])
  assert.equal(readFullAccessFile(fullAccessFilePath(dirOf(owner)), { platform: 'linux', uid: 424242 }).error.code, 'not_owner')
})

test('only owner-only modes are accepted, and a root-run Host still checks the owner', { skip: process.platform === 'win32' }, () => {
  for (const mode of [0o400, 0o600, 0o700]) {
    const home = tempHome('full-access-owner-mode')
    writeFullAccess(home, ['/srv/a'], { mode })
    const result = readFullAccessFile(fullAccessFilePath(dirOf(home)), { platform: 'linux' })
    assert.equal(result.status, 'ok', `mode ${mode.toString(8)} is owner-only and accepted`)
    assert.deepEqual(result.paths, ['/srv/a'])
  }
  // Being root does not waive the owner check: a file owned by someone else is
  // refused even when the Host runs as uid 0.
  const foreign = tempHome('full-access-root-foreign')
  writeFullAccess(foreign, ['/srv/a'])
  assert.equal(readFullAccessFile(fullAccessFilePath(dirOf(foreign)), { platform: 'linux', uid: 0 }).error.code, 'not_owner')
})

test('the file path helper joins the data directory and the documented name', () => {
  assert.equal(fullAccessFilePath('/tmp/dsh/session-relay'), join('/tmp/dsh/session-relay', FULL_ACCESS_FILE))
  assert.equal(FULL_ACCESS_FILE, 'full-access.json')
})
