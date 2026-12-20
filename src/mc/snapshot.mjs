// One read of the database turned into exactly what the panel and the status bar item show.
//
// The panel's body is Magic Context's own status view (`src/mc/view.mjs`, a copy of
// packages/plugin/src/shared/status-view.ts built from the data in `src/mc/source.mjs`), so the two
// cannot disagree about which rows a status has. A value Magic Context only knows inside its running
// process is absent here and prints as a dash; nothing is approximated into a number.

import { historianState, statusLine, statusTooltip, toneFor } from './text.mjs'
import { buildGlobalView, buildProjectView, buildStatusView } from './view.mjs'

/** `just now`, `3m ago`, `2h ago`, `4d ago` — coarse on purpose: the panel refreshes every few seconds. */
export function ageLabel(timestamp, now) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return 'unknown'
  }
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000))
  if (seconds < 60) {
    return 'just now'
  }
  if (seconds < 3600) {
    return `${Math.round(seconds / 60)}m ago`
  }
  if (seconds < 86_400) {
    return `${Math.round(seconds / 3600)}h ago`
  }
  return `${Math.round(seconds / 86_400)}d ago`
}

/**
 * JSON has no `undefined`. Orca parses every panel answer with its own JSON schema, so a row that
 * carries `note: undefined` makes the whole snapshot "answered with a non-JSON value" — the panel
 * then shows nothing at all. Dropping the key is the only safe shape: a key that is absent reads
 * the same as one set to undefined for every consumer, and survives the wire.
 */
