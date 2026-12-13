/**
 * Packaging: what `npm pack` would publish. The manifest fields DSH and npm
 * read, the exports and `files`, the row the bundle patch inserts, the plugin
 * listing (locale meta, icon), the syntax of the entry points, the hygiene
 * scan of the repository — with proof that each of its rules really fires —
 * and the real manifest of `npm pack --dry-run`.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

import { PACKAGE_NAME, PATCH_NAME_ROW, REPOSITORY_OWNER, REPO_NAME, ROOT, ROW_ID, SESSION_ID_ALLOWLIST, filesEntryMatches, machineHomePattern, scanRepository, scanText } from '../scripts/check.mjs'

const read = file => readFileSync(join(ROOT, file), 'utf8')
const json = file => JSON.parse(read(file))
const srcModules = () => readdirSync(join(ROOT, 'src')).filter(name => name.endsWith('.js')).map(name => `src/${name}`)
const rulesOf = (text, options) => scanText(text, options).map(hit => hit.rule)

test('package.json declares the plugin DSH and npm expect', () => {
  const pkg = json('package.json')
  assert.equal(pkg.name, PACKAGE_NAME)
  assert.match(pkg.name, /^@[a-z0-9-]+\/dsh-session-relay$/, 'the scoped form of the repository name')
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'a semantic version')
  assert.equal(pkg.version, newestRelease(), 'the version is the newest release of CHANGELOG.md')
  assert.equal(pkg.private, false)
  assert.deepEqual(pkg.publishConfig, { access: 'public' }, 'a scoped package is published as public')
  assert.equal(pkg.type, 'module')
  assert.deepEqual(Object.keys(pkg.exports), ['.', './client', './locale/*.json', './icon'])
  assert.deepEqual(Object.values(pkg.exports), ['./index.js', './client.js', './locale/*.json', './icon.svg'])
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.match(pkg.repository.url, new RegExp(`^(?:git\\+)?https://github\\.com/${REPOSITORY_OWNER}/${REPO_NAME}(?:\\.git)?$`), 'the repository keeps its unscoped name on the joypatmos account')
  assert.equal(pkg.homepage, `https://github.com/${REPOSITORY_OWNER}/${REPO_NAME}#readme`)
  assert.equal(pkg.bugs.url, `https://github.com/${REPOSITORY_OWNER}/${REPO_NAME}/issues`)
})

test('every export target, the bundle patch and the locale files exist', () => {
  for (const file of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'locale/zh.json', 'locale/en.json']) {
    assert.ok(statSync(join(ROOT, file)).isFile(), file)
  }
})

test('files ships the runtime files and nothing that may hold real session ids', () => {
  const { files } = json('package.json')
  for (const entry of ['index.js', 'client.js', 'src', 'cordis.patch.yml', 'locale/*.json', 'icon.svg', 'docs/DETAIL.md', 'README.md', 'LICENSE']) {
    assert.ok(files.includes(entry), `files lists ${entry}`)
  }
  for (const file of [...srcModules(), 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'icon.svg', 'docs/DETAIL.md']) {
    assert.ok(files.some(entry => filesEntryMatches(entry, file)), `files covers ${file}`)
  }
  for (const entry of files) {
    for (const sample of SESSION_ID_ALLOWLIST) assert.ok(!filesEntryMatches(entry, sample + (sample.endsWith('/') ? 'x' : '')), `files entry "${entry}" would ship ${sample}`)
  }
  // The `files` matcher itself: a file, a directory, and a `*` that stays inside one segment.
  assert.equal(filesEntryMatches('src', 'src/config.js'), true)
  assert.equal(filesEntryMatches('./locale/*.json', 'locale/en.json'), true)
  assert.equal(filesEntryMatches('locale/*.json', 'locale/nested/en.json'), false)
  assert.equal(filesEntryMatches('index.js', 'index.js.map'), false)
  assert.equal(filesEntryMatches('docs/DETAIL.md', 'docs/PLAN.md'), false)
})

test('cordis.patch.yml inserts exactly one row: id session-relay, name @joypatmos/dsh-session-relay (quoted)', () => {
  const rows = read('cordis.patch.yml').split(/\r?\n/).map(line => line.replace(/(^|\s)#.*$/, '').trim()).filter(line => line !== '')
  assert.equal(rows[0], '- insert:', 'a bundle patch only inserts rows')
  assert.deepEqual(rows.filter(row => /(^|\s)id:/.test(row)), [`- id: ${ROW_ID}`])
  // YAML has no plain scalar starting with @: the name is a double-quoted string, and no row starts a new list item after the id.
  assert.deepEqual(rows.filter(row => /(^|\s)name:/.test(row)), [PATCH_NAME_ROW])
  assert.equal(PATCH_NAME_ROW, `name: ${JSON.stringify(PACKAGE_NAME)}`)
  assert.equal(rows.indexOf(PATCH_NAME_ROW), rows.indexOf(`- id: ${ROW_ID}`) + 1, 'the name belongs to the row')
  assert.deepEqual(rows.filter(row => row.startsWith('- ')), ['- insert:', `- id: ${ROW_ID}`], 'the name is a key of the row, not a list item of its own')
  assert.deepEqual(read('cordis.patch.yml').match(/"@joypatmos\/dsh-session-relay"/g)?.length, 1, 'the package name is quoted exactly once in the patch')
})

test('locale meta is complete in zh and en, and the detail page is shipped', () => {
  const { files } = json('package.json')
  for (const name of ['zh.json', 'en.json']) {
    const { meta } = json(`locale/${name}`)
    for (const key of ['title', 'description', 'detail']) assert.equal(typeof meta[key], 'string', `${name}: meta.${key}`)
    for (const key of ['title', 'description', 'detail']) assert.ok(meta[key].trim() !== '', `${name}: meta.${key} is empty`)
    assert.ok(statSync(join(ROOT, meta.detail)).isFile(), `${name}: meta.detail points at an existing file`)
    assert.ok(files.some(entry => filesEntryMatches(entry, meta.detail)), `${name}: the detail page ${meta.detail} is packed`)
  }
})

test('icon.svg is an SVG of at most 256 KiB', () => {
  assert.match(read('icon.svg'), /^\uFEFF?\s*<svg(\s|>)/)
  assert.ok(statSync(join(ROOT, 'icon.svg')).size <= 256 * 1024)
})

test('the entry points and every host module pass node --check', () => {
  const files = ['index.js', 'client.js', ...srcModules()]
  assert.ok(files.length >= 3, 'index.js, client.js and the host modules')
  for (const file of files) {
    const run = spawnSync(process.execPath, ['--check', file], { cwd: ROOT, encoding: 'utf8' })
    assert.equal(run.status, 0, `${file}: ${run.stderr}`)
  }
})

test('the repository carries no host path, credential, private key or real session id', () => {
  const { files, hits } = scanRepository()
  assert.ok(files >= 40, `the scan walked the repository (${files} text files)`)
  assert.deepEqual(hits.map(hit => `${hit.file}:${hit.line} [${hit.rule}]`), [])
})

// Path prefixes, keys and ids are assembled piece by piece: this file is part
// of the repository, so the scan covers it too and it has to stay clean.
const U = '/Us' + 'ers/'
const H = '/ho' + 'me/'
/** A drive path the way it is written inside a JS string: `C:` and `\` both appear with two backslashes. */
const S = '\\\\'
const W = 'C:' + S
const ID = 'sess' + 'ion-3f2a9c41-7b5e-4d8a-9c10-2e6f1b7a5c30'
const JWT = 'ey' + 'JhbGciOiJIUzI1NiJ9.ey' + 'JzdWIiMTIzNDU2Nzg5MCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
const ZHANGSAN = new RegExp('/srv/ho' + 'mes/zhangsan(?![\\w.-])')

