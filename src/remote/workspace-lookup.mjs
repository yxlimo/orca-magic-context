// Resolves a workspace the plugin host's `workspace.list` does not include.
//
// A plugin worker runs on this machine's Orca plugin service, and that host's `workspace.list` only
// answers for its own local catalog. A paired environment's worktree (a `runtime:<environment>`
// workspace) is therefore missing from that answer even though `workspace.readContext` names it.
// The supported way to ask the paired server is the Orca CLI: `environment list --json` names the
// saved environments and `worktree list --environment <id> --json` names each one's worktrees.
// This module turns those answers into the same row shape `workspace.list` uses, with the
// `runtime:<environment>` host id the remote reader's `--environment` scope needs.
//
// Results are cached for a minute: a poll every few seconds must not spawn two CLI processes each
// time, and a workspace that is not there yet is refreshed at most once per miss window.

import { runCli as defaultRunCli } from './cli.mjs'

const CACHE_TTL_MS = 60_000
const MISS_REFRESH_MS = 30_000
const ENVIRONMENT_TIMEOUT_MS = 10_000
const WORKTREE_TIMEOUT_MS = 10_000
const WORKTREE_LIST_LIMIT = 10_000

/** The same id `workspace.list` gives a worktree: its host-qualified identity when it has one. */
export function pluginWorkspaceId(row) {
  const rawId = typeof row?.id === 'string' ? row.id : ''
  const identityKey =
    typeof row?.identity?.key === 'string' && row.identity.key !== ''
      ? row.identity.key
      : typeof row?.identityKey === 'string' && row.identityKey !== ''
        ? row.identityKey
        : null
  if (identityKey !== null && !rawId.startsWith('folder:')) {
    return `identity:${identityKey}`
  }
  return rawId
}

