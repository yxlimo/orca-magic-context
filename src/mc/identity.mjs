// Magic Context keys its project-scoped data under an identity derived from the directory a
// session ran in: the repository's root commit for a git checkout, a hash of the path otherwise.
// The panel lists a workspace's sessions by computing the same string from the workspace's
// directory, so this is Magic Context's own derivation (`project-identity.ts`) copied here — a
// different hash or key shape would list nothing, or someone else's project.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** The `dir:` form: md5 of the resolved path's UTF-8 bytes, first 12 hex characters. */
export function directoryIdentity(directory) {
  const hash = createHash('md5').update(resolve(directory), 'utf8').digest('hex').slice(0, 12)
  return `dir:${hash}`
}

/** The nearest ancestor holding a `.git` entry (a directory, or a file in a worktree), or null. */
function gitRootOf(directory) {
  let current = resolve(directory)
  for (;;) {
    if (existsSync(join(current, '.git'))) {
      return current
    }
    const parent = dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
}

/** `git rev-list --max-parents=0 HEAD` in `directory`; throws when git fails (unborn repo, no git). */
function gitRootCommits(directory) {
  const result = spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
    cwd: directory,
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    throw new Error(result.stderr || `git exited with status ${result.status}`)
  }
  return result.stdout
}

/**
 * `git:<root commit>` at `root`, or null: an unborn repository, a host without git, or output git
 * did not hash all fall back to the directory hash rather than inventing an identity.
 */
function gitIdentityAt(root, runGit) {
  try {
    const output = String(runGit(root) ?? '')
    const roots = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[0-9a-f]{40}$/i.test(line))
      .map((line) => line.toLowerCase())
      .sort()
    // Grafted histories may have several roots; git's listing order is not stable, so take the
    // smallest by sorting rather than trusting whichever came first.
    return roots.length > 0 ? `git:${roots[0]}` : null
  } catch {
    return null
  }
}

/**
 * The project identity Magic Context would record for sessions run in `directory`: the root
 * commit of the containing repository when there is one, else `dir:<hash>` of the resolved path.
 *
 * `cache` keeps one answer per resolved directory so a poll reading several workspaces does not
 * repeat git invocations; `runGit` is the seam tests use instead of spawning git.
 */
export function projectIdentityForDirectory(
  directory,
  { runGit = gitRootCommits, cache = new Map() } = {}
) {
  const key = resolve(directory)
  if (cache.has(key)) {
    return cache.get(key)
  }
  let identity = null
  const root = gitRootOf(key)
  if (root !== null) {
    identity = gitIdentityAt(root, runGit)
  }
  if (identity === null) {
    identity = directoryIdentity(key)
  }
  cache.set(key, identity)
  return identity
}
