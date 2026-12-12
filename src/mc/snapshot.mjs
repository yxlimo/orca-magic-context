// One read of the database turned into exactly what the panel and the status bar item show.
//
// The panel's body is Magic Context's own status view (`src/mc/view.mjs`, a copy of
// packages/plugin/src/shared/status-view.ts built from the data in `src/mc/source.mjs`), so the two
// cannot disagree about which rows a status has. A value Magic Context only knows inside its running
// process is absent here and prints as a dash; nothing is approximated into a number.

import { historianState, statusLine, statusTooltip, toneFor } from './text.mjs'
import { buildStatusView } from './view.mjs'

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
 * The snapshot the panel renders and the status bar mirrors. It carries no raw database rows: a
 * session's text, memories and notes are never read, only counted.
 *
 * `view` is Magic Context's own status view (title, headline, token bar, the sections it draws), so
 * the panel cannot drift from what `/ctx-status` shows. `status` carries the assembled view source
 * (`source`, plus the session row it came from) for callers that need a number rather than a row.
 */
export function buildSnapshot(status, now = Date.now(), { version = '', config = null, storageDir = null } = {}) {
  const session = status.ok ? status.session : null
  const base = {
    ok: status.ok,
    generatedAt: now,
    dbPath: status.dbPath,
    error: status.ok ? null : status.error,
    errors: status.errors ?? [],
    statusLine: statusLine(status, now),
    tone: toneFor(status),
    tooltip: statusTooltip(status),
    session: null,
    view: null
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
      projectPath: session.projectPath,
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
