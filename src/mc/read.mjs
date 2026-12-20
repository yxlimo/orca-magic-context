// The only place this plugin touches Magic Context's database. Read-only, one connection per read.
//
// Every query is copied from Magic Context's own code so the panel cannot drift from what its own
// sidebar shows (`packages/plugin/src/plugin/rpc-handlers.ts: buildSidebarSnapshot`) — Magic Context
// has no out-of-process API (docs/status-source.md), so reading its database is the interface.
//
// Nothing here writes, every query names its columns (session_meta alone has 100+ columns and cached
// BLOBs), and every optional read records why it failed instead of reporting a zero: a zero the
// database really holds and a table this database does not have must not look the same in the panel.

import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { buildSource, dreamerFailuresFor, readMagicContextConfig } from './source.mjs'

/** Where Magic Context keeps its database, relative to the home directory. */
export const DB_RELATIVE_PATH = '.local/share/cortexkit/magic-context/context.db'

/**
 * The user profile is global, not per project: Magic Context stores it in `project_state` under this
 * path (`GLOBAL_USER_PROFILE_PROJECT_PATH` in its storage-project-state.ts), so a per-project lookup
 * finds no row and wrongly reports version 0.
 */
const GLOBAL_PROFILE_PROJECT_PATH = '__global__'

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

/** The session row's own columns, in the order Magic Context's status surfaces read them. */
const SESSION_COLUMNS = [
  'session_id',
  'harness',
  'last_response_time',
  'last_input_tokens',
  'last_context_percentage',
  'detected_context_limit',
  // The limit the provider itself reported on the last response: with no catalog entry for the
  // model, it is the only real denominator on disk, and it is the one the percentage was computed
  // against.
  'last_usage_context_limit',
  'detected_context_limit_provenance',
  'last_observed_model_key',
  'system_prompt_tokens',
  'conversation_tokens',
  'tool_call_tokens',
  'memory_block_count',
  'new_work_tokens',
  'total_input_tokens',
  'protected_tokens_effective',
  'prior_boundary_ordinal',
  'times_execute_threshold_reached',
  'cache_ttl',
  'compartment_in_progress',
  'historian_failure_count',
  'historian_last_failure_at',
  'historian_last_error',
  'cached_m0_project_user_profile_version',
  // The status view's own rows: the anchor the last reduce moved to, the pending marker, and the
  // cached m[0]/m[1] text the token attribution is counted from.
  'last_nudge_tokens',
  'pending_compaction_marker_state',
  'cached_m0_bytes',
  'cached_m1_bytes',
  'is_subagent',
  'last_transform_error'
].join(', ')

/**
 * The session row of the one session Orca named for this panel — and nothing else.
 *
 * The panel shows the Magic Context state of the agent the user is looking at, so a session is only
 * ever the one the host identified. There is deliberately no "newest session" fallback: picking a
 * row by `last_response_time` showed the most recently written conversation on the machine, which is
 * a different conversation from the one on screen whenever another agent (or another project) wrote
 * last — and nothing on the panel said so. Without an identification the answer is "no session",
 * with the reason, which is a fact the caller can act on.
 *
 * `is_subagent = 0` would skip historian child sessions, but that filter belongs to any listing, not
 * to a lookup by id: the id the host names is the whole answer.
 */
function readSessionRow(db, candidates, errors) {
  // A column Magic Context added after this database was created must not fail the whole read: an
  // older schema is the normal case, and one missing column used to take the entire panel down.
  const present = new Set(db.prepare('pragma table_info(session_meta)').all().map((column) => column.name))
  const wanted = SESSION_COLUMNS.split(', ')
  const columns = wanted.filter((column) => present.has(column))
  const missing = wanted.filter((column) => !present.has(column))
  if (missing.length > 0) {
    errors.push({
      field: 'sessionColumns',
      message: `this database has no ${missing.join(', ')} (older Magic Context schema)`
    })
  }
  // Every candidate is a form of the one id the host reported (a transcript path, for pi). They are
  // tried in order and the first row wins; an id that matches nothing still matches nothing.
  const lookup = db.prepare(
    `select ${columns.join(', ')} from session_meta where session_id = ? collate nocase`
  )
  for (const candidate of Array.isArray(candidates) ? candidates : [candidates]) {
    if (typeof candidate !== 'string' || candidate.length === 0) {
      continue
    }
    const row = lookup.get(candidate)
    if (row !== undefined && row !== null) {
      return row
    }
  }
  return null
}

