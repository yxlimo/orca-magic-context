// Session rows are shown by their Orca tab name, never by a short id.
//
// Orca names a session in two places, and neither covers the other:
//  - `agents.list` rows carry the open pane's tab title, but only for agents a pane runs now;
//  - `agent.listSessions` (Host API 1.9, `history:read`) carries titles for past sessions in Orca's
//    Agent Session History on this computer — its own name, or a stand-in such as the start of the
//    first message.
// An open tab wins when both know a session. A session neither source can name keeps `null` and the
// panel says "Untitled session" — it never falls back to an id.
import { sessionIdsFor } from './host-session.mjs'

const clean = (value) => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function titleIndex(rows, source) {
  const index = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    const title = clean(row?.title)
    if (title === null) continue
    for (const id of sessionIdsFor(row.sessionId)) {
      const key = id.toLowerCase()
      if (!index.has(key)) index.set(key, { title, source })
    }
  }
  return index
}

/**
 * Adds `title` and `titleSource` (`open` | `history` | `none`) to project session rows, matching
 * Orca's forms of a session id against Magic Context's own id through the same normaliser the
 * session lookup uses.
 */
export function resolveSessionTitles(rows, { openAgents = [], historySessions = [] } = {}) {
  const open = titleIndex(openAgents, 'open')
  const history = titleIndex(historySessions, 'history')
  return rows.map((row) => {
    let found = null
    for (const id of sessionIdsFor(row.sessionId)) {
      const key = id.toLowerCase()
      found = open.get(key) ?? history.get(key) ?? null
      if (found !== null) break
    }
    return { ...row, title: found?.title ?? null, titleSource: found?.source ?? 'none' }
  })
}

/** How many listed rows each source named, for the diagnostic log line. */
export function titleCounts(rows) {
  let open = 0
  let history = 0
  let missing = 0
  for (const row of rows) {
    if (row.titleSource === 'open') open += 1
    else if (row.titleSource === 'history') history += 1
    else missing += 1
  }
  return { open, history, missing }
}