/** [name, text, scan options, rules that must fire] */
const FINDINGS = [
  ['a home directory of a real user on macOS', U + 'alice/Library/dsh/x.json', {}, ['host-path']],
  ['a home directory of a real user on Linux', H + 'runner/work/repo', {}, ['host-path']],
  ['an installed application', '/Ap' + 'plications/DeepSeek Harness.app/Contents/MacOS/x', {}, ['host-path']],
  ['an external volume', '/Vo' + 'lumes/usb/repo', {}, ['host-path']],
  ['a Windows profile directory of a real user', W + 'Users' + S + 'bob' + S + 'dsh', {}, ['host-path']],
  ['a Windows profile directory in prose', 'C:' + '\\' + 'Users' + '\\' + 'bob', {}, ['host-path']],
  ['any other drive path', W + 'tools' + S + 'node', {}, ['host-path']],
  ['the home directory of the machine running the check', 'cd /srv/ho' + 'mes/zhangsan/project', { homePattern: ZHANGSAN }, ['host-path']],
  ['an API key in an environment file', 'OPENAI_API' + '_KEY=sk-' + 'a1B2c3D4e5F6'.repeat(4), {}, ['credential']],
  ['a GitHub token', 'gh' + 'p_' + 'a1B2c3D4'.repeat(5), {}, ['credential']],
  ['a JWT in JSON', '{"to' + 'ken": "' + JWT + '"}', {}, ['credential']],
  ['a strong password literal', 'pass' + 'word: "Tr0ub4dor&3"', {}, ['credential']],
  ['a passphrase literal', 'sec' + "ret = 'correcthorsebatterystaple'", {}, ['credential']],
  ['an unquoted password in a configuration file', 'DB_PASS' + 'WORD=Tr0ub4dor&3', { bareLiterals: true }, ['credential']],
  ['a PEM private key', '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----', {}, ['private-key']],
  ['a real session id', ID, {}, ['session-id']],
  // …and what names no machine.
  ['a home directory of a placeholder user', U + 'someone/Library/dsh', {}, []],
  ['a user in angle brackets', U + '<you>/Library/dsh', {}, []],
  ['a variable', U + '$HOME/Library/dsh', {}, []],
  ['a Windows profile directory of a placeholder user', W + 'Users' + S + 'someone' + S + 'dsh', {}, []],
  ['a bare drive prefix, as a pattern is written', 'C:' + '\\\\Users|/x', {}, []],
  ['a URL scheme in escaped form', 'ht' + 'tps:\\\\example.com', {}, []],
  ['the fixture values of the sanitizer tests', 'api' + "Key: 'sk-fixture', password: 'hunter2', token: 'x'", {}, []],
  ['a count of tokens', 'threshold' + 'Tokens: 450000', {}, []],
  ['a comparison of a variable', 'typeof sec' + "ret === 'string'", {}, []],
  ['an identifier assigned in source code', 'const cred' + 'ential = assignedCredential(line)', {}, []],
  ['an unquoted password in source code, where it is not a literal', 'DB_PASS' + 'WORD=Tr0ub4dor&3', {}, []],
  ['a placeholder in a header', 'Authorization: Bearer $DSH_' + 'TOKEN', {}, []],
  ['a fixture session id', 'sess' + 'ion-fixture-0001', {}, []],
  ['the all-zero UUID', 'sess' + 'ion-00000000-0000-0000-0000-000000000000', {}, []],
]