/**
 * One optional read. A missing table or column is recorded against its field and the value stays
 * `null`, which the panel renders as `—` next to the reason, never as `0`.
 */
/**
 * How much is in this database at all, and does the session we are showing have anything in it?
 *
 * A panel full of zeros has two very different causes — Magic Context has not written anything yet,
 * or the plugin is looking at a database Magic Context is not writing to (a stale copy, a different
 * home directory) — and the session's own row cannot tell them apart. These totals can, so they go
 * to the log once per start rather than onto the panel.
 */
function readFootprint(db, sessionId, errors) {
  const count = (field, sql, ...params) =>
    attempt(errors, field, null, () => db.prepare(sql).get(...params)?.count ?? 0)

  const footprint = {
    sessions: count('footprintSessions', 'select count(*) as count from session_meta'),
    memories: count('footprintMemories', 'select count(*) as count from memories'),
    compartments: count('footprintCompartments', 'select count(*) as count from compartments'),
    notes: count('footprintNotes', 'select count(*) as count from notes'),
    projects: count('footprintProjects', 'select count(*) as count from session_projects'),
    historianRuns: count('footprintHistorianRuns', 'select count(*) as count from historian_runs')
  }

  // The sessions Magic Context wrote most recently, with what each one has: if the panel picked a
  // session that is empty while another one is not, that is visible here in one line.
  footprint.newest = attempt(errors, 'footprintNewest', null, () =>
    db
      .prepare(
        `select m.session_id as sessionId, m.harness as harness,
                m.last_response_time as lastResponseTime,
                (select count(*) from compartments c where c.session_id = m.session_id) as compartments
           from session_meta m
          where coalesce(m.is_subagent, 0) = 0
          order by m.last_response_time desc
          limit 3`
      )
      .all()
      .map((row) => ({
        sessionId: String(row.sessionId ?? ''),
        harness: String(row.harness ?? ''),
        lastResponseTime: Number(row.lastResponseTime ?? 0),
        compartments: Number(row.compartments ?? 0)
      }))
  )

  footprint.session = attempt(errors, 'footprintSession', null, () => {
    const row = db
      .prepare(
        `select (select count(*) from compartments c where c.session_id = ?) as compartments,
                (select count(*) from tags t where t.session_id = ?) as tags,
                (select count(*) from session_projects p where p.session_id = ?) as projects`
      )
      .get(sessionId, sessionId, sessionId)
    return {
      compartments: Number(row?.compartments ?? 0),
      tags: Number(row?.tags ?? 0),
      projects: Number(row?.projects ?? 0)
    }
  })

  return footprint
}

function attempt(errors, field, fallback, read) {
  try {
    return read() ?? fallback
  } catch (error) {
    errors.push({ field, message: error instanceof Error ? error.message : String(error) })
    return fallback
  }
}