function withoutUndefined(value) {
  if (Array.isArray(value)) {
    return value.map(withoutUndefined)
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  const out = {}
  for (const [key, inner] of Object.entries(value)) {
    if (inner !== undefined) {
      out[key] = withoutUndefined(inner)
    }
  }
  return out
}
/**
 * The sessions Magic Context holds for this workspace's project.
 *
 * Unlike a chooser over Orca's panes, this list comes from the database: Magic Context files
 * every conversation under the directory it ran in (`session_projects` → a project identity),
 * so the list belongs to the project and not to whichever panes happen to be open. Each row
 * arrives already filtered to the project, subagent sessions removed and the window applied
 * (`readProject`); all this adds is the age and which row is on screen.
 *
 * `null` only when the project key is unknown: nothing can be listed, and the panel draws no
 * list rather than claiming the project is empty.
 */
export function buildSessions({
  project = null,
  from = null,
  sessions = [],
  total = 0,
  current = null,
  now = Date.now(),
  windowDays = 7
} = {}) {
  if (project === null) {
    return null
  }
  const seen = current !== null ? current.toLowerCase() : null
  return {
    /** Magic Context's project identity for the workspace's directory, e.g. `git:<sha>` or `dir:<hash>`. */
    project,
    /** How the key was obtained: `workspace` (the workspace's directory) or `session` (the session's own binding). */
    from,
    windowDays,
    rows: sessions.map((row) => ({
      id: row.sessionId,
      shortId: row.sessionId.slice(0, 8),
      harness: row.harness ?? null,
      /** The tab name Orca reports for this session; null when neither open tabs nor history name it. */
      title: typeof row.title === 'string' && row.title.trim() !== '' ? row.title.trim() : null,
      /** Where the title came from: an open Orca tab, the session history list, or nowhere. */
      titleSource: row.titleSource ?? 'none',
      age: ageLabel(row.lastResponseTime, now),
      current: seen !== null && row.sessionId.toLowerCase() === seen
    })),
    /** How many sessions in the window the list did not include: the panel says so instead of hiding them. */
    more: Math.max(0, total - sessions.length)
  }
}

/**
 * The snapshot the panel renders and the status bar mirrors. It carries no raw database rows: a
 * session's text, memories and notes are never read, only counted.
 *
 * `view` is Magic Context's own status view (title, headline, token bar, the sections it draws), so
 * the panel cannot drift from what `/ctx-status` shows. `status` carries the assembled view source
 * (`source`, plus the session row it came from) for callers that need a number rather than a row.
 *
 * `sessions` is Magic Context's own session list for this workspace's project (see `buildSessions`);
 * null when the project key is unknown, and the panel then draws no list.
 */
export function buildSnapshot(
  status,
  now = Date.now(),
  {
    version = '',
    sessions = null,
    sessionSource = null,
    orcaSessionId = null,
    workspaceReset = null,
    errors = [],
    project = null,
    projectNotice = null,
    globalStatus = null,
    provenance = null,
    log = null
  } = {}
) {
  const session = status.ok ? status.session : null
  const projectState = project !== null && project !== undefined && project.ok ? project : null
  const noticeForProject =
    projectNotice ??
    (project !== null && project !== undefined && project.ok === false
      ? {
          code: 'project-read-failed',
          message: project.error ?? 'Project-shared Magic Context data could not be read.'
        }
      : null)
  const base = {
    ok: status.ok,
    generatedAt: now,
    dbPath: status.dbPath,
    error: status.ok ? null : status.error,
    errors: mergeErrors(
      [...(status.errors ?? []), ...(project?.errors ?? []), ...(globalStatus?.errors ?? [])],
      errors
    ),
    statusLine: statusLine(status, now),
    tone: toneFor(status),
    tooltip: statusTooltip(status),
    session: null,
    view: null,
    /** Global/user Magic Context information: outside both session folds and the project card. */
    global: globalStatus?.ok ? buildGlobalView(globalStatus, { now }) : null,
    /** Project-wide Magic Context information, shared by every session in the project. */
    project: projectState ? buildProjectView(projectState, { now }) : null,
    /** Why the project card is absent, when a project path was expected but not available. */
    projectNotice: projectState ? null : noticeForProject,
    /** Which host and workspace this snapshot describes, so remote and local panels are never ambiguous. */
    provenance,
    /** Magic Context's log file for this workspace, with the command that follows it. */
    log,
    /** The project's sessions, with the one on screen marked; null when the project is unknown. */
    sessions,
    /**
     * How the session id was obtained: `picked` (the person chose it), `event` (an agent event named
     * it), `context` (this panel's workspace), `focused` (the focused workspace — the panel's own
     * workspace is unknown to this Orca). Null when there is no session to explain.
     */
    sessionSource,
    /**
     * Orca's own id for the same conversation — the one Orca's tab reference shows. Only an agent
     * event carries it (`paneKey`); `agents.list` rows do not, so `null` here means "Orca did not say"
     * rather than "there is none".
     */
    orcaSessionId,
    /**
     * Present once when the worker noticed on its own that the focused workspace moved away from the
     * workspace this panel last reported (a missed `workspace.changed`). The panel then drops its
     * stale workspace and takes the focused workspace's terminal list, so later events and picks use
     * the new project instead of re-pinning the old one. Null on ordinary reads.
     */
    workspaceReset
  }
  if (!session) {
    // No session is a fact the panel shows, with its cause: the panel only ever reports the agent the
    // host named, so "nothing here" has to read as "nothing identified", never as another session.
    return withoutUndefined({ ...base, notice: status.reason ?? null })
  }
  const view = status.source ? buildStatusView(status.source, { now, version }) : null
  return withoutUndefined({
    ...base,
    session: {
      shortId: session.sessionId.slice(0, 8),
      harness: session.harness,
      lastResponseAge: ageLabel(session.lastResponseTime, now),
      contextPercent: session.usagePercentage,
      contextLabel: `${Math.round(session.usagePercentage)}%`,
      historian: historianState(session, now),
      historianFailures: session.historianFailureCount,
      historianLastError: session.historianLastError,
      lastTransformError: session.lastTransformError
    },
    view
  })
}

/**
 * One session's own status, read lazily for a session row the person unfolds. It deliberately
 * carries no project-wide rows: those are drawn once at the panel's bottom, not repeated here.
 */
export function buildSessionDetail(status, now = Date.now(), { version = '' } = {}) {
  if (!status.ok) {
    return { ok: false, sessionId: null, contextPercent: null, view: null, error: status.error ?? 'database read failed' }
  }
  if (!status.session) {
    return {
      ok: false,
      sessionId: null,
      contextPercent: null,
      view: null,
      error: status.reason?.message ?? 'Magic Context has no row for this session'
    }
  }
  return withoutUndefined({
    ok: true,
    sessionId: status.session.sessionId,
    harness: status.session.harness,
    contextPercent: status.session.usagePercentage,
    view: status.source ? buildStatusView(status.source, { now, version }) : null,
    error: null
  })
}

/** Read failures from both reads, without repeating one the other already reported. */
function mergeErrors(primary, extra) {
  const seen = new Set(primary.map((error) => `${error.field}\u0000${error.message}`))
  const merged = [...primary]
  for (const error of extra) {
    const key = `${error.field}\u0000${error.message}`
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(error)
    }
  }
  return merged
}