test('every hygiene rule fires on what it exists for and leaves placeholders alone', () => {
  for (const [name, text, options, expected] of FINDINGS) {
    assert.deepEqual(rulesOf(text, options), expected, name)
  }
})

test('a finding names its line, its rule and the key it hangs on', () => {
  const text = ['nothing to see', `cwd: ${U}alice/x`, 'token: 123', `pass${''}word: "Tr0ub4dor&3"`].join('\n')
  const hits = scanText(text)
  assert.deepEqual(hits.map(hit => [hit.rule, hit.line, hit.key]), [['host-path', 2, null], ['credential', 4, 'password']])
  assert.match(hits[0].match, new RegExp(`^${U}alice`), 'the excerpt is the matched text')
})

test('a real session id is tolerated only in the samples and the plan; binary files and dependencies are not read', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-session-relay-packaging-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const file of ['docs/PLAN.md', 'test/fixtures/session-log/session.demo.jsonl', 'README.md', 'src/keep.js']) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), `${ID}\n`)
  }
  mkdirSync(join(root, 'test', 'fixtures', 'session-log'), { recursive: true })
  writeFileSync(join(root, 'test/fixtures/session-log/session.demo.jsonl.zstd'), Buffer.from(`${ID}\0`, 'latin1'), 'binary')
  mkdirSync(join(root, 'node_modules', 'some-dependency'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'some-dependency', 'index.js'), `${ID}\n`)
  const { files, hits } = scanRepository(root)
  assert.equal(files, 4, 'the four text files; the binary one and node_modules are skipped')
  assert.deepEqual(hits.map(hit => [hit.file, hit.rule]), [['README.md', 'session-id'], ['src/keep.js', 'session-id']])
})