function shortBranch(branch) {
  return typeof branch === 'string' && branch !== ''
    ? branch.replace(/^refs\/heads\//, '')
    : null
}

function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

function namesMatch(rowName, label) {
  if (rowName === null || label === null) {
    return false
  }
  return rowName === label || rowName.startsWith(`${label}:`)
}

/**
 * One lookup over the saved Orca environments. `runCli` is the seam tests replace; `now` lets a
 * test advance the cache clock.
 */
export function createRemoteWorkspaceLookup({
  runCli = defaultRunCli,
  log = () => {},
  now = () => Date.now(),
  cacheTtlMs = CACHE_TTL_MS,
  missRefreshMs = MISS_REFRESH_MS
} = {}) {
  let cache = null
  let loading = null
  let lastMissRefreshAt = 0
  const loggedErrors = new Map()
  let lastSummary = null

  const logError = (key, message) => {
    if (loggedErrors.get(key) === message) {
      return
    }
    loggedErrors.set(key, message)
    log(message)
  }
  const clearError = (key) => {
    loggedErrors.delete(key)
  }

  const readEnvironmentRows = async () => {
    const environmentAnswer = await runCli(['environment', 'list', '--json'], {
      timeoutMs: ENVIRONMENT_TIMEOUT_MS
    })
    if (environmentAnswer?.ok !== true) {
      logError(
        'environment.list',
        `mc: remote workspace lookup: environment list failed — ${
          environmentAnswer?.error ?? 'orca answered nothing'
        }`
      )
      return { rows: [], environmentCount: 0 }
    }
    clearError('environment.list')
    const environments = Array.isArray(environmentAnswer.result?.environments)
      ? environmentAnswer.result.environments
      : []
    const rows = []
    for (const environment of environments) {
      const environmentId = nonEmptyString(environment?.id)
      if (environmentId === null) {
        continue
      }
      const environmentName = nonEmptyString(environment?.name)
      const worktreeAnswer = await runCli(
        [
          'worktree',
          'list',
          '--environment',
          environmentId,
          '--limit',
          String(WORKTREE_LIST_LIMIT),
          '--json'
        ],
        { timeoutMs: WORKTREE_TIMEOUT_MS }
      )
      if (worktreeAnswer?.ok !== true) {
        logError(
          `worktree.list:${environmentId}`,
          `mc: remote workspace lookup: worktree list on ${
            environmentName ?? environmentId
          } failed — ${worktreeAnswer?.error ?? 'orca answered nothing'}`
        )
        continue
      }
      clearError(`worktree.list:${environmentId}`)
      const worktrees = Array.isArray(worktreeAnswer.result?.worktrees)
        ? worktreeAnswer.result.worktrees
        : []
      for (const worktree of worktrees) {
        const rawId = nonEmptyString(worktree?.id)
        if (rawId === null) {
          continue
        }
        const identityKey = nonEmptyString(worktree?.identity?.key)
        const id = pluginWorkspaceId({ id: rawId, identity: worktree?.identity })
        rows.push({
          id,
          rawId,
          identityKey,
          kind: 'worktree',
          name: nonEmptyString(worktree?.displayName) ?? '',
          displayName: nonEmptyString(worktree?.displayName) ?? '',
          project: null,
          projectId: nonEmptyString(worktree?.repoId),
          path: nonEmptyString(worktree?.path) ?? '',
          branch: shortBranch(worktree?.branch),
          // The environment id is the routing identity: this machine's plugin host reaches the
          // paired server with `--environment <id>`, which the remote reader expects as `runtime:<id>`.
          hostId: `runtime:${environmentId}`,
          environmentId,
          environmentName
        })
      }
    }
    return { rows, environmentCount: environments.length }
  }

  const load = async () => {
    const started = now()
    try {
      const { rows, environmentCount } = await readEnvironmentRows()
      const summary = `${rows.length} worktree(s) across ${environmentCount} environment(s)`
      if (summary !== lastSummary) {
        lastSummary = summary
        log(`mc: remote workspace lookup: ${summary}`)
      }
      return { at: started, rows }
    } catch (error) {
      logError(
        'lookup',
        `mc: remote workspace lookup failed — ${error instanceof Error ? error.message : String(error)}`
      )
      return { at: started, rows: [] }
    }
  }

  const ensure = async (force = false) => {
    if (!force && cache !== null && now() - cache.at < cacheTtlMs) {
      return cache
    }
    if (loading !== null) {
      return loading
    }
    loading = load().then(
      (next) => {
        cache = next
        loading = null
        return next
      },
      (error) => {
        loading = null
        throw error
      }
    )
    return loading
  }

  const match = (rows, { workspaceId, branch, displayName }) => {
    const id = nonEmptyString(workspaceId)
    if (id !== null) {
      const exact = rows.filter(
        (row) => row.id === id || row.rawId === id || row.identityKey === id
      )
      if (exact.length === 1) {
        return exact[0]
      }
      if (exact.length > 1) {
        const labelBranch = shortBranch(branch)
        const labelName = nonEmptyString(displayName)
        const narrowed = exact.filter(
          (row) =>
            (labelBranch === null || row.branch === labelBranch) &&
            (labelName === null || namesMatch(row.displayName, labelName))
        )
        return narrowed.length === 1 ? narrowed[0] : null
      }
    }
    const labelBranch = shortBranch(branch)
    const labelName = nonEmptyString(displayName)
    if (labelBranch === null && labelName === null) {
      return null
    }
    const labelled = rows.filter(
      (row) =>
        (labelBranch === null || row.branch === labelBranch) &&
        (labelName === null || namesMatch(row.displayName, labelName))
    )
    // Labels are only an identity when they name one workspace: two hosts can carry the same
    // project name and branch, and borrowing either one would read the wrong database.
    return labelled.length === 1 ? labelled[0] : null
  }

  const find = async ({ workspaceId = null, branch = null, displayName = null } = {}) => {
    const query = { workspaceId, branch, displayName }
    const cached = await ensure()
    const found = match(cached.rows, query)
    if (found !== null) {
      return found
    }
    if (now() - Math.max(cached.at, lastMissRefreshAt) < missRefreshMs) {
      return null
    }
    lastMissRefreshAt = now()
    const refreshed = await ensure(true)
    return match(refreshed.rows, query)
  }

  return {
    find,
    invalidate: () => {
      cache = null
    }
  }
}