function readCounts(db, sessionId, projectPath, errors) {
  const counts = {}

  counts.compartments = attempt(errors, 'compartments', null, () => {
    const row = db.prepare('select count(*) as count from compartments where session_id = ?').get(sessionId)
    return row?.count ?? 0
  })
  counts.latestCompartment = attempt(errors, 'latestCompartment', null, () => {
    const row = db
      .prepare(
        'select sequence, title, created_at from compartments where session_id = ? order by sequence desc limit 1'
      )
      .get(sessionId)
    if (!row) {
      return null
    }
    return { sequence: row.sequence ?? 0, title: row.title ?? '', createdAt: row.created_at ?? 0 }
  })
  counts.memories = projectPath
    ? attempt(errors, 'memories', null, () => {
        const row = db
          .prepare("select count(*) as count from memories where project_path = ? and status = 'active'")
          .get(projectPath)
        return row?.count ?? 0
      })
    : null
  counts.sessionNotes = attempt(errors, 'sessionNotes', null, () => {
    const row = db
      .prepare(
        "select count(*) as count from notes where session_id = ? and type = 'session' and status = 'active'"
      )
      .get(sessionId)
    return row?.count ?? 0
  })
  counts.smartNotes = projectPath
    ? attempt(errors, 'smartNotes', null, () => {
        const row = db
          .prepare(
            "select count(*) as count from notes where project_path = ? and type = 'smart' and status = 'ready'"
          )
          .get(projectPath)
        return row?.count ?? 0
      })
    : null
  counts.sessionFacts = attempt(errors, 'sessionFacts', null, () => {
    const row = db.prepare('select count(*) as count from session_facts where session_id = ?').get(sessionId)
    return row?.count ?? 0
  })
  // The user-profile block is measured in Magic Context's own process, so its token count is not
  // stored anywhere. Its *version* is: the project's current one, and the one the cached m0 was
  // built from, so a stale profile block is visible from the database alone.
  counts.profileVersion = attempt(errors, 'profileVersion', null, () => {
    const row = db
      .prepare('select project_user_profile_version from project_state where project_path = ?')
      .get(GLOBAL_PROFILE_PROJECT_PATH)
    return row?.project_user_profile_version ?? null
  })

  // Tags are every message part Magic Context numbered: `dropped` ones are what reductions took out
  // of the request, so their token sum is the reduction total its sidebar reports.
  counts.tags = attempt(errors, 'tags', null, () => {
    const rows = db
      .prepare(
        'select status, count(*) as count, coalesce(sum(token_count), 0) as tokens from tags where session_id = ? group by status'
      )
      .all(sessionId)
    const byStatus = { active: 0, dropped: 0, compacted: 0 }
    const tokensByStatus = { active: 0, dropped: 0, compacted: 0 }
    for (const row of rows) {
      const status = String(row.status ?? '')
      if (status in byStatus) {
        byStatus[status] = row.count ?? 0
        tokensByStatus[status] = row.tokens ?? 0
      }
    }
    return {
      counts: byStatus,
      tokens: tokensByStatus,
      total: byStatus.active + byStatus.dropped + byStatus.compacted
    }
  })

  // The status view prints the active tags' byte size next to their count, and the byte total is a
  // per-row sum Magic Context keeps in the tags table.
  counts.activeBytes = attempt(errors, 'activeBytes', null, () => {
    const row = db
      .prepare("select coalesce(sum(byte_size), 0) as bytes from tags where session_id = ? and status = 'active'")
      .get(sessionId)
    return row?.bytes ?? 0
  })
  counts.lastDreamerRunAt = projectPath
    ? attempt(errors, 'lastDreamerRunAt', null, () => {
        const row = db
          .prepare('select max(finished_at) as at from dream_runs where project_path = ?')
          .get(projectPath)
        return row?.at ?? null
      })
    : null


  counts.pendingOps = attempt(errors, 'pendingOps', null, () => {
    const rows = db
      .prepare('select operation, count(*) as count from pending_ops where session_id = ? group by operation')
      .all(sessionId)
    return {
      total: rows.reduce((sum, row) => sum + (row.count ?? 0), 0),
      byOperation: rows.map((row) => ({ operation: String(row.operation ?? ''), count: row.count ?? 0 }))
    }
  })

  counts.historian = attempt(errors, 'historian', null, () => {
    const rows = db
      .prepare('select status, count(*) as count from historian_runs where session_id = ? group by status')
      .all(sessionId)
    const byStatus = { success: 0, failed: 0, noop: 0 }
    for (const row of rows) {
      const status = String(row.status ?? '')
      if (status in byStatus) {
        byStatus[status] = row.count ?? 0
      }
    }
    const last = db
      .prepare(
        'select status, failure_reason, compartments_produced, created_at from historian_runs where session_id = ? order by created_at desc limit 1'
      )
      .get(sessionId)
    return {
      runs: byStatus,
      lastRun: last
        ? {
            status: String(last.status ?? ''),
            failureReason: last.failure_reason || null,
            compartmentsProduced: last.compartments_produced ?? 0,
            at: last.created_at ?? 0
          }
        : null
    }
  })

  // Tool schema cost is measured globally by Magic Context's own hook, keyed by provider/model/agent;
  // the newest measurement group is the one the next request will pay.
  counts.toolDefinitions = attempt(errors, 'toolDefinitions', null, () => {
    const newest = db
      .prepare(
        'select provider_id, model_id, agent_name, max(recorded_at) as at from tool_definition_measurements group by provider_id, model_id, agent_name order by at desc limit 1'
      )
      .get()
    if (!newest) {
      return null
    }
    const sum = db
      .prepare(
        'select count(*) as tools, coalesce(sum(token_count), 0) as tokens from tool_definition_measurements where provider_id = ? and model_id = ? and agent_name = ?'
      )
      .get(newest.provider_id, newest.model_id, newest.agent_name)
    return {
      provider: String(newest.provider_id ?? ''),
      model: String(newest.model_id ?? ''),
      agent: String(newest.agent_name ?? ''),
      tools: sum?.tools ?? 0,
      tokens: sum?.tokens ?? 0,
      recordedAt: newest.at ?? 0
    }
  })

  counts.dream = projectPath
    ? attempt(errors, 'dream', null, () => {
        const row = db
          .prepare(
            'select started_at, finished_at, tasks_succeeded, tasks_failed, smart_notes_surfaced, smart_notes_pending from dream_runs where project_path = ? order by finished_at desc limit 1'
          )
          .get(projectPath)
        return row
          ? {
              startedAt: row.started_at ?? 0,
              finishedAt: row.finished_at ?? 0,
              tasksSucceeded: row.tasks_succeeded ?? 0,
              tasksFailed: row.tasks_failed ?? 0,
              smartNotesSurfaced: row.smart_notes_surfaced ?? 0,
              smartNotesPending: row.smart_notes_pending ?? 0
            }
          : null
      })
    : null

  return counts
}

