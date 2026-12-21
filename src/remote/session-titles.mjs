// Titles for a remote workspace's sessions, from the remote Orca host.
//
// The local plugin host's `agents.list` and `agent.listSessions` describe this computer only, so a
// paired environment's Magic Context sessions would all stay "Untitled session". The supported way
// to ask the remote Orca host is the Orca CLI:
//
//  - `orca agent list --environment <id> --json` names open tabs: title, `orcaSessionId`, and the
//    `worktreeId` the tab belongs to.
//  - `orca search --query "path:<workspace path>" --sort newest --limit 100 --json` reads the remote
//    host's session index. Each hit carries the provider session id (`sessionId`) and its title; a
//    structured chat also names its Orca session id (`structuredSession.sessionId`), which is the
//    link from an open tab's `orcaSessionId` to the provider session it currently runs.
//
// Matching is deliberately strict: only open tabs in the target remote worktree are considered.
// A provider session id is resolved in this order: the current event's provider id, an explicit
// `structuredSession.sessionId` link in the remote index (newest first), the agent row's own
// `providerSessionId`, then — for pi hits that carry no structuredSession — an exact `updatedAt`
// match (milliseconds) against hits in the same workspace, or a unique exact title in that
// workspace as the secondary fallback. Ambiguous or cross-workspace matches are never guessed.
// Results are cached briefly: the panel polls every few seconds and must not spawn two CLI
// processes on every read.

import { runCli as defaultRunCli, scopeArgs } from './cli.mjs'

const CACHE_TTL_MS = 60_000
const FAILURE_TTL_MS = 30_000
const AGENT_LIST_TIMEOUT_MS = 10_000
const SEARCH_TIMEOUT_MS = 15_000
const SEARCH_LIMIT = 100

const clean = (value) => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/** A `path:` query operator for the remote index, quoted when the path has whitespace. */
export function pathQuery(workspacePath) {
  const path = clean(workspacePath)
  if (path === null) return null
  if (!/\s/.test(path)) return `path:${path}`
  if (!path.includes('"')) return `path:"${path}"`
  if (!path.includes("'")) return `path:'${path}'`
  return null
}

/** Whether an `agent list` row belongs to the target remote workspace. */
export function rowMatchesWorkspace(row, workspace) {
  const worktreeId = clean(row?.worktreeId)
  if (worktreeId === null) return false
  for (const candidate of [workspace?.rawId, workspace?.id, workspace?.worktreeId]) {
    if (typeof candidate === 'string' && candidate !== '' && worktreeId === candidate) {
      return true
    }
  }
  const path = clean(workspace?.path)
  if (path === null) return false
  return worktreeId === path || worktreeId.endsWith(`::${path}`)
}
/** Epoch ms for an agent/search timestamp: ms number, numeric string, or ISO string. */
function timestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null
  const text = clean(value)
  if (text === null) return null
  if (/^\d+$/.test(text)) {
    const numeric = Number(text)
    return Number.isFinite(numeric) && numeric > 0 ? numeric : null
  }
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : null
}

/** Normalize a remote directory path for exact workspace comparison. */
function normalizeRemotePath(value) {
  const text = clean(value)
  if (text === null) return null
  let normalized = text.replace(/\\/g, '/')
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, '')
  if (normalized === '') return '/'
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized
}

function hitMatchesWorkspace(hit, workspace) {
  const workspacePath = normalizeRemotePath(workspace?.path)
  const hitCwd = normalizeRemotePath(hit?.cwd)
  return workspacePath !== null && hitCwd !== null && hitCwd === workspacePath
}

function hitMatchesAgent(row, hit) {
  const rowAgent = clean(row?.agent)
  const hitAgent = clean(hit?.agent)
  if (rowAgent === null || hitAgent === null) return true
  return rowAgent.toLowerCase() === hitAgent.toLowerCase()
}
/**
 * One lookup over the remote host's open agents and session index. `runCli` and `now` are seams
 * tests replace; `log` receives one line per failure change, never one per poll.
 */
