/**
 * Workspace matching: path.relative boundaries, project-id at any depth,
 * subagent exclusion and the cache.
 */

import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { CACHE_LIMIT, WorkspaceMatcher, createdAtOf, findProjectRoot, isSubagentHeader, pathWithin, projectIdPattern } from '../src/workspaces.js'
import { PROJECT_ID, tempHome } from './helpers.mjs'

function pathRule(path, extra = {}) {
  return { id: 'ws', match: 'path', path, label: 'ws', ...extra }
}

test('path rules use path.relative: a sibling sharing the string prefix does not match', () => {
  const base = tempHome('ws-path')
  const root = join(base, 'foo')
  mkdirSync(join(root, 'sub'), { recursive: true })
  mkdirSync(join(base, 'foobar'), { recursive: true })
  const matcher = new WorkspaceMatcher()
  matcher.configure([pathRule(root)])
  assert.equal(matcher.match(root).matched, true, 'the root itself matches')
  const sub = matcher.match(join(root, 'sub'))
  assert.equal(sub.matched, true)
  assert.equal(sub.workspaceId, 'ws')
  assert.equal(sub.root, root)
  assert.equal(sub.match, 'path')
  assert.equal(matcher.match(join(base, 'foobar')).matched, false, '/a/foobar is not below /a/foo')
  assert.equal(matcher.match(join(root, '..', 'foobar')).matched, false)
  assert.equal(matcher.match(root + 'bar').matched, false)
  // `..` is only a parent as a whole segment.
  assert.equal(pathWithin('/srv/foo', '/srv/foo'), true)
  assert.equal(pathWithin('/srv/foo', '/srv/foo/..foo'), true)
  assert.equal(pathWithin('/srv/foo', '/srv/foo/..'), false)
  assert.equal(pathWithin('/srv/foo', '/srv/foo/../bar'), false)
  // A removed rule stops matching immediately.
  matcher.configure([])
  assert.equal(matcher.match(join(root, 'sub')).matched, false)
  assert.equal(matcher.match(join(root, 'sub')).reason, 'no-rules')
})

test('unmatched sessions carry a reason', () => {
  const matcher = new WorkspaceMatcher()
  matcher.configure([pathRule('/srv/relay')])
  assert.deepEqual(matcher.match(undefined), { matched: false, reason: 'no-cwd' })
  assert.deepEqual(matcher.match(''), { matched: false, reason: 'no-cwd' })
  assert.deepEqual(matcher.match('/srv/other'), { matched: false, reason: 'no-workspace-rule' })
})

test('the default project marker matches a cwd at any depth and reports the project root', () => {
  const base = tempHome('ws-project')
  const root = join(base, 'clone', 'project')
  mkdirSync(join(root, 'a', 'b', 'c', 'd'), { recursive: true })
  writeFileSync(join(root, 'project.yaml'), `# fixture\nproject:\n  id: ${PROJECT_ID}\n`)
  const matcher = new WorkspaceMatcher()
  matcher.configure(defaultConfig().workspaces)
  const hit = matcher.match(join(root, 'a', 'b', 'c', 'd'))
  assert.equal(hit.matched, true)
  assert.equal(hit.workspaceId, 'legacy-project')
  assert.equal(hit.root, root, 'the directory holding project.yaml is the root')
  assert.equal(hit.match, 'project-id')
  assert.equal(matcher.match(join(base, 'elsewhere')).matched, false)
  assert.equal(matcher.match(base).matched, false, 'the marker is not inherited downward')
  // Another project id does not match the default rule.
  writeFileSync(join(base, 'other.yaml'), `project:\n  id: ${PROJECT_ID}\n`)
  const other = join(base, 'other-project')
  mkdirSync(join(other, 'deep'), { recursive: true })
  writeFileSync(join(other, 'project.yaml'), 'project:\n  id: another-project\n')
  assert.equal(matcher.match(join(other, 'deep')).matched, false)
})

function defaultConfig() {
  return { workspaces: [{ id: 'legacy-project', match: 'project-id', projectId: PROJECT_ID, label: PROJECT_ID }] }
}

test('the marker must be the id value, not a substring', () => {
  const base = tempHome('ws-marker')
  mkdirSync(base, { recursive: true })
  writeFileSync(join(base, 'project.yaml'), `project:\n  id: ${PROJECT_ID}-fork\n  title: ${PROJECT_ID}\n`)
  const matcher = new WorkspaceMatcher()
  matcher.configure(defaultConfig().workspaces)
  assert.equal(matcher.match(base).matched, false, 'a longer id and a title mention do not count')
  // A negative answer is cached for a short while; start from a fresh matcher.
  writeFileSync(join(base, 'project.yaml'), `project:\n  id:   ${PROJECT_ID}   \n`)
  assert.equal(projectIdPattern(PROJECT_ID).test(`  id: ${PROJECT_ID}\n`), true, 'surrounding whitespace is tolerated')
  assert.equal(projectIdPattern(PROJECT_ID).test(`id: ${PROJECT_ID}-fork`), false)
  const fresh = new WorkspaceMatcher()
  fresh.configure(defaultConfig().workspaces)
  assert.equal(fresh.match(base).matched, true)
})