/**
 * The project-wide facts Magic Context keeps for every session of one project. Read this way when
 * there is no session row (the workspace still names the project): project shared numbers do not
 * depend on picking a conversation.
 */
function readProjectShared(db, projectPath, errors) {
  if (typeof projectPath !== 'string' || projectPath === '') {
    return null
  }
  return {
    projectPath,
    memoryCount: attempt(errors, 'memories', null, () => {
      const row = db
        .prepare("select count(*) as count from memories where project_path = ? and status = 'active'")
        .get(projectPath)
      return row?.count ?? 0
    }),
    readySmartNoteCount: attempt(errors, 'smartNotes', null, () => {
      const row = db
        .prepare("select count(*) as count from notes where project_path = ? and type = 'smart' and status = 'ready'")
        .get(projectPath)
      return row?.count ?? 0
    }),
    lastDreamerRunAt: attempt(errors, 'lastDreamerRunAt', null, () => {
      const row = db.prepare('select max(finished_at) as at from dream_runs where project_path = ?').get(projectPath)
      return row?.at ?? null
    }),
    dreamerFailures: attempt(errors, 'dreamerFailures', null, () => dreamerFailuresFor(db, projectPath))
  }
}

/**
 * One read of the database as plain data: no formatting, no settings. A missing or unreadable
 * database returns `{ ok: false }` rather than throwing, because the panel shows the failure.
 * `options.sessionId` is the session the host identified, and `options.aliases` the other forms of
 * that same id (pi reports a transcript path where this table stores the id inside the name); see
 * `readSessionRow`.
 */
