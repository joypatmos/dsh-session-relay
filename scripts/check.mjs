/**
 * The check behind `npm run check` — what CI runs and what `npm pack` runs
 * first (`prepack`). Four steps, in order:
 *
 *   syntax   `node --check` on index.js, client.js and every src/*.js
 *   tests    `node --test` on every test/*.test.mjs, output inherited
 *   package  static packaging rules: package.json, cordis.patch.yml, locale, icon.svg
 *   hygiene  a scan of the repository for host paths, credentials, private keys and real session ids
 *
 * Each step prints PASS or FAIL — a failure lists its findings, as file:line
 * for the scan. The run ends with `OK` and exit code 0, or names the failed
 * steps and exits with 1. Node built-ins only.
 *
 * The hygiene rules live in this file and nowhere else; they are deliberately
 * absent from the published documents (docs/PLAN.md §14). A failed run prints
 * only the first characters of a finding, so a log — CI's included — never
 * repeats a leaked value in full.
 */

import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const NODE = process.execPath
/**
 * The npm package name, as `package.json` and the bundle patch's `name:` row
 * carry it. It is scoped: the bare name belongs to another plugin.
 */
export const PACKAGE_NAME = '@joypatmos/dsh-session-relay'
/** The GitHub account the repository lives on. */
export const REPOSITORY_OWNER = 'joypatmos'
/** The repository name on GitHub — the package name without its scope. */
export const REPO_NAME = 'dsh-session-relay'
/** The row id its bundle inserts into the profile. */
export const ROW_ID = 'session-relay'
/**
 * The `name:` row of the bundle patch. YAML has no plain scalar that starts
 * with `@`, so the package name is written as a double-quoted string there.
 */
export const PATCH_NAME_ROW = `name: ${JSON.stringify(PACKAGE_NAME)}`
const SCOPED_PACKAGE_NAME = /^@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/
/** The only files a real session id may appear in. They are never part of the package. */
export const SESSION_ID_ALLOWLIST = ['test/fixtures/', 'docs/PLAN.md']
/** Subpaths the package exports, and what each one must map to. */
const EXPORTS = { '.': './index.js', './client': './client.js', './locale/*.json': './locale/*.json', './icon': './icon.svg' }
const ICON_MAX_BYTES = 256 * 1024
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

// ---- hygiene rules ---------------------------------------------------------------------------
//
// What must never be published is *this machine's* data (docs/PLAN.md §14–§15):
// host paths, the actual home directory, credentials, private keys and real
// session ids. A string that names no machine is left alone.
//
// host-path    a user directory below /Users, /home or the Windows profile
//              folder whose user segment is concrete — not a placeholder such
//              as <you>, {user}, $HOME or "someone"; anything below
//              /Applications or /Volumes; any other drive path that names a
//              directory; the home directory of the machine running the check.
// credential   a key ending in apiKey / token / secret / password / passphrase /
//              authorization / credential / private key, assigned (`=`, `:`) a
//              value with the shape of a real credential: a known key prefix,
//              a JWT, a long mixed token — or, for a string literal, a lone
//              long word or a strong password. (A bare identifier in source
//              code is an expression, not a literal; in shell, environment and
//              key-value configuration files it is.) The unmistakable shapes
//              are caught without a key too. Fixture values ("x",
//              "sk-fixture", "hunter2", anything naming itself a fixture) and
//              plain comparisons of a variable do not qualify.
// private-key  a PEM private-key header, or a PuTTY user key file.
// session-id   `session-` followed by a UUID, outside test/fixtures/ and
//              docs/PLAN.md. The all-zero UUID is a placeholder.

