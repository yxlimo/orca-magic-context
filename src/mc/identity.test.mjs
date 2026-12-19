// The workspace → Magic Context project key derivation: the same string Magic Context's own
// resolver (`project-identity.ts`) files project-scoped data under. If this drifts, the panel's
// session list is empty or, worse, names a different project's sessions.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

import { directoryIdentity, projectIdentityForDirectory } from './identity.mjs'

/** A fresh throwaway directory, removed when the test ends. */
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-mc-identity-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A directory with a `.git` marker, so the git branch is entered without a real repository. */
function withGitMarker(t) {
  const dir = tempDir(t)
  writeFileSync(join(dir, '.git'), 'gitdir: nowhere\n')
  return dir
}

/** A hash of the resolved path, computed the way Magic Context's directoryFallback does. */
const expectedDirIdentity = (dir) =>
  `dir:${createHash('md5').update(resolve(dir), 'utf8').digest('hex').slice(0, 12)}`

const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0

/** Runs git in `dir`; commits are made without depending on the operator's git config. */
function git(dir, args) {
  const result = spawnSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: dir }
  })
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

test('a directory that is not a repository hashes its resolved path', (t) => {
  const dir = tempDir(t)
  assert.equal(directoryIdentity(dir), expectedDirIdentity(dir))
  assert.equal(projectIdentityForDirectory(dir), `dir:${createHash('md5').update(resolve(dir), 'utf8').digest('hex').slice(0, 12)}`)
  // A trailing slash names the same directory, and the same identity.
  assert.equal(directoryIdentity(`${dir}/`), directoryIdentity(dir))
})

test('without a `.git` anywhere the directory hash is the whole answer, and git is never spawned', (t) => {
  const dir = tempDir(t)
  let calls = 0
  const runGit = () => {
    calls += 1
    return ''
  }
  const cache = new Map()
  assert.equal(projectIdentityForDirectory(dir, { runGit, cache }), directoryIdentity(dir))
  assert.equal(projectIdentityForDirectory(dir, { runGit, cache }), directoryIdentity(dir))
  assert.equal(calls, 0, 'git must not be spawned for an ordinary directory')
})

test('with a `.git` marker, several root commits resolve to the lowest one in any listing order', (t) => {
  const dir = withGitMarker(t)
  // Simulates a grafted history: git's own enumeration order varies, the identity must not.
  const listings = [
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n1111111111111111111111111111111111111111\n',
    '1111111111111111111111111111111111111111\nbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n'
  ]
  for (const listing of listings) {
    const identity = projectIdentityForDirectory(dir, { runGit: () => listing, cache: new Map() })
    assert.equal(identity, 'git:1111111111111111111111111111111111111111')
  }
})

test('git failing (unborn repository, no git) or answering no hash falls back to the directory hash', (t) => {
  const dir = withGitMarker(t)
  const runGit = () => {
    throw new Error("fatal: ambiguous argument 'HEAD'")
  }
  assert.equal(projectIdentityForDirectory(dir, { runGit, cache: new Map() }), directoryIdentity(dir))
  // Output git did not give a hash for is treated the same way.
  assert.equal(
    projectIdentityForDirectory(dir, { runGit: () => 'not a hash\n', cache: new Map() }),
    directoryIdentity(dir)
  )
})

test('a repository is keyed on its root commit, not HEAD, and a nested directory shares it', (t) => {
  if (!hasGit) {
    t.skip('git is not installed on this machine')
    return
  }
  const repo = tempDir(t)
  git(repo, ['init', '-q'])
  // An unborn repository has no root commit: Magic Context falls back to the directory hash.
  assert.equal(projectIdentityForDirectory(repo, { cache: new Map() }), directoryIdentity(repo))

  const commit = (message) =>
    git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', message])
  commit('one')
  const root = git(repo, ['rev-parse', 'HEAD'])
  assert.equal(projectIdentityForDirectory(repo, { cache: new Map() }), `git:${root}`)

  // A nested directory resolves through the repository above it, as Magic Context does.
  const nested = join(repo, 'a', 'b')
  mkdirSync(nested, { recursive: true })
  assert.equal(projectIdentityForDirectory(nested, { cache: new Map() }), `git:${root}`)

  // A second commit moves HEAD; the identity stays on the root commit.
  commit('two')
  assert.notEqual(git(repo, ['rev-parse', 'HEAD']), root)
  assert.equal(projectIdentityForDirectory(repo, { cache: new Map() }), `git:${root}`)
})