export function readStatus(path, options = {}) {
  let db = null
  const errors = []
  try {
    db = openReadOnly(path)
    // Every form of the one id the host named, most specific first; the first row found wins.
    const candidates = [options.sessionId, ...(Array.isArray(options.aliases) ? options.aliases : [])]
      .filter((id) => typeof id === 'string' && id.length > 0)
    const named = candidates[0] ?? ''
    const session = readSessionRow(db, candidates, errors)
    if (!session) {
      // Two different "no session", and the panel has to say which: nothing identified the agent in
      // front of you, or the agent is identified but Magic Context has not written it yet. Neither is
      // "the newest session on this machine", which is what the panel used to show instead.
      const reason =
        named === ''
          ? {
              code: 'no-session-signal',
              message:
                'Orca did not name the agent in this pane, so there is no session to show. The panel ' +
                'reports the id it is given; it will not guess another session.'
            }
          : {
              code: 'not-written-yet',
              message:
                `Magic Context has no row for session ${named.slice(0, 8)} yet. It writes one when ` +
                'the agent answers the first turn. This is the id as Orca reports it, reduced to the ' +
                'name inside a transcript path; check it against the ids in `mc: db footprint`.'
            }
      return {
        ok: true,
        dbPath: path,
        session: null,
        reason,
        footprint: readFootprint(db, named, errors),
        project: readProjectShared(db, options.projectPath, errors),
        errors
      }
    }

    const sessionId = session.session_id
    const project = attempt(errors, 'projectPath', null, () =>
      db.prepare('select project_path from session_projects where session_id = ?').get(sessionId)
    )
    const projectPath = project?.project_path ?? null
    if (projectPath === null) {
      // Memory and smart-note counts are per project: without the binding they read 0 for a reason
      // the panel has to state, or it looks like this project has no memories at all.
      errors.push({
        field: 'projectPath',
        message: 'no session_projects row for this session, so project-scoped counts are unavailable'
      })
    }

    const result = {
      ok: true,
      dbPath: path,
      errors,
      /** The database as a whole, for the log: it is what tells "empty" from "wrong database". */
      footprint: readFootprint(db, sessionId, errors),
      session: {
        sessionId,
        harness: session.harness ?? '',
        lastResponseTime: session.last_response_time ?? 0,
        inputTokens: session.last_input_tokens ?? 0,
        usagePercentage: session.last_context_percentage ?? 0,
        contextLimit: session.detected_context_limit ?? 0,
        contextLimitProvenance: session.detected_context_limit_provenance || null,
        modelKey: session.last_observed_model_key || null,
        systemPromptTokens: session.system_prompt_tokens ?? 0,
        conversationTokens: session.conversation_tokens ?? 0,
        toolCallTokens: session.tool_call_tokens ?? 0,
        memoryBlockCount: session.memory_block_count ?? 0,
        newWorkTokens: session.new_work_tokens ?? 0,
        totalInputTokens: session.total_input_tokens ?? 0,
        protectedTokens: session.protected_tokens_effective ?? 0,
        boundaryOrdinal: session.prior_boundary_ordinal ?? null,
        executeThresholdHits: session.times_execute_threshold_reached ?? 0,
        cacheTtl: session.cache_ttl || '5m',
        compartmentInProgress: Boolean(session.compartment_in_progress),
        historianFailureCount: session.historian_failure_count ?? 0,
        historianLastFailureAt: session.historian_last_failure_at ?? 0,
        historianLastError: session.historian_last_error || null,
        /** The m0 build's user-profile version: older than the project's means the block is stale. */
        cachedProfileVersion: session.cached_m0_project_user_profile_version ?? null,
        lastTransformError: session.last_transform_error || null,
        projectPath,
        counts: readCounts(db, sessionId, projectPath, errors)
      }
    }
    // The status view's input is assembled here, while the connection is open: the dreamer's failed
    // tasks and the m[0] token attribution are both read from this database.
    result.source = buildSource({
      db,
      row: session,
      counts: result.session.counts,
      storageDir: dirname(path),
      projectPath,
      config: options.config ?? readMagicContextConfig(),
      now: options.now ?? Date.now()
    })
    // Project-wide data is shared by every session of this project; it is not a session's own row.
    // Kept beside the status so the panel can draw it once at the bottom instead of repeating it
    // inside each session's fold.
    result.project =
      projectPath === null
        ? null
        : {
            projectPath,
            memoryCount: result.session.counts.memories,
            readySmartNoteCount: result.session.counts.smartNotes,
            lastDreamerRunAt: result.session.counts.lastDreamerRunAt,
            dreamerFailures: result.source.dreamerFailures
          }
    return result
  } catch (error) {
    return {
      ok: false,
      dbPath: path,
      errors,
      error: error instanceof Error ? error.message : String(error)
    }
  } finally {
    try {
      db?.close()
    } catch {
      // The connection is going out of scope either way.
    }
  }
}