const PLACEHOLDER_USER = /^(?:<[^<>]*>|\{[^{}]*\}|\$\{?\w+\}?|…|\*+|someone|anyone|example|sample|demo|test|user|username|you|your-?name|your-?user|me)$/i
const PROFILE_DIRS = new Set(['Users', 'Documents and Settings'])
const POSIX_HOME = /\/(?:Users|home)\/([^\s/'"`<>\\]+)/g
const MACHINE_ROOTS = /\/(?:Applications|Volumes)\/[^\s'"`<>]/
const DRIVE = /(?<![A-Za-z0-9_])[A-Za-z]:[\x5c]+/g
const PATH_SEGMENT = /[^\s\x5c/'"`<>|,;:)\]}]+/y
const ASSIGNMENT = /(["'`]?)([\w$.-]*(?:api[_-]?key|token|secret|pass(?:word|wd|phrase)?|authorization|credential|private[_-]?key))\1[ \t]*(?<![=!<>])[:=](?![=>])[ \t]*(?:"([^"\n]*)"|'([^'\n]*)'|`([^`\n]*)`|(?:Bearer[ \t]+)?([^\s&,'"`<>()[\]{};]+))/gi
const PLACEHOLDER_VALUE = /fixture|placeholder|example|sample|dummy|redacted|fake|not[-_ ]?a[-_ ]?secret|your[-_ ]|<[^>]*>|\$\{?\w+\}?|changeme/i
const KNOWN_TOKEN = /^(?:sk-(?:ant-|proj-|or-)?[\w-]{20,}|rk-[\w-]{20,}|gh[pousr]_[\w]{20,}|github_pat_[\w_]{20,}|xox[abpers]-[\w-]{10,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|hf_[\w]{20,}|glpat-[\w-]{16,}|npm_[\w]{30,}|xai-[\w-]{20,}|shp(?:at|ca|pa)_[\w]{20,})/
const JWT = /^eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*$/
const LONG_MIXED_TOKEN = /^(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9_+=/.-]{20,}$/
const LONE_LONG_WORD = /^[A-Za-z]{16,}$/
const TOKEN_SHAPES = [
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bxox[abpers]-[A-Za-z0-9-]{20,}/,
  /\bhf_[A-Za-z0-9]{30,}\b/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{36,}\b/,
  /\bNpmTok\.[A-Za-z0-9]{30,}/,
  /\bpypi-AgEI[A-Za-z0-9_-]{40,}/,
  /\bxai-[A-Za-z0-9]{32,}\b/,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/,
]
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|PuTTY-User-Key-File-\d/
const SESSION_ID = /session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-f-])/gi

// ---- syntax and tests -------------------------------------------------------------------------

/** Entry points and host modules: the files `node --check` runs on, as package-relative paths. */
export function syntaxTargets(root = ROOT) {
  return ['index.js', 'client.js', ...listDir(root, 'src').filter(name => name.endsWith('.js')).map(name => `src/${name}`)]
}

/** The files of the test suite, as package-relative paths, in a stable order (the shell does not expand anything here). */
export function testFiles(root = ROOT) {
  return listDir(root, 'test').filter(name => name.endsWith('.test.mjs')).map(name => join('test', name))
}

function listDir(root, dir) {
  try {
    return readdirSync(join(root, dir)).sort()
  } catch {
    return []
  }
}

function runSyntax(root) {
  const results = syntaxTargets(root).map(file => {
    const run = spawnSync(NODE, ['--check', file], { cwd: root, encoding: 'utf8' })
    return { file, ok: run.status === 0, output: String(run.stderr || run.stdout || run.error || '').trim() }
  })
  const failed = results.filter(result => !result.ok)
  const missing = listDir(root, 'src').length === 0 ? ['src/: the directory is missing or empty'] : []
  return {
    ok: failed.length === 0 && missing.length === 0,
    summary: `${results.length} files (node --check)`,
    details: [...missing, ...failed.flatMap(result => [`${result.file}:`, ...result.output.split('\n').map(line => `  ${line}`)])],
  }
}

function runTests(root) {
  const files = testFiles(root)
  if (files.length === 0) return { ok: false, summary: 'no test file', details: ['test/*.test.mjs: nothing to run'] }
  console.log(`      $ node --test ${files.join(' ')}`)
  const run = spawnSync(NODE, ['--test', ...files], { cwd: root, stdio: 'inherit' })
  if (run.error) return { ok: false, summary: 'could not start', details: [String(run.error.message)] }
  if (run.signal) return { ok: false, summary: `terminated by ${run.signal}`, details: [] }
  return { ok: run.status === 0, summary: `${files.length} files (node --test)`, details: run.status === 0 ? [] : [`node --test exited with code ${run.status}`] }
}

// ---- static packaging rules -------------------------------------------------------------------

/**
 * Every static packaging rule.
 * @returns {string[]} the problems found; empty when the package is sound.
 */
export function packagingProblems(root = ROOT) {
  const problems = []
  const need = (condition, problem) => {
    if (!condition) problems.push(problem)
  }
  const isFile = file => {
    try {
      return statSync(join(root, file)).isFile()
    } catch {
      return false
    }
  }
  const read = file => readFileSync(join(root, file), 'utf8')
  const show = value => JSON.stringify(value) ?? String(value)

  let pkg
  try {
    pkg = JSON.parse(read('package.json'))
  } catch (error) {
    return [`package.json: ${error.message}`]
  }
  const repository = isObject(pkg.repository) ? pkg.repository.url : undefined
  const files = Array.isArray(pkg.files) ? pkg.files : []
  const shipped = listFiles(root)
  const covered = file => files.some(entry => filesEntryMatches(entry, file))

  // package.json: identity and publication
  need(pkg.name === PACKAGE_NAME, `package.json: name is ${show(pkg.name)}, expected ${show(PACKAGE_NAME)}`)
  need(SCOPED_PACKAGE_NAME.test(pkg.name ?? '') && pkg.name.endsWith(`/${REPO_NAME}`), `package.json: name ${show(pkg.name)} must be the scoped form of the ${REPO_NAME} repository name`)
  need(SEMVER.test(pkg.version ?? ''), `package.json: version ${show(pkg.version)} is not a semantic version`)
  const release = isFile('CHANGELOG.md') ? newestRelease(read('CHANGELOG.md')) : null
  need(pkg.version === release, `package.json: version ${show(pkg.version)}, but the newest release heading of CHANGELOG.md is ${show(release)}`)
  need(pkg.private === false, 'package.json: private must be false — the package is published')
  need(pkg.publishConfig?.access === 'public', 'package.json: publishConfig.access must be "public" — a scoped package is private on npm unless it is published as public')
  need(pkg.type === 'module', `package.json: type is ${show(pkg.type)}, expected "module"`)
  need(typeof repository === 'string' && new RegExp(`^(?:git\\+)?https://[^/\\s]+/[^/\\s]+/${REPO_NAME}(?:\\.git)?$`).test(repository), `package.json: repository.url must be the https URL of the ${REPO_NAME} repository`)
  const pkgBugs = isObject(pkg.bugs) ? pkg.bugs.url : pkg.bugs
  need(pkgBugs === `https://github.com/${REPOSITORY_OWNER}/${REPO_NAME}/issues` && pkg.homepage === `https://github.com/${REPOSITORY_OWNER}/${REPO_NAME}#readme`, `package.json: homepage and bugs must stay on the ${REPOSITORY_OWNER}/${REPO_NAME} repository`)

  // package.json: exports, files, DSH manifest
  need(isObject(pkg.exports), 'package.json: exports must be an object')
  const exportsField = isObject(pkg.exports) ? pkg.exports : {}
  for (const [subpath, expected] of Object.entries(EXPORTS)) {
    need(exportsField[subpath] === expected, `package.json: exports[${show(subpath)}] is ${show(exportsField[subpath])}, expected ${show(expected)}`)
  }
  need(files.length > 0, 'package.json: files must list what the package ships')
  const runtime = shipped.filter(file => /^(?:index\.js|client\.js|src\/[^/]+\.js|cordis\.patch\.yml|locale\/[^/]+\.json|icon\.svg)$/.test(file))
  const uncovered = runtime.filter(file => !covered(file))
  need(uncovered.length === 0, `package.json: files does not cover ${uncovered.length === 1 ? uncovered[0] : `${uncovered.length} runtime files (${uncovered.join(', ')})`}`)
  for (const entry of files) need(shipped.some(file => filesEntryMatches(entry, file)), `package.json: files entry ${show(entry)} matches no file`)
  const privateFiles = shipped.filter(file => isSessionIdSampleFile(file) && covered(file))
  need(privateFiles.length === 0, `package.json: files must not ship ${privateFiles.join(', ')}: a file allowed to hold real session ids is never published`)
  const patch = isObject(pkg.dsh?.bundle) ? pkg.dsh.bundle.patch : undefined
  need(typeof patch === 'string' && isFile(patch), `package.json: dsh.bundle.patch must point at a file in the package (is ${show(patch)})`)
  if (typeof patch === 'string') need(covered(patch.replace(/^\.\//, '')), `package.json: files does not cover ${patch}`)
  need(pkg.dsh?.client?.platform === 'web', 'package.json: dsh.client.platform must be "web"')

  // cordis.patch.yml: one inserted row with the expected id and name
  if (isFile('cordis.patch.yml')) {
    const rows = patchRows(read('cordis.patch.yml'))
    const idRows = rows.filter(row => row.text.startsWith('id:'))
    const [idRow] = idRows
    need(idRows.length === 1 && idRow.text === `id: ${ROW_ID}`, `cordis.patch.yml: expected exactly one row "id: ${ROW_ID}", found ${idRows.map(row => `${show(row.text)} (line ${row.number})`).join(', ') || 'none'}`)
    if (idRow) {
      const nameRow = rows[rows.indexOf(idRow) + 1]
      const needName = `cordis.patch.yml: "id: ${ROW_ID}" (line ${idRow.number}) must be followed by the quoted row "${PATCH_NAME_ROW}" at the same indentation — a YAML plain scalar cannot start with @`
      need(nameRow?.text === PATCH_NAME_ROW && nameRow.keyIndent === idRow.keyIndent, needName)
      // The exact text above already rejects a bullet and an unquoted value; read it as YAML too.
      const rawNameRow = read('cordis.patch.yml').split(/\r?\n/)[nameRow ? nameRow.number - 1 : idRow.number]?.replace(/(^|\s)#.*$/, '').trim()
      need(rawNameRow === PATCH_NAME_ROW, `cordis.patch.yml: line ${nameRow?.number} must be exactly "${PATCH_NAME_ROW}" (is ${show(rawNameRow)})`)
      const parent = rows.filter(row => row.number < idRow.number && row.keyIndent < idRow.keyIndent).pop()
      need(parent?.text === 'insert:', `cordis.patch.yml: the row "id: ${ROW_ID}" must sit under "insert:" (line ${idRow.number})`)
    }
  }

  // locale: the plugin listing of every exported locale file, with a detail page that is shipped
  const locales = shipped.filter(file => /^locale\/[^/]+\.json$/.test(file))
  for (const name of ['zh.json', 'en.json']) need(locales.includes(`locale/${name}`), `locale/${name} is missing`)
  for (const file of locales) {
    let meta
    try {
      meta = JSON.parse(read(file)).meta
    } catch (error) {
      problems.push(`${file}: ${error.message}`)
      continue
    }
    for (const key of ['title', 'description', 'detail']) {
      need(typeof meta?.[key] === 'string' && meta[key].trim() !== '', `${file}: meta.${key} must be a non-empty string`)
    }
    const detail = meta?.detail
    if (typeof detail === 'string') {
      need(!detail.startsWith('/') && !detail.split('/').includes('..'), `${file}: meta.detail must be a package-relative path (is ${show(detail)})`)
      need(isFile(detail), `${file}: meta.detail points at ${show(detail)}, which does not exist`)
      need(covered(detail), `package.json: files does not cover ${detail}, the detail page of ${file}`)
    }
  }

  // icon.svg
  need(isFile('icon.svg'), 'icon.svg is missing')
  if (isFile('icon.svg')) {
    need(/^\uFEFF?\s*<svg(?=[\s>])/.test(read('icon.svg')), 'icon.svg: must start with an <svg element')
    need(statSync(join(root, 'icon.svg')).size <= ICON_MAX_BYTES, `icon.svg: larger than ${ICON_MAX_BYTES / 1024} KiB`)
  }
  return problems
}

const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The newest release heading of a Keep a Changelog file — `## [0.2.0] - 2026-12-10`; `Unreleased` does not count. */
function newestRelease(text) {
  for (const line of text.split(/\r?\n/)) {
    const match = /^##\s+\[?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\]|$|\s)/.exec(line)
    if (match) return match[1]
  }
  return null
}

/**
 * Whether an npm `files` entry picks `file` (a package-relative POSIX path):
 * the file itself, a directory above it, or a glob whose `*` stays inside one
 * path segment.
 */
export function filesEntryMatches(entry, file) {
  const pattern = String(entry).replace(/^\.\//, '').replace(/\/+$/, '')
  if (pattern === '' || pattern === '.') return true
  if (file === pattern || file.startsWith(`${pattern}/`)) return true
  const source = pattern
    .split('/')
    .map(segment => segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*'))
    .join('/')
  return new RegExp(`^${source}$`).test(file)
}

/** The rows of a patch file without comments and blank lines; a leading `- ` is noted and stripped. */
function patchRows(text) {
  const rows = []
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.replace(/(^|\s)#.*$/, '').replace(/\s+$/, '')
    if (line === '') return
    const bullet = /^\s*-\s+/.exec(line)
    rows.push({ number: index + 1, keyIndent: line.length - line.trimStart().length + (bullet ? bullet[0].trimStart().length : 0), text: line.trim().slice(bullet ? bullet[0].trimStart().length : 0).trim() })
  })
  return rows
}

const isSessionIdSampleFile = file => SESSION_ID_ALLOWLIST.some(allowed => file.startsWith(allowed))

// ---- hygiene scan -----------------------------------------------------------------------------

const SKIPPED_DIRS = new Set(['.git', 'node_modules'])
/** Files whose unquoted values are literals: shell, environment and key-value configuration. */
const BARE_LITERAL_FILE = /\.(?:ya?ml|env|ini|cfg|conf|toml|properties|sh|bash|zsh|txt)$|(?:^|\/)\.env/i
const BINARY_EXTENSION = /\.(?:zst|zstd|gz|tgz|tar|zip|png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|otf|eot|dylib|so|dll|exe|class|jar|wasm|mp[34]|mov)$/i

/**
 * Every regular file below `root` as a package-relative POSIX path, in a
 * stable order. Symbolic links are not followed, `.git` and `node_modules`
 * are not entered; a `.git` *file* (a linked worktree's gitdir pointer,
 * which names an absolute host path) is skipped just the same.
 */
export function listFiles(root = ROOT, dir = root, prefix = '', out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) listFiles(root, join(dir, entry.name), `${prefix}${entry.name}/`, out)
    } else if (entry.isFile() && !SKIPPED_DIRS.has(entry.name)) {
      out.push(prefix + entry.name)
    }
  }
  return out.sort()
}

/**
 * The findings of one text.
 * @param {string} text
 * @param {{ homePattern?: RegExp | null, bareLiterals?: boolean }} [options] `homePattern` is the
 *   home directory of this machine as built by `machineHomePattern()`; `bareLiterals` says that
 *   an unquoted value is a literal (configuration file) rather than an expression (source code)
 * @returns {{ rule: string, line: number, match: string, key: string | null }[]} one finding per rule and line
 */
export function scanText(text, { homePattern = null, bareLiterals = false } = {}) {
  const hits = []
  text.split(/\r?\n/).forEach((line, index) => {
    const credential = assignedCredential(line, bareLiterals) ?? tokenShape(line)
    const found = [
      ['host-path', posixHomePath(line) ?? windowsDrivePath(line) ?? first(MACHINE_ROOTS, line) ?? first(homePattern, line)],
      ['credential', credential],
      ['private-key', first(PRIVATE_KEY, line)],
      ['session-id', realSessionId(line)],
    ]
    for (const [rule, finding] of found) {
      if (finding) hits.push({ rule, line: index + 1, ...normalize(finding) })
    }
  })
  return hits
}

/**
 * Scans the repository: source, documents, tests and fixtures.
 * @returns {{ files: number, hits: object[] }} the number of text files read, and every finding with its file
 */
export function scanRepository(root = ROOT) {
  const homePattern = machineHomePattern()
  const hits = []
  let files = 0
  for (const file of listFiles(root)) {
    const buffer = readFileSync(join(root, file))
    if (BINARY_EXTENSION.test(file) || buffer.subarray(0, 8192).includes(0)) continue
    files += 1
    for (const hit of scanText(buffer.toString('utf8'), { homePattern, bareLiterals: BARE_LITERAL_FILE.test(file) })) {
      if (hit.rule === 'session-id' && isSessionIdSampleFile(file)) continue
      hits.push({ file, ...hit })
    }
  }
  return { files, hits }
}

/** The home directory of the machine running the check, as a pattern — or `null` when it names a placeholder or cannot be told. */
export function machineHomePattern() {
  let home
  try {
    home = homedir()
  } catch {
    return null
  }
  const name = home.split(/[\\/]/).pop()
  if (!name || home === '/' || PLACEHOLDER_USER.test(name)) return null
  return new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`)
}

const first = (pattern, line) => (pattern ? pattern.exec(line)?.[0] ?? null : null)

function posixHomePath(line) {
  for (const match of line.matchAll(POSIX_HOME)) {
    if (!PLACEHOLDER_USER.test(match[1])) return match[0]
  }
  return null
}

/** `C:\Users\<user>` with a concrete user, or any drive path that names a directory. */
function windowsDrivePath(line) {
  for (const match of line.matchAll(DRIVE)) {
    const rest = line.slice(match.index + match[0].length)
    const segment = takeSegment(rest)
    if (!segment) continue
    if (PROFILE_DIRS.has(segment)) {
      const user = takeSegment(rest.slice(segment.length).replace(/^[\x5c]+/, ''))
      if (user && !PLACEHOLDER_USER.test(user)) return `${match[0]}${segment}\\${user}`
      continue
    }
    return match[0] + segment
  }
  return null
}

function takeSegment(text) {
  PATH_SEGMENT.lastIndex = 0
  return PATH_SEGMENT.exec(text)?.[0] ?? null
}

/** A secret-style key assigned a value that looks like a real credential. A quoted value is always a literal; a bare one only where `bareLiterals` says so. */
function assignedCredential(line, bareLiterals) {
  for (const match of line.matchAll(ASSIGNMENT)) {
    const quoted = match[3] ?? match[4] ?? match[5]
    const value = quoted ?? match[6] ?? ''
    if (credentialLike(value, bareLiterals || quoted !== undefined)) return { match: value, key: match[2] }
  }
  return null
}

/**
 * Whether a value has the shape of a real credential. Placeholder values never
 * do. Unmistakable shapes (a known key prefix, a JWT, a long mixed token)
 * count everywhere; the looser password shapes only for a literal — a bare
 * identifier in source code is an expression, not a value.
 */
function credentialLike(value, literal) {
  if (PLACEHOLDER_VALUE.test(value)) return false
  return value.split(/\s+/).some(word => KNOWN_TOKEN.test(word) || JWT.test(word) || LONG_MIXED_TOKEN.test(word)
    || (literal && (LONE_LONG_WORD.test(word) || (word.length >= 8 && [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter(pattern => pattern.test(word)).length >= 3))))
}

function tokenShape(line) {
  for (const shape of TOKEN_SHAPES) {
    const match = shape.exec(line)
    if (match) return { match: match[0], key: null }
  }
  return null
}

function realSessionId(line) {
  for (const match of line.matchAll(SESSION_ID)) {
    if (!/^0+-0+-0+-0+-0+$/.test(match[1])) return match[0]
  }
  return null
}

const normalize = finding => (typeof finding === 'string' ? { match: finding, key: null } : finding)

// ---- output and entry point -------------------------------------------------------------------

const excerpt = (text, keep) => (text.length <= keep ? text : `${text.slice(0, keep)}… (${text.length} characters)`)

function describeHit(hit) {
  if (hit.rule === 'credential') return `${hit.key ? `${hit.key} = ` : ''}${excerpt(hit.match, 6)}`
  if (hit.rule === 'private-key') return hit.match
  return excerpt(hit.match, 16)
}

/** Runs the four steps and prints one PASS/FAIL line per step. Sets the exit code. */
export function main({ root = ROOT } = {}) {
  const steps = [
    ['syntax', () => runSyntax(root)],
    ['tests', () => runTests(root)],
    ['package', () => {
      const problems = packagingProblems(root)
      return { ok: problems.length === 0, summary: `${problems.length} problem${problems.length === 1 ? '' : 's'} (package.json, cordis.patch.yml, locale, icon.svg)`, details: problems }
    }],
    ['hygiene', () => {
      const { files, hits } = scanRepository(root)
      return {
        ok: hits.length === 0,
        summary: `${files} text files scanned, ${hits.length} finding${hits.length === 1 ? '' : 's'}`,
        details: hits.map(hit => `${hit.file}:${hit.line}  [${hit.rule}]  ${describeHit(hit)}`),
      }
    }],
  ]
  const failed = []
  for (const [name, run] of steps) {
    const result = run()
    console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${name.padEnd(8)}${result.summary}`)
    for (const detail of result.details) console.log(`      ${detail.startsWith('$') ? '' : '- '}${detail}`)
    if (!result.ok) failed.push(name)
  }
  if (failed.length > 0) {
    console.log(`FAILED  ${failed.join(', ')}`)
    process.exitCode = 1
  } else {
    console.log('OK')
  }
}

function isMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  try {
    main()
  } catch (error) {
    console.error(`check aborted: ${error?.stack ?? error}`)
    process.exitCode = 1
  }
}