test('the home directory of the machine running the check is a host path — a placeholder is not', (t) => {
  const previous = process.env.HOME
  t.after(() => {
    if (previous === undefined) delete process.env.HOME
    else process.env.HOME = previous
  })
  process.env.HOME = '/srv/ho' + 'mes/zhangsan'
  const pattern = machineHomePattern()
  assert.ok(pattern instanceof RegExp, 'a concrete home gives a pattern')
  assert.deepEqual(rulesOf('cd ' + process.env.HOME + '/project'), [], 'outside the usual prefixes it is invisible without the pattern')
  assert.deepEqual(rulesOf('cd ' + process.env.HOME + '/project', { homePattern: pattern }), ['host-path'])
  process.env.HOME = H + 'someone'
  assert.equal(machineHomePattern(), null)
})

test('npm pack --dry-run ships the runtime files and nothing private', (t) => {
  const pack = packManifest()
  if (pack.skipped) {
    t.skip(pack.skipped)
    return
  }
  const { manifest, paths } = pack
  assert.equal(manifest.name, PACKAGE_NAME)
  assert.equal(manifest.filename, `joypatmos-dsh-session-relay-${json('package.json').version}.tgz`, 'npm derives the tarball name from the scoped name and the current version')
  assert.equal(manifest.id, `${PACKAGE_NAME}@${json('package.json').version}`)
  assert.equal(manifest.version, json('package.json').version)
  const required = [
    'package.json', 'index.js', 'client.js', ...srcModules(), 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'icon.svg',
    'docs/DETAIL.md', 'README.md', 'README.en.md', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md', 'LICENSE',
  ]
  for (const file of required) assert.ok(paths.includes(file), `${file} is not packed`)
  assert.ok(paths.includes('src/protocol.js'), 'the host modules are packed whole')
  for (const file of ['docs/PLAN.md', 'test/helpers.mjs', 'test/fixtures/session-log/session.demo.jsonl', 'scripts/check.mjs']) {
    assert.ok(!paths.includes(file), `${file} must not be packed`)
  }
  assert.ok(!paths.some(file => file.startsWith('test/') || file.startsWith('scripts/')), 'neither the tests nor the scripts are shipped')
  assert.equal(manifest.entryCount, paths.length)
  t.diagnostic(`npm pack --dry-run: ${paths.length} files, ${manifest.size} bytes`)
})

/**
 * The manifest `npm pack` would produce — or `{ skipped }` when npm cannot be
 * reached at all (an installation that links this directory and has no npm).
 *
 * `--ignore-scripts` is not optional: `npm pack` runs `prepack` even as a dry
 * run, `prepack` is `npm run check`, and the check runs this very test.
 */