export function createRemoteSessionTitleLookup({
  runCli = defaultRunCli,
  log = () => {},
  now = () => Date.now(),
  cacheTtlMs = CACHE_TTL_MS,
  failureTtlMs = FAILURE_TTL_MS,
  agentListTimeoutMs = AGENT_LIST_TIMEOUT_MS,
  searchTimeoutMs = SEARCH_TIMEOUT_MS,
  searchLimit = SEARCH_LIMIT
} = {}) {
  const cache = new Map()
  const loggedErrors = new Map()
  const lastSummaries = new Map()

  const logError = (key, message) => {
    if (loggedErrors.get(key) === message) return
    loggedErrors.set(key, message)
    log(message)
  }
  const clearError = (key) => {
    loggedErrors.delete(key)
  }

  const cacheKey = (hostId, workspace) =>
    [hostId, clean(workspace?.rawId) ?? '', clean(workspace?.id) ?? '', clean(workspace?.path) ?? ''].join(
      '\u0000'
    )

  async function fetchOpenAgents(hostId) {
    const answer = await runCli(['agent', 'list', '--json', ...scopeArgs(hostId)], {
      timeoutMs: agentListTimeoutMs
    })
    if (answer?.ok !== true) {
      logError(
        `agent.list:${hostId}`,
        `mc: remote session titles: agent list on ${hostId} failed — ${
          answer?.error ?? 'orca answered nothing'
        }`
      )
      return { ok: false, rows: [] }
    }
    clearError(`agent.list:${hostId}`)
    const agents = Array.isArray(answer.result?.agents) ? answer.result.agents : []
    return { ok: true, rows: agents }
  }

  async function fetchSearchHits(hostId, workspacePath) {
    const query = pathQuery(workspacePath)
    if (query === null) {
      return { ok: false, hits: [], unavailable: 'workspace path is not searchable' }
    }
    const answer = await runCli(
      [
        'search',
        '--query',
        query,
        '--sort',
        'newest',
        '--limit',
        String(searchLimit),
        '--json',
        ...scopeArgs(hostId)
      ],
      { timeoutMs: searchTimeoutMs }
    )
    if (answer?.ok !== true) {
      logError(
        `search:${hostId}`,
        `mc: remote session titles: session search on ${hostId} failed — ${
          answer?.error ?? 'orca answered nothing'
        }`
      )
      return { ok: false, hits: [] }
    }
    const result = answer.result
    if (result?.kind === 'unavailable') {
      const reason = clean(result.reason) ?? 'unavailable'
      logError(
        `search:${hostId}`,
        `mc: remote session titles: session search on ${hostId} is unavailable — ${reason}`
      )
      return { ok: false, hits: [], unavailable: reason }
    }
    if (result?.kind !== 'results' || !Array.isArray(result.hits)) {
      logError(
        `search:${hostId}`,
        `mc: remote session titles: session search on ${hostId} answered ${
          clean(result?.kind) ?? 'no result'
        }`
      )
      return { ok: false, hits: [] }
    }
    clearError(`search:${hostId}`)
    return { ok: true, hits: result.hits }
  }

  async function load(hostId, workspace) {
    const started = now()
    const [agentsAnswer, searchAnswer] = await Promise.all([
      fetchOpenAgents(hostId),
      fetchSearchHits(hostId, workspace?.path ?? '')
    ])
    const ok = agentsAnswer.ok && searchAnswer.ok
    const summary = `open=${agentsAnswer.rows.length} indexed=${searchAnswer.hits.length}`
    const previous = lastSummaries.get(hostId)
    if (previous !== summary) {
      lastSummaries.set(hostId, summary)
      log(`mc: remote session titles ${hostId} — ${summary}`)
    }
    return {
      at: started,
      ok,
      openRows: agentsAnswer.rows,
      hits: searchAnswer.hits
    }
  }

  async function cached(hostId, workspace) {
    const key = cacheKey(hostId, workspace)
    const cached = cache.get(key)
    const ttl = cached?.ok ? cacheTtlMs : failureTtlMs
    if (cached && now() - cached.at < ttl) {
      return cached
    }
    const next = await load(hostId, workspace)
    cache.set(key, next)
    return next
  }

  /**
   * `openAgents` / `historySessions` in the shape `resolveSessionTitles` takes. The current
   * session is linked from the panel's own `orcaSessionId` even when the search index has not
   * caught up with the live tab yet.
   */
  async function get({
    hostId,
    workspace = {},
    currentSessionId = null,
    currentOrcaSessionId = null
  } = {}) {
    const data = await cached(hostId, workspace)
    const orcaToProvider = new Map()
    for (const hit of data.hits) {
      const orcaId = clean(hit?.structuredSession?.sessionId)
      const providerId = clean(hit?.sessionId)
      if (orcaId === null || providerId === null) continue
      const key = orcaId.toLowerCase()
      // The search is newest first: the newest provider session a chat runs is the one its open
      // tab names, not an older conversation that shared the same Orca session id before /clear.
      if (!orcaToProvider.has(key)) {
        orcaToProvider.set(key, providerId)
      }
    }
    const scopedHits = data.hits.filter(
      (hit) => clean(hit?.sessionId) !== null && hitMatchesWorkspace(hit, workspace)
    )
    const providerByFallback = (row) => {
      const rowUpdatedAt = timestampMs(row?.updatedAt)
      if (rowUpdatedAt !== null) {
        const byTimestamp = scopedHits.filter(
          (hit) => timestampMs(hit?.updatedAt) === rowUpdatedAt && hitMatchesAgent(row, hit)
        )
        if (byTimestamp.length === 1) return clean(byTimestamp[0]?.sessionId)
        if (byTimestamp.length === 0) {
          const rowSecond = Math.floor(rowUpdatedAt / 1000)
          const sameSecond = scopedHits.filter((hit) => {
            const hitUpdatedAt = timestampMs(hit?.updatedAt)
            return (
              hitUpdatedAt !== null &&
              Math.floor(hitUpdatedAt / 1000) === rowSecond &&
              hitMatchesAgent(row, hit)
            )
          })
          if (sameSecond.length === 1) return clean(sameSecond[0]?.sessionId)
        }
      }
      const rowTitle = clean(row?.title)
      if (rowTitle !== null) {
        const byTitle = scopedHits.filter(
          (hit) => clean(hit?.title) === rowTitle && hitMatchesAgent(row, hit)
        )
        if (byTitle.length === 1) return clean(byTitle[0]?.sessionId)
      }
      return null
    }
    const currentOrca = clean(currentOrcaSessionId)
    const currentProvider = clean(currentSessionId)
    const openAgents = []
    const focusedCandidates = []
    for (const row of data.openRows) {
      if (!rowMatchesWorkspace(row, workspace)) continue
      const title = clean(row?.title)
      const orcaId = clean(row?.orcaSessionId)
      const isCurrent =
        orcaId !== null && currentOrca !== null && orcaId.toLowerCase() === currentOrca.toLowerCase()
      let providerId = null
      if (isCurrent && currentProvider !== null) {
        // The panel's own event names the live provider session; do not also lend this tab's title
        // to an older provider session the search index may still link to the same Orca chat.
        providerId = currentProvider
      } else if (orcaId !== null) {
        providerId = orcaToProvider.get(orcaId.toLowerCase()) ?? null
      }
      if (providerId === null) {
        providerId = clean(row?.providerSessionId)
      }
      if (providerId === null) {
        providerId = providerByFallback(row)
      }
      if (providerId !== null) {
        const updatedAt = Number(row?.updatedAt)
        const stateStartedAt = Number(row?.stateStartedAt)
        focusedCandidates.push({
          sessionId: providerId,
          agent: clean(row?.agent),
          state: clean(row?.state),
          title,
          orcaSessionId: orcaId,
          stateStartedAt: Number.isFinite(stateStartedAt)
            ? stateStartedAt
            : Number.isFinite(updatedAt)
              ? updatedAt
              : 0
        })
      }
      if (title === null || orcaId === null) continue
      if (providerId !== null) {
        openAgents.push({ sessionId: providerId, title })
      }
    }
    const liveStates = new Set(['working', 'blocked', 'waiting'])
    const liveCandidates = focusedCandidates.filter((candidate) => liveStates.has(candidate.state))
    const pool = liveCandidates.length > 0 ? liveCandidates : focusedCandidates
    const focused =
      pool.length === 0
        ? null
        : pool.reduce((best, candidate) =>
            candidate.stateStartedAt > best.stateStartedAt ? candidate : best
          )
    const historySessions = []
    for (const hit of data.hits) {
      const sessionId = clean(hit?.sessionId)
      const title = clean(hit?.title)
      if (sessionId !== null && title !== null) {
        historySessions.push({ sessionId, title })
      }
    }
    return { openAgents, historySessions, focused }
  }

  return {
    get,
    invalidate: () => {
      cache.clear()
    }
  }
}
