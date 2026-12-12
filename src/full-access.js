/**
 * Host-side authorisation for the per-workspace full-access lift.
 *
 * The plugin must never take "this rule may lift its sessions to
 * `danger-full-access`" from the HTTP configuration: every local process, a
 * restricted agent included, can `POST /config`. The flag therefore lives in a
 * separate file that the plugin only ever reads:
 *
 *     <data-dir>/full-access.json        (default ~/.dsh/session-relay/…)
 *
 * The file is created by the host user, outside the session sandbox, and is
 * loaded on every pre-step (a change takes effect at the next step, without a
 * remount). The shape is pinned and deliberately small:
 *
 *     {
 *       "version": 1,
 *       "paths": ["/absolute/path/of/a/trusted/workspace"]
 *     }
 *
 * Only `path` rules are authorisable. A `project-id` rule is found through a
 * `project.yaml` that a session inside the workspace can write, so a grant
 * keyed by it would be forgeable from that workspace; a grant pinned to an
 * absolute path still requires the session's own cwd to sit under that path.
 * Paths are compared exactly (after `resolve`), not as prefixes: the
 * authorised path is the rule's own `path`, not an umbrella over rules the
 * user did not name.
 *
 * Fail closed: an absent file grants nothing (not an error — that is the
 * normal state), and any other problem (unreadable, symlink, too large, not
 * owned by this user, group/other accessible, invalid JSON/shape/version/path)
 * also grants nothing and reports why. Nothing here creates or modifies the
 * file; the settings page only displays the state and the instructions.
 *
 * Only Node built-ins are imported.
 */

import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve, win32 } from 'node:path'

export const FULL_ACCESS_FILE = 'full-access.json'
export const FULL_ACCESS_VERSION = 1
export const FULL_ACCESS_MAX_BYTES = 64 * 1024
export const FULL_ACCESS_MAX_PATHS = 50
export const FULL_ACCESS_MAX_PATH_LENGTH = 4_096

/** Absolute path of the authorisation file for a data directory. */
export function fullAccessFilePath(dataDir) {
  return join(dataDir, FULL_ACCESS_FILE)
}

function ok(paths, stat) {
  return {
    status: 'ok',
    paths,
    grants: new Set(paths),
    error: null,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  }
}

function failed(code, message, details = {}) {
  return {
    status: 'invalid',
    paths: [],
    grants: new Set(),
    error: { code, message, details },
    size: null,
    mtimeMs: null,
  }
}

/**
 * Read and validate the authorisation file.
 *
 * @param {string} file absolute path
 * @param {object} [options] test seams: `lstat`, `readFile`, `platform`, `uid`
 * @returns {{status: 'absent'|'ok'|'invalid', paths: string[], grants: Set<string>, error: null|{code: string, message: string, details: object}, size: number|null, mtimeMs: number|null}}
 */
export function readFullAccessFile(file, options = {}) {
  const lstat = options.lstat ?? lstatSync
  const readFile = options.readFile ?? readFileSync
  const platform = options.platform ?? process.platform
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : null)

  let stat
  try {
    stat = lstat(file)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { status: 'absent', paths: [], grants: new Set(), error: null, size: null, mtimeMs: null }
    }
    return failed('unreadable', 'The full-access file cannot be inspected', { reason: error?.code ?? 'unknown' })
  }
  if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
    return failed('symlink', 'The full-access file must not be a symbolic link')
  }
  if (typeof stat.isFile === 'function' && !stat.isFile()) {
    return failed('not_regular_file', 'The full-access file must be a regular file')
  }
  if (typeof stat.size === 'number' && stat.size > FULL_ACCESS_MAX_BYTES) {
    return failed('too_large', `The full-access file must be at most ${FULL_ACCESS_MAX_BYTES} bytes`)
  }
  if (platform !== 'win32') {
    if (uid !== null && typeof stat.uid === 'number' && stat.uid !== uid) {
      return failed('not_owner', 'The full-access file must be owned by the current user')
    }
    const mode = Number(stat.mode) & 0o777
    // The file must be owner-only: 0400/0600/0700 are accepted, because the
    // part that matters is that group and others have no access. A root-run
    // Host is still held to the same owner check above.
    if ((mode & 0o077) !== 0) {
      return failed('insecure_mode', 'The full-access file must not be accessible by group or others (chmod 600)', { mode: mode.toString(8).padStart(3, '0') })
    }
  }

  let raw
  try {
    raw = readFile(file, 'utf8')
  } catch (error) {
    return failed('unreadable', 'The full-access file cannot be read', { reason: error?.code ?? 'unknown' })
  }
  if (Buffer.byteLength(raw, 'utf8') > FULL_ACCESS_MAX_BYTES) {
    return failed('too_large', `The full-access file must be at most ${FULL_ACCESS_MAX_BYTES} bytes`)
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return failed('invalid_json', 'The full-access file is not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failed('invalid_shape', 'The full-access file must contain a JSON object')
  }
  if (parsed.version !== FULL_ACCESS_VERSION) {
    return failed('unsupported_version', `The full-access file version must be ${FULL_ACCESS_VERSION}`)
  }
  const list = parsed.paths === undefined ? [] : parsed.paths
  if (!Array.isArray(list)) {
    return failed('invalid_paths', 'The full-access file "paths" field must be an array')
  }
  if (list.length > FULL_ACCESS_MAX_PATHS) {
    return failed('too_many_paths', `The full-access file must list at most ${FULL_ACCESS_MAX_PATHS} paths`)
  }
  const paths = []
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index]
    if (typeof entry !== 'string' || entry.trim() === '') {
      return failed('invalid_path', `The full-access file paths[${index}] must be a non-empty string`)
    }
    const text = entry.trim()
    if (text.length > FULL_ACCESS_MAX_PATH_LENGTH) {
      return failed('invalid_path', `The full-access file paths[${index}] is too long`)
    }
    if (!isAbsolute(text) && !win32.isAbsolute(text)) {
      return failed('invalid_path', `The full-access file paths[${index}] must be an absolute path`)
    }
    const normalized = resolve(text)
    if (!paths.includes(normalized)) paths.push(normalized)
  }
  return ok(paths, stat)
}
