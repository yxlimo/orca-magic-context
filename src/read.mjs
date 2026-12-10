// The only place this plugin touches Magic Context's database. Read-only, one connection per read.
//
// Every query here is copied from Magic Context's own code so the panel cannot drift from what
// `/ctx-status` and the Pi status line show:
//   - the session row and the historian state: packages/pi-plugin/src/status-line.ts
//   - the counts: packages/plugin/src/plugin/rpc-handlers.ts (buildSidebarSnapshot)
// Magic Context has no out-of-process API (see docs/status-source.md), so reading its database is
// the interface. Nothing here writes, and every query names its columns — session_meta alone has
// 100+ columns and cached BLOBs.

import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Where Magic Context keeps its database, relative to the home directory. */
export const DB_RELATIVE_PATH = '.local/share/cortexkit/magic-context/context.db'

/** The database path a plugin setting can override. */
export function resolveDbPath(setting, home = homedir()) {
  const value = typeof setting === 'string' ? setting.trim() : ''
  return value === '' ? join(home, DB_RELATIVE_PATH) : value
}

/**
 * Opens the database for reading only. A missing file throws here (the caller degrades); a
 * database Magic Context is writing to waits up to three seconds, the way its own read-only
 * helpers do.
 */
function openReadOnly(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  db.exec('pragma busy_timeout = 3000')
  db.exec('pragma query_only = 1')
  return db
}

/**
 * The session row, from Magic Context's own status-line query plus the fields the panel shows.
 *
 * `sessionId` is the agent Orca has focused. That is the only key that can say which row is the
 * panel's own, because the table holds every harness (pi, opencode, omp) and the harness name alone
 * cannot tell two pi sessions apart. When the host cannot name an agent, or the agent is not in this
 * database yet, the fall back is the most recent non-subagent conversation — `pi` first, since that is
 * the harness Orca itself launches, then anything.
 */
function readSessionRow(db, sessionId) {
  const columns = [
    'session_id',
    'harness',
    'last_response_time',
    'last_input_tokens',
    'last_context_percentage',
    'detected_context_limit',
    'system_prompt_tokens',
    'conversation_tokens',
    'tool_call_tokens',
    'memory_block_count',
    'cache_ttl',
    'compartment_in_progress',
    'historian_failure_count',
    'historian_last_failure_at',
    'historian_last_error',
    'last_transform_error'
  ].join(', ')
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    const own = db
      .prepare(`select ${columns} from session_meta where session_id = ?`)
      .get(sessionId)
    if (own) {
      return { ...own, source: 'agent' }
    }
  }
  const forHarness = (harness) =>
    db
      .prepare(
        `select ${columns} from session_meta where coalesce(is_subagent, 0) = 0` +
          `${harness === null ? '' : ' and harness = ?'}` +
          ' order by last_response_time desc limit 1'
      )
      .get(...(harness === null ? [] : [harness]))
  const recent = forHarness('pi') ?? forHarness(null)
  return recent ? { ...recent, source: 'recent' } : null
}

/** A count from a table this plugin does not require: an older database may not have it yet. */
function countOf(db, sql, ...params) {
  try {
    return db.prepare(sql).get(...params)?.count ?? 0
  } catch {
    return 0
  }
}

/**
 * One read of the database as plain data: no formatting, no settings. A missing or unreadable
 * database returns `{ ok: false }` rather than throwing, because the panel shows the failure.
 * `options.sessionId` is the agent Orca has focused, if any; see `readSessionRow`.
 */
export function readStatus(path, options = {}) {
  let db = null
  try {
    db = openReadOnly(path)
    const session = readSessionRow(db, options.sessionId)
    if (!session) {
      return { ok: true, dbPath: path, session: null }
    }

    const sessionId = session.session_id
    const projectPath =
      db.prepare('select project_path from session_projects where session_id = ?').get(sessionId)
        ?.project_path ?? null

    return {
      ok: true,
      dbPath: path,
      session: {
        sessionId,
        harness: session.harness ?? '',
        source: session.source,
        lastResponseTime: session.last_response_time ?? 0,
        inputTokens: session.last_input_tokens ?? 0,
        usagePercentage: session.last_context_percentage ?? 0,
        contextLimit: session.detected_context_limit ?? 0,
        systemPromptTokens: session.system_prompt_tokens ?? 0,
        conversationTokens: session.conversation_tokens ?? 0,
        toolCallTokens: session.tool_call_tokens ?? 0,
        memoryBlockCount: session.memory_block_count ?? 0,
        cacheTtl: session.cache_ttl || '5m',
        compartmentInProgress: Boolean(session.compartment_in_progress),
        historianFailureCount: session.historian_failure_count ?? 0,
        historianLastFailureAt: session.historian_last_failure_at ?? 0,
        historianLastError: session.historian_last_error || null,
        lastTransformError: session.last_transform_error || null,
        projectPath,
        compartmentCount: countOf(
          db,
          'select count(*) as count from compartments where session_id = ?',
          sessionId
        ),
        memoryCount: projectPath
          ? countOf(
              db,
              "select count(*) as count from memories where project_path = ? and status = 'active'",
              projectPath
            )
          : 0,
        sessionNoteCount: countOf(
          db,
          "select count(*) as count from notes where session_id = ? and type = 'session' and status = 'active'",
          sessionId
        ),
        readySmartNoteCount: projectPath
          ? countOf(
              db,
              "select count(*) as count from notes where project_path = ? and type = 'smart' and status = 'ready'",
              projectPath
            )
          : 0,
        pendingOpsCount: countOf(
          db,
          'select count(*) as count from pending_ops where session_id = ?',
          sessionId
        )
      }
    }
  } catch (error) {
    return { ok: false, dbPath: path, error: error instanceof Error ? error.message : String(error) }
  } finally {
    try {
      db?.close()
    } catch {
      // The connection is going out of scope either way.
    }
  }
}