test('the nearest ancestor wins and rule order breaks ties', () => {
  const base = tempHome('ws-nested')
  mkdirSync(join(base, 'outer', 'inner'), { recursive: true })
  writeFileSync(join(base, 'outer', 'project.yaml'), 'project:\n  id: outer-project\n')
  writeFileSync(join(base, 'outer', 'inner', 'project.yaml'), 'project:\n  id: inner-project\n')
  const matcher = new WorkspaceMatcher()
  matcher.configure([
    { id: 'outer', match: 'project-id', projectId: 'outer-project' },
    { id: 'inner', match: 'project-id', projectId: 'inner-project' },
  ])
  const hit = matcher.match(join(base, 'outer', 'inner'))
  assert.equal(hit.workspaceId, 'inner')
  assert.equal(hit.root, join(base, 'outer', 'inner'))
  assert.equal(matcher.match(join(base, 'outer')).workspaceId, 'outer')
  // Two rules satisfied by the same manifest: the first configured rule wins.
  matcher.configure([
    { id: 'second', match: 'project-id', projectId: 'inner-project' },
    { id: 'first', match: 'project-id', projectId: 'inner-project' },
  ])
  assert.equal(matcher.match(join(base, 'outer', 'inner')).workspaceId, 'second')
  assert.equal(findProjectRoot(join(base, 'outer', 'inner'), matcher.rules).rule.workspaceId, 'second')
})

test('a path rule and a project-id rule coexist; invalid rules are ignored', () => {
  const base = tempHome('ws-mixed')
  const root = join(base, 'p')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'project.yaml'), `project:\n  id: ${PROJECT_ID}\n`)
  const matcher = new WorkspaceMatcher()
  const count = matcher.configure([
    { match: 'path', path: 'relative/not-absolute' },
    { match: 'project-id', projectId: '' },
    null,
    { id: 'by-path', path: root },
  ])
  assert.equal(count, 1)
  assert.equal(matcher.match(root).workspaceId, 'by-path', 'path rules are tested before project markers')
})

test('subagent sessions are recognised from the header', () => {
  assert.equal(isSubagentHeader({ cwd: '/srv' }), false)
  assert.equal(isSubagentHeader({ parentSession: 'session-parent' }), true)
  assert.equal(isSubagentHeader({ origin: 'subagent' }), true)
  assert.equal(isSubagentHeader({ delegationDepth: 2 }), false, 'depth alone is not a parent')
  assert.equal(isSubagentHeader(undefined), false)
})

test('the cache is bounded and cleared when the rules change', () => {
  const base = tempHome('ws-cache')
  mkdirSync(base, { recursive: true })
  const matcher = new WorkspaceMatcher()
  matcher.configure([pathRule(base)])
  assert.equal(matcher.match(join(base, 'one')).matched, true)
  for (let index = 0; index < CACHE_LIMIT * 2; index += 1) matcher.match(join(base, 'dir', String(index)))
  assert.ok(matcher.cache.size <= CACHE_LIMIT, 'the cache stays bounded')
  // A new project.yaml is picked up once the rules change (cache cleared)…
  mkdirSync(join(base, 'marker'), { recursive: true })
  writeFileSync(join(base, 'marker', 'project.yaml'), `project:\n  id: ${PROJECT_ID}\n`)
  matcher.configure([...defaultConfig().workspaces])
  assert.equal(matcher.match(join(base, 'marker', 'deep')).matched, true)
  // …and a negative answer is not cached forever. The clock-driven matcher
  // has to observe the miss *before* the marker appears: a matcher with an
  // empty cache always answers from the filesystem.
  const late = join(base, 'late')
  mkdirSync(late, { recursive: true })
  let clock = Date.now()
  const timed = new WorkspaceMatcher({ now: () => clock })
  timed.configure(defaultConfig().workspaces)
  assert.equal(timed.match(late).matched, false)
  assert.equal(matcher.match(late).matched, false)
  writeFileSync(join(late, 'project.yaml'), `project:\n  id: ${PROJECT_ID}\n`)
  // Installing rules (even the same ones again) drops every cached answer,
  // so a negative result of an older rule set is never reused.
  matcher.configure(defaultConfig().workspaces)
  assert.equal(matcher.cache.size, 0, 'configure() empties the cache')
  assert.equal(matcher.match(late).matched, true, 'a stale negative answer does not survive a rule change')
  // Without a rule change the negative answer is reused inside its TTL…
  assert.equal(timed.match(late).matched, false, 'a stale negative answer is reused inside its TTL')
  clock += 30_000
  assert.equal(timed.match(late).matched, false, '…up to and including the 30 second mark')
  // …and expires afterwards.
  clock += 1_000
  assert.equal(timed.match(late).matched, true, 'and expires after 30 seconds')
  // A positive answer has no TTL: it is dropped only by a rule change.
  rmSync(join(late, 'project.yaml'))
  clock += 3_600_000
  assert.equal(timed.match(late).matched, true, 'a hit stays cached until the rules change')
  timed.clear()
  assert.equal(timed.match(late).matched, false)
  rmSync(base, { recursive: true, force: true })
})

test('createdAtOf accepts numbers and ISO strings', () => {
  assert.equal(createdAtOf({ createdAt: 1_765_000_000_000 }), 1_765_000_000_000)
  assert.equal(createdAtOf({ createdAt: '2026-12-01T00:00:00.000Z' }), Date.parse('2026-12-01T00:00:00.000Z'))
  assert.equal(createdAtOf({ createdAt: 'not a date' }), undefined)
  assert.equal(createdAtOf({}), undefined)
  assert.equal(createdAtOf(undefined), undefined)
})