/** How far back the project's session list looks: older sessions would bury the live ones. */
export const PROJECT_WINDOW_DAYS = 7
/** The most session rows one project list hands the panel; `total` carries how many were left out. */
export const PROJECT_SESSION_LIMIT = 20

/**
 * The sessions Magic Context holds for one project — the workspace's session list.
 *
 * This is a listing rule, not a lookup rule: a named session is still read whatever it is (see
 * `readSessionRow`). Here a subagent session is not a conversation a person opens and is left
 * out; sessions whose last response is older than the window are left out, because a busy
 * project accumulates hundreds of rows; and the list is capped newest first, with `total`
 * returned so the panel can say how many it left out.
 */
export function readProject(
  path,
  projectPath,
  { now = Date.now(), windowMs = PROJECT_WINDOW_DAYS * 86_400_000, limit = PROJECT_SESSION_LIMIT } = {}
) {
  if (typeof projectPath !== 'string' || projectPath === '') {
    return { ok: true, path: null, sessions: [], total: 0, errors: [] }
  }
  let db = null
  const errors = []
  try {
    db = openReadOnly(path)
    const since = now - windowMs
    // A column this database predates must not take the list down: the subagent filter is the
    // only thing `is_subagent` is needed for.
    const columns = new Set(db.prepare('pragma table_info(session_meta)').all().map((column) => column.name))
    const subagentFilter = columns.has('is_subagent') ? 'and coalesce(sm.is_subagent, 0) = 0' : ''
    const from = `from session_projects sp
        join session_meta sm on sm.session_id = sp.session_id and sm.harness = sp.harness
       where sp.project_path = ? ${subagentFilter} and sm.last_response_time >= ?`
    const rows = attempt(errors, 'projectSessions', [], () =>
      db
        .prepare(
          `select sp.session_id as sessionId, sp.harness as harness,
                  sm.last_response_time as lastResponseTime,
                  sm.last_context_percentage as usagePercentage
             ${from}
            order by sm.last_response_time desc
            limit ?`
        )
        .all(projectPath, since, limit)
    )
    const total = attempt(errors, 'projectSessionCount', 0, () => {
      const row = db.prepare(`select count(*) as count ${from}`).get(projectPath, since)
      return Number(row?.count ?? 0)
    })
    return {
      ok: true,
      path: projectPath,
      sessions: rows.map((row) => ({
        sessionId: String(row.sessionId ?? ''),
        harness: String(row.harness ?? ''),
        lastResponseTime: Number(row.lastResponseTime ?? 0),
        usagePercentage:
          row.usagePercentage === null || row.usagePercentage === undefined
            ? null
            : Number(row.usagePercentage)
      })),
      total,
      errors
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    errors.push({ field: 'project', message })
    return { ok: false, path: projectPath, sessions: [], total: 0, errors, error: message }
  } finally {
    try {
      db?.close()
    } catch {
      // The connection is going out of scope either way.
    }
  }
}

/**
 * The project Magic Context recorded a session under, from any form of the id the host named.
 *
 * Used when the workspace directory cannot be turned into Magic Context's identity (a remote
 * host, a path this machine cannot reach): the session's own project binding answers the same
 * question. `null` when nothing is bound or the database cannot be opened.
 */
export function projectPathForSession(path, sessionIds) {
  const ids = (Array.isArray(sessionIds) ? sessionIds : [sessionIds]).filter(
    (id) => typeof id === 'string' && id.length > 0
  )
  if (ids.length === 0) {
    return null
  }
  let db = null
  try {
    db = openReadOnly(path)
    const placeholders = ids.map(() => '?').join(', ')
    const row = db
      .prepare(
        `select project_path from session_projects
          where session_id collate nocase in (${placeholders})
          order by updated_at desc limit 1`
      )
      .get(...ids)
    return typeof row?.project_path === 'string' && row.project_path !== '' ? row.project_path : null
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      // The connection is going out of scope either way.
    }
  }
}