function packManifest() {
  const cli = process.env.npm_execpath
  const command = cli && /npm-cli\.js$/.test(cli) ? [process.execPath, cli] : ['npm']
  const run = spawnSync(command[0], [...command.slice(1), 'pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: command[0] === 'npm' && process.platform === 'win32',
  })
  if (run.error?.code === 'ENOENT') return { skipped: `npm pack is not available here (${run.error.message})` }
  assert.equal(run.status, 0, `npm pack --dry-run exited with ${run.status}\n${run.stderr}`)
  const parsed = JSON.parse(run.stdout.slice(run.stdout.search(/^[{[]/m)))
  const manifest = selectPackManifest(parsed)
  return { manifest, paths: manifest.files.map(file => (typeof file === 'string' ? file : file.path)) }
}

/**
 * The one manifest in the JSON of `npm pack --dry-run --json`. npm 10 and 11
 * print an array of manifests; npm 12 prints an object keyed by package name.
 * Anything else — empty, several packages, a manifest without a file list — is
 * a failure with a message that names the shape, never a silent guess.
 */
export function selectPackManifest(parsed) {
  if (Array.isArray(parsed)) {
    if (parsed.length !== 1) throw new Error(`npm pack --dry-run printed ${parsed.length} manifests (array form), expected exactly 1`)
    return requireManifest(parsed[0], 'the array element')
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const keys = Object.keys(parsed)
    if (keys.length !== 1) throw new Error(`npm pack --dry-run printed an object with ${keys.length} keys (${keys.join(', ') || 'none'}), expected exactly 1 (npm 12 form)`)
    return requireManifest(parsed[keys[0]], `the value of key ${keys[0]}`)
  }
  throw new Error(`npm pack --dry-run printed ${parsed === null ? 'null' : typeof parsed}, expected an array or an object`)
}

function requireManifest(value, where) {
  if (typeof value !== 'object' || value === null || !Array.isArray(value.files)) {
    throw new Error(`npm pack --dry-run: ${where} is not a manifest with a files array`)
  }
  return value
}

test('selectPackManifest reads the array of npm 10/11 and the name-keyed object of npm 12, and refuses every other shape', () => {
  const manifest = { name: '@joypatmos/dsh-session-relay', files: [{ path: 'index.js' }, 'README.md'] }
  assert.equal(selectPackManifest([manifest]), manifest, 'npm 10 and 11 print [manifest]')
  assert.equal(selectPackManifest({ '@joypatmos/dsh-session-relay': manifest }), manifest, 'npm 12 prints { "<name>": manifest }')
  for (const [shape, expected] of [
    ['an empty array', /printed 0 manifests \(array form\)/],
    ['two manifests', /printed 2 manifests \(array form\)/],
    ['an empty object', /object with 0 keys \(none\)/],
    ['an object with two keys', /object with 2 keys \(a, b\)/],
    ['null', /printed null/],
    ['a string', /printed string/],
    ['a manifest without files', /is not a manifest with a files array/],
    ['an array element without files', /is not a manifest with a files array/],
  ]) {
    const parsed = { 'an empty array': [], 'two manifests': [manifest, manifest], 'an empty object': {}, 'an object with two keys': { a: manifest, b: manifest }, null: null, 'a string': 'x', 'a manifest without files': { p: { name: 'p' } }, 'an array element without files': [{ name: 'p' }] }[shape]
    assert.throws(() => selectPackManifest(parsed), expected, shape)
  }
})

/** The newest release heading of the changelog — `## [0.2.0] - 2026-12-10`; `Unreleased` does not count. */
function newestRelease() {
  for (const line of read('CHANGELOG.md').split(/\r?\n/)) {
    const match = /^##\s+\[?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)[\]\s]/.exec(line)
    if (match) return match[1]
  }
  return undefined
}
