// The query plan and the assemblers behind every Magic Context read.
//
// The same plan runs in two places: against the local database through `node:sqlite`, and on a
// remote Orca environment through a small helper script that speaks this plan and sends the rows
// back as JSON (`src/remote/`). Keeping the SQL and the assembly here, rather than writing a second
// reader for remote hosts, is what keeps both paths showing the same numbers.
//
// Nothing here writes, every query names its columns, and every optional read records why it failed
// instead of reporting a zero: a zero the database really holds and a table this database does not
// have must not look the same in the panel.

import { DatabaseSync } from 'node:sqlite'
import { dirname } from 'node:path'

import { m0BlockTokens } from './m0.mjs'
import { parseJsonc } from './config.mjs'
import {
  buildSource,
  readMagicContextConfig,
  readMagicContextConfigState
} from './source.mjs'

const GLOBAL_PROFILE_PROJECT_PATH = '__global__'
const GLOBAL_TICK_FAILURE_KEY = 'dreamer_tick_last_failure'

/** Every session-scoped query addresses the one session the host named, by any of its id forms. */
const MATCH = `(select session_id from session_meta
  where session_id collate nocase in (:c0, :c1, :c2)
  order by case
    when session_id collate nocase = :c0 then 0
    when session_id collate nocase = :c1 then 1
    when session_id collate nocase = :c2 then 2
    else 3 end
  limit 1)`


/** A session whose model key contains `subagent` is a subagent run even when `is_subagent` is 0. */
const NOT_SUBAGENT_MODEL = "lower(coalesce(sm.last_observed_model_key, '')) not like '%subagent%'"
function query(sql) {
  const paramNames = [...new Set([...sql.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))]
  return { sql, paramNames }
}

/** The whole read plan: id -> SQL. One execution answers every panel section for one moment. */
export const QUERIES = {
  sessionColumns: query('pragma table_info(session_meta)'),
  sessionRow: query(
    'select * from session_meta where session_id collate nocase in (:c0, :c1, :c2)'
  ),
  projectBinding: query(
    `select project_path from session_projects
      where session_id collate nocase in (:c0, :c1, :c2)
      order by updated_at desc limit 1`
  ),

  footprintSessions: query('select count(*) as count from session_meta'),
  footprintMemories: query('select count(*) as count from memories'),
  footprintCompartments: query('select count(*) as count from compartments'),
  footprintNotes: query('select count(*) as count from notes'),
  footprintProjects: query('select count(*) as count from session_projects'),
  footprintHistorianRuns: query('select count(*) as count from historian_runs'),
  footprintNewest: query(
    `select m.session_id as sessionId, m.harness as harness,
            m.last_response_time as lastResponseTime,
            (select count(*) from compartments c where c.session_id = m.session_id) as compartments
       from session_meta m
      where coalesce(m.is_subagent, 0) = 0
      order by m.last_response_time desc
      limit 3`
  ),
  footprintSession: query(
    `select (select count(*) from compartments c where c.session_id = ${MATCH}) as compartments,
            (select count(*) from tags t where t.session_id = ${MATCH}) as tags,
            (select count(*) from session_projects p where p.session_id = ${MATCH}) as projects`
  ),

  compartments: query(`select count(*) as count from compartments where session_id = ${MATCH}`),
  latestCompartment: query(
    `select sequence, title, created_at from compartments
      where session_id = ${MATCH}
      order by sequence desc limit 1`
  ),
  sessionNotes: query(
    `select count(*) as count from notes
      where session_id = ${MATCH} and type = 'session' and status = 'active'`
  ),
  sessionFacts: query(`select count(*) as count from session_facts where session_id = ${MATCH}`),
  tags: query(
    `select status, count(*) as count, coalesce(sum(token_count), 0) as tokens
       from tags where session_id = ${MATCH} group by status`
  ),
  activeBytes: query(
    `select coalesce(sum(byte_size), 0) as bytes
       from tags where session_id = ${MATCH} and status = 'active'`
  ),
  pendingOps: query(
    `select operation, count(*) as count from pending_ops
      where session_id = ${MATCH} group by operation`
  ),
  historianByStatus: query(
    `select status, count(*) as count from historian_runs
      where session_id = ${MATCH} group by status`
  ),
  historianLast: query(
    `select status, failure_reason, compartments_produced, created_at
       from historian_runs where session_id = ${MATCH}
      order by created_at desc limit 1`
  ),
  toolDefinitions: query(
    `with s as (
       select last_observed_model_key as mk from session_meta where session_id = ${MATCH}
     ),
     newest as (
       select t.provider_id as provider_id, t.model_id as model_id,
              t.agent_name as agent_name, max(t.recorded_at) as at
         from tool_definition_measurements t, s
        where s.mk is not null
          and instr(s.mk, '/') > 1 and instr(s.mk, '/') < length(s.mk)
          and t.provider_id = substr(s.mk, 1, instr(s.mk, '/') - 1)
          and t.model_id = substr(s.mk, instr(s.mk, '/') + 1)
        group by t.provider_id, t.model_id, t.agent_name
        order by at desc limit 1
     )
     select n.provider_id, n.model_id, n.agent_name, n.at,
            (select count(*) from tool_definition_measurements t
              where t.provider_id = n.provider_id and t.model_id = n.model_id
                and t.agent_name = n.agent_name) as tools,
            (select coalesce(sum(token_count), 0) from tool_definition_measurements t
              where t.provider_id = n.provider_id and t.model_id = n.model_id
                and t.agent_name = n.agent_name) as tokens
       from newest n`
  ),

  dreamerSchedule: query(
    `select task, last_run_at, last_status, last_error
       from task_schedule_state where project_path = :projectPath order by task`
  ),
  memories: query(
    `select count(*) as count from memories
      where project_path = :projectPath and status in ('active', 'permanent')
        and (expires_at is null or expires_at > :now)`
  ),
  memoryCategories: query(
    `select category, count(*) as count from memories
      where project_path = :projectPath and status in ('active', 'permanent')
        and (expires_at is null or expires_at > :now)
      group by category order by count desc, category asc`
  ),
  memoryImportance: query(
    `select case
              when coalesce(importance, 50) >= 80 then '80-100'
              when coalesce(importance, 50) >= 60 then '60-79'
              when coalesce(importance, 50) >= 40 then '40-59'
              when coalesce(importance, 50) >= 20 then '20-39'
              else '0-19' end as band,
            count(*) as count,
            sum(case when classified_at is null then 1 else 0 end) as unclassified
       from memories
      where project_path = :projectPath and status = 'active'
      group by band`
  ),
  memoryImportanceLegacy: query(
    `select case
              when coalesce(importance, 50) >= 80 then '80-100'
              when coalesce(importance, 50) >= 60 then '60-79'
              when coalesce(importance, 50) >= 40 then '40-59'
              when coalesce(importance, 50) >= 20 then '20-39'
              else '0-19' end as band,
            count(*) as count
       from memories
      where project_path = :projectPath and status = 'active'
      group by band`
  ),
  smartNotes: query(
    `select status, count(*) as count from notes
      where project_path = :projectPath and type = 'smart' and status in ('ready', 'pending')
      group by status`
  ),
  projectDocs: query(
    'select count(*) as count from project_key_files where project_path = :projectPath'
  ),
  projectDocsVersion: query(
    'select version from project_key_files_version where project_path = :projectPath'
  ),
  primers: query(
    `select count(*) as active, max(last_observed_at) as lastObservedAt from primers
      where project_path = :projectPath and status = 'active'`
  ),
  primersStale: query(
    `select count(*) as count from primers
      where project_path = :projectPath and status = 'active'
        and (answer is null or trim(answer) = '' or answer_refreshed_at is null
             or last_observed_at > answer_refreshed_at)`
  ),
  projectState: query(
    `select project_memory_epoch, project_user_profile_version, updated_at
       from project_state where project_path = :projectPath`
  ),
  backlogUnmapped: query(
    `select count(*) as count from memories m
      where m.project_path = :projectPath and m.status in ('active', 'permanent')
        and (m.expires_at is null or m.expires_at > :now)
        and not exists (select 1 from memory_verifications v where v.memory_id = m.id)`
  ),
  backlogMapped: query(
    `select count(*) as count from memories m
      where m.project_path = :projectPath and m.status in ('active', 'permanent')
        and (m.expires_at is null or m.expires_at > :now)
        and exists (select 1 from memory_verifications v
                     where v.memory_id = m.id and v.file_path is not null and v.file_path <> '')`
  ),
  backlogUnverified: query(
    `select count(distinct m.id) as count from memories m
       join memory_verifications v on v.memory_id = m.id
      where m.project_path = :projectPath and m.status in ('active', 'permanent')
        and (m.expires_at is null or m.expires_at > :now)
        and v.file_path is not null and v.file_path <> ''
        and coalesce(v.verified_at, 0) = 0`
  ),
  backlogUnclassified: query(
    `select count(*) as count from memories
      where project_path = :projectPath and status in ('active', 'permanent')
        and (expires_at is null or expires_at > :now)
        and classified_at is null`
  ),
  backlogPrimerCandidates: query(
    'select count(*) as count from primer_candidates where project_path = :projectPath'
  ),
  embeddingRegistration: query(
    `select provider_identity, model_id, chunk_model_id, generation, updated_at
       from embedding_registrations where project_path = :projectPath`
  ),
  embeddingMemories: query(
    `select count(*) as total,
            sum(case when exists (
              select 1 from memory_embeddings e
                join embedding_registrations r on r.project_path = :projectPath
               where e.memory_id = m.id and e.model_id = r.model_id
            ) then 1 else 0 end) as embedded
       from memories m
      where m.project_path = :projectPath and m.status in ('active', 'permanent')`
  ),
  embeddingCommits: query(
    `select count(*) as total,
            sum(case when exists (
              select 1 from git_commit_embeddings e
                join embedding_registrations r on r.project_path = :projectPath
               where e.sha = gc.sha and e.model_id = r.model_id
            ) then 1 else 0 end) as embedded
       from git_commits gc
      where gc.project_path = :projectPath`
  ),

  userProfileActive: query("select count(*) as count from user_memories where status = 'active'"),
  userProfileVersion: query(
    `select project_user_profile_version from project_state where project_path = '${GLOBAL_PROFILE_PROJECT_PATH}'`
  ),
  dreamerTickFailure: query(
    `select value from schema_migrations_meta where key = '${GLOBAL_TICK_FAILURE_KEY}'`
  ),

  projectSessions: query(
    `select sp.session_id as sessionId, sp.harness as harness,
            sm.last_response_time as lastResponseTime,
            sm.last_context_percentage as usagePercentage
       from session_projects sp
       join session_meta sm on sm.session_id = sp.session_id and sm.harness = sp.harness
      where sp.project_path = :projectPath
        and coalesce(sm.is_subagent, 0) = 0
        and ${NOT_SUBAGENT_MODEL}
        and sm.last_response_time >= :since
      order by sm.last_response_time desc
      limit :limit`
  ),
  projectSessionCount: query(
    `select count(*) as count
       from session_projects sp
       join session_meta sm on sm.session_id = sp.session_id and sm.harness = sp.harness
      where sp.project_path = :projectPath
        and coalesce(sm.is_subagent, 0) = 0
        and ${NOT_SUBAGENT_MODEL}
        and sm.last_response_time >= :since`
  ),
  projectSessionsAll: query(
    `select sp.session_id as sessionId, sp.harness as harness,
            sm.last_response_time as lastResponseTime,
            sm.last_context_percentage as usagePercentage
       from session_projects sp
       join session_meta sm on sm.session_id = sp.session_id and sm.harness = sp.harness
      where sp.project_path = :projectPath
        and ${NOT_SUBAGENT_MODEL}
        and sm.last_response_time >= :since
      order by sm.last_response_time desc
      limit :limit`
  ),
  projectSessionCountAll: query(
    `select count(*) as count
       from session_projects sp
       join session_meta sm on sm.session_id = sp.session_id and sm.harness = sp.harness
      where sp.project_path = :projectPath
        and ${NOT_SUBAGENT_MODEL}
        and sm.last_response_time >= :since`
  ),
  projectListFlagOnly: query(
    `select sp.session_id as sessionId, sp.harness as harness,
            sm.last_response_time as lastResponseTime,
            sm.last_context_percentage as usagePercentage
       from session_projects sp
       join session_meta sm on sm.session_id = sp.session_id and sm.harness = sp.harness
      where sp.project_path = :projectPath
        and coalesce(sm.is_subagent, 0) = 0
        and sm.last_response_time >= :since
      order by sm.last_response_time desc
      limit :limit`
  ),
  projectListCountFlagOnly: query(
    `select count(*) as count
       from session_projects sp
       join session_meta sm on sm.session_id = sp.session_id and sm.harness = sp.harness
      where sp.project_path = :projectPath
        and coalesce(sm.is_subagent, 0) = 0
        and sm.last_response_time >= :since`
  ),
  projectListBare: query(
    `select sp.session_id as sessionId, sp.harness as harness,
            sm.last_response_time as lastResponseTime,
            sm.last_context_percentage as usagePercentage
       from session_projects sp
       join session_meta sm on sm.session_id = sp.session_id and sm.harness = sp.harness
      where sp.project_path = :projectPath
        and sm.last_response_time >= :since
      order by sm.last_response_time desc
      limit :limit`
  ),
  projectListCountBare: query(
    `select count(*) as count
       from session_projects sp
       join session_meta sm on sm.session_id = sp.session_id and sm.harness = sp.harness
      where sp.project_path = :projectPath
        and sm.last_response_time >= :since`
  )
}

/** The plan as plain JSON, for the remote helper scripts. */
export function queryBundle() {
  return QUERIES
}

/** The named parameters every query in the plan reads. */
export function queryParams(options = {}) {
  const sessionIds = [options.sessionId, ...(Array.isArray(options.aliases) ? options.aliases : [])]
    .filter((id) => typeof id === 'string' && id.length > 0)
  const candidates = [sessionIds[0] ?? '', sessionIds[1] ?? '', sessionIds[2] ?? '']
  const now = options.now ?? Date.now()
  const windowMs = options.windowMs ?? 7 * 86_400_000
  const limit = options.limit ?? 20
  return {
    c0: candidates[0],
    c1: candidates[1],
    c2: candidates[2],
    projectPath: typeof options.projectPath === 'string' ? options.projectPath : '',
    now,
    since: now - windowMs,
    limit
  }
}

function subset(queryDef, params) {
  const values = {}
  for (const name of queryDef.paramNames) {
    values[name] = params[name]
  }
  return values
}

/**
 * Runs the whole plan on one open connection. A query that fails becomes `{ error }` under its id
 * and never stops the others: an older Magic Context schema loses one field, not the panel.
 */
export function executeQueries(db, params) {
  const results = {}
  for (const [id, queryDef] of Object.entries(QUERIES)) {
    try {
      const rows = db.prepare(queryDef.sql).all(subset(queryDef, params))
      results[id] = {
        rows: id === 'sessionRow' ? rows.map(sanitizeSessionRow) : rows
      }
    } catch (error) {
      results[id] = { error: error instanceof Error ? error.message : String(error) }
    }
  }
  return results
}

/** Keeps only the columns the panel and assemblers use; cached BLOBs become __m0Tokens. */
function sanitizeSessionRow(row) {
  const tokens = m0BlockTokens({
    m0Bytes: row.cached_m0_bytes,
    m1Bytes: row.cached_m1_bytes
  })
  const copy = {}
  for (const column of SESSION_PAYLOAD_COLUMNS) {
    if (Object.prototype.hasOwnProperty.call(row, column)) copy[column] = row[column]
  }
  copy.__m0Tokens = tokens
  return copy
}

function openReadOnly(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  db.exec('pragma busy_timeout = 3000')
  db.exec('pragma query_only = 1')
  return db
}

/** Opens the database once, runs the plan once, and returns the raw query answers. */
export function readPanelData(path, options = {}) {
  let db = null
  try {
    db = openReadOnly(path)
    const queries = executeQueries(db, queryParams(options))
    return { ok: true, dbPath: path, queries }
  } catch (error) {
    return {
      ok: false,
      dbPath: path,
      queries: {},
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

function queryError(raw, id) {
  const result = raw?.[id]
  if (!result || typeof result.error === 'string') {
    return result?.error ?? 'query did not run'
  }
  return null
}

function rowsOf(raw, id) {
  return raw?.[id]?.rows ?? []
}

function attemptQuery(raw, id, errors, field = id, fallback = null, transform = (rows) => rows) {
  const message = queryError(raw, id)
  if (message !== null) {
    errors.push({ field, message })
    return fallback
  }
  return transform(rowsOf(raw, id)) ?? fallback
}

export const SESSION_COLUMNS = [
  'session_id',
  'harness',
  'last_response_time',
  'last_input_tokens',
  'last_context_percentage',
  'detected_context_limit',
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
  'last_nudge_tokens',
  'pending_compaction_marker_state',
  'cached_m0_bytes',
  'cached_m1_bytes',
  'is_subagent',
  'last_transform_error'
]

/** The session_meta columns that are actually shipped to the panel (no cached BLOBs). */
export const SESSION_PAYLOAD_COLUMNS = SESSION_COLUMNS.filter(
  (column) => column !== 'cached_m0_bytes' && column !== 'cached_m1_bytes'
)

function parseTickFailure(value) {
  if (typeof value !== 'string' || value === '') return null
  try {
    const parsed = JSON.parse(value)
    if (parsed === null || typeof parsed !== 'object') return null
    if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) return null
    if (typeof parsed.stage !== 'string' || typeof parsed.message !== 'string') return null
    return { at: parsed.at, stage: parsed.stage, message: parsed.message }
  } catch {
    return null
  }
}

function assembleFootprint(raw, errors, sessionId) {
  const count = (id, field = id) =>
    attemptQuery(raw, id, errors, field, null, (rows) => rows[0]?.count ?? 0)

  const footprint = {
    sessions: count('footprintSessions'),
    memories: count('footprintMemories'),
    compartments: count('footprintCompartments'),
    notes: count('footprintNotes'),
    projects: count('footprintProjects'),
    historianRuns: count('footprintHistorianRuns')
  }

  footprint.newest = attemptQuery(raw, 'footprintNewest', errors, 'footprintNewest', null, (rows) =>
    rows.map((row) => ({
      sessionId: String(row.sessionId ?? ''),
      harness: String(row.harness ?? ''),
      lastResponseTime: Number(row.lastResponseTime ?? 0),
      compartments: Number(row.compartments ?? 0)
    }))
  )

  footprint.session = attemptQuery(raw, 'footprintSession', errors, 'footprintSession', null, (rows) => {
    const row = rows[0] ?? {}
    return {
      compartments: Number(row.compartments ?? 0),
      tags: Number(row.tags ?? 0),
      projects: Number(row.projects ?? 0)
    }
  })

  return footprint
}

function assembleCounts(raw, errors) {
  const counts = {}

  counts.compartments = attemptQuery(raw, 'compartments', errors, 'compartments', null, (rows) =>
    rows[0]?.count ?? 0
  )
  counts.latestCompartment = attemptQuery(
    raw,
    'latestCompartment',
    errors,
    'latestCompartment',
    null,
    (rows) => {
      const row = rows[0]
      if (!row) return null
      return {
        sequence: row.sequence ?? 0,
        title: row.title ?? '',
        createdAt: row.created_at ?? 0
      }
    }
  )
  counts.sessionNotes = attemptQuery(raw, 'sessionNotes', errors, 'sessionNotes', null, (rows) =>
    rows[0]?.count ?? 0
  )
  counts.sessionFacts = attemptQuery(raw, 'sessionFacts', errors, 'sessionFacts', null, (rows) =>
    rows[0]?.count ?? 0
  )

  counts.tags = attemptQuery(raw, 'tags', errors, 'tags', null, (rows) => {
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

  counts.activeBytes = attemptQuery(raw, 'activeBytes', errors, 'activeBytes', null, (rows) =>
    rows[0]?.bytes ?? 0
  )

  counts.pendingOps = attemptQuery(raw, 'pendingOps', errors, 'pendingOps', null, (rows) => ({
    total: rows.reduce((sum, row) => sum + (row.count ?? 0), 0),
    byOperation: rows.map((row) => ({
      operation: String(row.operation ?? ''),
      count: row.count ?? 0
    }))
  }))

  const historianByStatusError = queryError(raw, 'historianByStatus')
  const historianLastError = queryError(raw, 'historianLast')
  if (historianByStatusError !== null || historianLastError !== null) {
    errors.push({ field: 'historian', message: historianByStatusError ?? historianLastError })
    counts.historian = null
  } else {
    const byStatus = { success: 0, failed: 0, noop: 0 }
    for (const row of rowsOf(raw, 'historianByStatus')) {
      const status = String(row.status ?? '')
      if (status in byStatus) {
        byStatus[status] = row.count ?? 0
      }
    }
    const last = rowsOf(raw, 'historianLast')[0] ?? null
    counts.historian = {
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
  }

  counts.toolDefinitions = attemptQuery(raw, 'toolDefinitions', errors, 'toolDefinitions', null, (rows) => {
    const newest = rows[0]
    if (!newest) return null
    return {
      provider: String(newest.provider_id ?? ''),
      model: String(newest.model_id ?? ''),
      agent: String(newest.agent_name ?? ''),
      tools: newest.tools ?? 0,
      tokens: newest.tokens ?? 0,
      recordedAt: newest.at ?? 0
    }
  })

  return counts
}

function chooseSessionRow(raw, candidates) {
  const rows = rowsOf(raw, 'sessionRow')
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue
    const lower = candidate.toLowerCase()
    const found = rows.find(
      (row) => typeof row.session_id === 'string' && row.session_id.toLowerCase() === lower
    )
    if (found) return found
  }
  return null
}

/**
 * Session-scoped assembly from raw query answers. `options` carries the id candidates, config,
 * catalog and clock; nothing here looks at project or global fields.
 */
export function assembleStatus(raw, options = {}) {
  const errors = []
  const candidates = [options.sessionId, ...(Array.isArray(options.aliases) ? options.aliases : [])]
    .filter((id) => typeof id === 'string' && id.length > 0)
  const named = candidates[0] ?? ''

  const columns = attemptQuery(raw, 'sessionColumns', errors, 'sessionColumns', [], (rows) =>
    rows.map((column) => column.name)
  )
  const present = new Set(columns)
  const missing = SESSION_COLUMNS.filter((column) => !present.has(column))
  if (missing.length > 0) {
    errors.push({
      field: 'sessionColumns',
      message: `this database has no ${missing.join(', ')} (older Magic Context schema)`
    })
  }

  const sessionRowError = queryError(raw, 'sessionRow')
  if (sessionRowError !== null) {
    return {
      ok: false,
      dbPath: options.path,
      errors,
      error: sessionRowError
    }
  }

  const session = chooseSessionRow(raw, candidates)
  if (!session) {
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
      dbPath: options.path,
      session: null,
      reason,
      footprint: assembleFootprint(raw, errors, named),
      errors
    }
  }

  const sessionId = session.session_id
  const modelKey = session.last_observed_model_key || null
  const result = {
    ok: true,
    dbPath: options.path,
    errors,
    footprint: assembleFootprint(raw, errors, sessionId),
    session: {
      sessionId,
      harness: session.harness ?? '',
      lastResponseTime: session.last_response_time ?? 0,
      inputTokens: session.last_input_tokens ?? 0,
      usagePercentage: session.last_context_percentage ?? 0,
      contextLimit: session.detected_context_limit ?? 0,
      contextLimitProvenance: session.detected_context_limit_provenance || null,
      modelKey,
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
      cachedProfileVersion: session.cached_m0_project_user_profile_version ?? null,
      lastTransformError: session.last_transform_error || null,
      counts: assembleCounts(raw, errors)
    }
  }
  result.source = buildSource({
    row: session,
    counts: result.session.counts,
    storageDir: options.storageDir ?? (options.path ? dirname(options.path) : ''),
    config: options.config ?? null,
    catalog: options.catalog,
    now: options.now ?? Date.now()
  })
  return result
}

/** Project-scoped assembly: it only needs a project path, never a session. */
export function assembleProjectStatus(raw, options = {}) {
  const projectPath = options.projectPath
  if (typeof projectPath !== 'string' || projectPath === '') {
    return null
  }
  const errors = []
  const config = options.config ?? null
  const smartNotesEnabled = config?.smart_notes?.enabled !== false
  const trackableTask = (task) => smartNotesEnabled || task !== 'evaluate-smart-notes'

  const scheduleRows = attemptQuery(raw, 'dreamerSchedule', errors, 'dreamerSchedule', null)
  const lastDreamerRunAt =
    scheduleRows === null
      ? null
      : scheduleRows.reduce((latest, row) => {
          const at = Number(row.last_run_at ?? 0)
          return Number.isFinite(at) && at > latest ? at : latest
        }, 0) || null
  const dreamerFailing =
    scheduleRows === null
      ? null
      : scheduleRows
          .filter(
            (row) =>
              trackableTask(String(row.task ?? '')) &&
              row.last_status === 'failed' &&
              typeof row.last_error === 'string' &&
              row.last_error !== ''
          )
          .map((row) => ({ task: String(row.task ?? ''), error: row.last_error }))
  const dreamerSkipped =
    scheduleRows === null
      ? null
      : scheduleRows
          .filter(
            (row) =>
              trackableTask(String(row.task ?? '')) &&
              row.last_status === 'skipped' &&
              typeof row.last_error === 'string' &&
              row.last_error !== ''
          )
          .map((row) => `${row.task}: ${row.last_error}`)

  const memoriesActive = attemptQuery(raw, 'memories', errors, 'memories', null, (rows) =>
    rows[0]?.count ?? 0
  )
  const memoryCategories = attemptQuery(
    raw,
    'memoryCategories',
    errors,
    'memoryCategories',
    null,
    (rows) =>
      rows.map((row) => ({
        category: String(row.category ?? ''),
        count: Number(row.count ?? 0)
      }))
  )
  let memoryImportance = null
  const importanceError = queryError(raw, 'memoryImportance')
  let importanceRows = null
  if (importanceError === null) {
    importanceRows = rowsOf(raw, 'memoryImportance')
  } else if (/no such column:\s*classified_at/i.test(importanceError)) {
    const legacyError = queryError(raw, 'memoryImportanceLegacy')
    if (legacyError === null) {
      importanceRows = rowsOf(raw, 'memoryImportanceLegacy').map((row) => ({
        ...row,
        unclassified: null
      }))
    } else {
      errors.push({ field: 'memoryImportance', message: legacyError })
    }
  } else {
    errors.push({ field: 'memoryImportance', message: importanceError })
  }
  if (importanceRows !== null) {
    const bands = { '0-19': 0, '20-39': 0, '40-59': 0, '60-79': 0, '80-100': 0 }
    let unclassified = 0
    let knowsUnclassified = true
    for (const row of importanceRows) {
      const band = String(row.band ?? '')
      if (band in bands) {
        bands[band] += Number(row.count ?? 0)
      }
      if (row.unclassified === null || row.unclassified === undefined) {
        knowsUnclassified = false
      } else {
        unclassified += Number(row.unclassified ?? 0)
      }
    }
    memoryImportance = { bands, unclassified: knowsUnclassified ? unclassified : null }
  }

  const smartNoteCounts = attemptQuery(raw, 'smartNotes', errors, 'smartNotes', null, (rows) => {
    const counts = { ready: 0, pending: 0 }
    for (const row of rows) {
      const status = String(row.status ?? '')
      if (status in counts) counts[status] = Number(row.count ?? 0)
    }
    return counts
  })
  const smartNotesReady = smartNoteCounts === null ? null : smartNoteCounts.ready
  const smartNotesPending = smartNoteCounts === null ? null : smartNoteCounts.pending

  const primerCounts = attemptQuery(raw, 'primers', errors, 'primers', null, (rows) => {
    const row = rows[0]
    if (!row) return { active: 0, lastObservedAt: null }
    const lastObservedAt =
      row.lastObservedAt === null || row.lastObservedAt === undefined
        ? null
        : Number(row.lastObservedAt)
    return { active: Number(row.active ?? 0), lastObservedAt }
  })
  const primersActive = primerCounts === null ? null : primerCounts.active
  const primersLastObservedAt = primerCounts === null ? null : primerCounts.lastObservedAt
  const primersStale = attemptQuery(raw, 'primersStale', errors, 'primersStale', null, (rows) =>
    rows[0] ? Number(rows[0].count ?? 0) : 0
  )

  const projectState = attemptQuery(raw, 'projectState', errors, 'projectState', null, (rows) => {
    const row = rows[0]
    if (!row) return null
    return {
      memoryEpoch: Number(row.project_memory_epoch ?? 0),
      profileVersion: Number(row.project_user_profile_version ?? 0),
      updatedAt: Number(row.updated_at ?? 0)
    }
  })

  const backlogUnmapped = attemptQuery(raw, 'backlogUnmapped', errors, 'backlogUnmapped', null, (rows) =>
    rows[0] ? Number(rows[0].count ?? 0) : 0
  )
  const backlogMapped = attemptQuery(raw, 'backlogMapped', errors, 'backlogMapped', null, (rows) =>
    rows[0] ? Number(rows[0].count ?? 0) : 0
  )
  const backlogUnverified = attemptQuery(
    raw,
    'backlogUnverified',
    errors,
    'backlogUnverified',
    null,
    (rows) => (rows[0] ? Number(rows[0].count ?? 0) : 0)
  )
  let backlogUnclassified = null
  const unclassifiedError = queryError(raw, 'backlogUnclassified')
  if (unclassifiedError === null) {
    backlogUnclassified = Number(rowsOf(raw, 'backlogUnclassified')[0]?.count ?? 0)
  } else if (!/no such column:\s*classified_at/i.test(unclassifiedError)) {
    errors.push({ field: 'backlogUnclassified', message: unclassifiedError })
  }
  const backlogPrimerCandidates = attemptQuery(
    raw,
    'backlogPrimerCandidates',
    errors,
    'backlogPrimerCandidates',
    null,
    (rows) => (rows[0] ? Number(rows[0].count ?? 0) : 0)
  )

  const embeddingRegistration = attemptQuery(
    raw,
    'embeddingRegistration',
    errors,
    'embeddingRegistration',
    null,
    (rows) => {
      const row = rows[0]
      if (!row) return null
      return {
        providerIdentity: String(row.provider_identity ?? ''),
        modelId: String(row.model_id ?? ''),
        chunkModelId: String(row.chunk_model_id ?? ''),
        generation: Number(row.generation ?? 0),
        updatedAt: Number(row.updated_at ?? 0)
      }
    }
  )
  const embeddingMemories = attemptQuery(
    raw,
    'embeddingMemories',
    errors,
    'embeddingMemories',
    null,
    (rows) => {
      const row = rows[0]
      return {
        embedded: Number(row?.embedded ?? 0),
        total: Number(row?.total ?? 0)
      }
    }
  )
  const embeddingCommits = attemptQuery(
    raw,
    'embeddingCommits',
    errors,
    'embeddingCommits',
    null,
    (rows) => {
      const row = rows[0]
      return {
        embedded: Number(row?.embedded ?? 0),
        total: Number(row?.total ?? 0)
      }
    }
  )
  const embedding =
    embeddingRegistration === null
      ? null
      : {
          modelId: embeddingRegistration.modelId,
          chunkModelId: embeddingRegistration.chunkModelId,
          providerIdentity: embeddingRegistration.providerIdentity,
          generation: embeddingRegistration.generation,
          updatedAt: embeddingRegistration.updatedAt,
          memories: embeddingMemories,
          commits: embeddingCommits
        }

  const backlogFor = (pending, total) =>
    pending === null || total === null ? null : { pending, total }
  const dreamerBacklog = {
    'map-memories': backlogFor(backlogUnmapped, memoriesActive),
    verify: backlogFor(backlogUnverified, backlogMapped),
    'verify-broad': null,
    curate: null,
    'compress-cues': null,
    'classify-memories': backlogFor(
      memoriesActive === null || backlogUnclassified === null
        ? null
        : memoriesActive >= 10
          ? backlogUnclassified
          : 0,
      memoriesActive
    ),
    retrospective: null,
    'maintain-docs': null,
    'evaluate-smart-notes': smartNotesEnabled
      ? backlogFor(smartNotesPending, smartNotesPending)
      : null,
    'review-user-memories': null,
    'promote-primers': backlogFor(backlogPrimerCandidates, backlogPrimerCandidates),
    'refresh-primers': backlogFor(primersStale, primersActive)
  }

  return {
    ok: true,
    dbPath: options.path,
    projectPath,
    errors,
    memoriesActive,
    memoryCategories,
    memoryImportance,
    smartNotesReady,
    smartNotesPending,
    projectDocsFiles: attemptQuery(raw, 'projectDocs', errors, 'projectDocs', null, (rows) =>
      rows[0]?.count ?? 0
    ),
    projectDocsVersion: attemptQuery(
      raw,
      'projectDocsVersion',
      errors,
      'projectDocsVersion',
      null,
      (rows) => (rows[0] ? Number(rows[0].version ?? 0) : null)
    ),
    primersActive,
    primersLastObservedAt,
    primersStale,
    projectState,
    lastDreamerRunAt,
    dreamerFailing,
    dreamerSkipped,
    dreamerBacklog,
    embedding
  }
}

/** Global / user / runtime assembly: no session or project key anywhere. */
export function assembleGlobalStatus(raw, options = {}) {
  const configState =
    options.configState ??
    (options.config !== undefined
      ? { ok: true, exists: true, config: options.config, error: null }
      : readMagicContextConfigState())
  const config = configState.ok
    ? { status: 'loaded', error: null }
    : configState.exists
      ? { status: 'error', error: configState.error ?? 'config could not be read' }
      : { status: 'missing', error: null }
  const errors = []

  const activeCount = attemptQuery(
    raw,
    'userProfileActive',
    errors,
    'userProfileActive',
    null,
    (rows) => rows[0]?.count ?? 0
  )
  const version = attemptQuery(raw, 'userProfileVersion', errors, 'userProfileVersion', null, (rows) =>
    rows[0] ? Number(rows[0].project_user_profile_version ?? 0) : null
  )
  let tickFailure = null
  const tickError = queryError(raw, 'dreamerTickFailure')
  if (tickError !== null) {
    // An older database has no schema_migrations_meta at all: that is "no recorded failure", not
    // a broken read. Any other failure is recorded like every other optional read.
    if (!/no such table:\s*schema_migrations_meta/i.test(tickError)) {
      errors.push({ field: 'dreamerTickFailure', message: tickError })
    }
  } else {
    const row = rowsOf(raw, 'dreamerTickFailure')[0] ?? null
    tickFailure = parseTickFailure(row?.value)
  }

  return {
    ok: true,
    dbPath: options.path,
    errors,
    config,
    userProfile: { activeCount, version },
    tickFailure
  }
}

/** Project session list assembly, filtered to non-subagents when the schema has the column. */
export function assembleProject(raw, options = {}) {
  const projectPath = options.projectPath
  if (typeof projectPath !== 'string' || projectPath === '') {
    return { ok: true, path: null, sessions: [], total: 0, errors: [] }
  }
  const errors = []
  const columns = new Set(
    queryError(raw, 'sessionColumns') === null
      ? rowsOf(raw, 'sessionColumns').map((column) => column.name)
      : []
  )
  const hasSubagentFlag = columns.has('is_subagent')
  const hasModelKey = columns.has('last_observed_model_key')
  const [rowsId, countId] =
    hasSubagentFlag && hasModelKey
      ? ['projectSessions', 'projectSessionCount']
      : !hasSubagentFlag && hasModelKey
        ? ['projectSessionsAll', 'projectSessionCountAll']
        : hasSubagentFlag
          ? ['projectListFlagOnly', 'projectListCountFlagOnly']
          : ['projectListBare', 'projectListCountBare']

  const rows = attemptQuery(raw, rowsId, errors, 'projectSessions', [])
  const total = attemptQuery(raw, countId, errors, 'projectSessionCount', 0, (countRows) =>
    Number(countRows[0]?.count ?? 0)
  )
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
}

function parseConfigFile(file) {
  if (!file || file.exists !== true || typeof file.text !== 'string') {
    return { ok: false, exists: file?.exists === true, config: null, error: file?.error ?? null }
  }
  try {
    const parsed = parseJsonc(file.text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, exists: true, config: null, error: 'config is not a JSON object' }
    }
    return { ok: true, exists: true, config: parsed, error: null }
  } catch (error) {
    return {
      ok: false,
      exists: true,
      config: null,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

function parseJsonFile(file) {
  if (!file || file.exists !== true || typeof file.text !== 'string') return null
  try {
    const parsed = JSON.parse(file.text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Turns a remote helper's answer into the same panel pieces the local reader produces. The helper
 * already ran this exact query plan; this only assembles what came back.
 */
export function assembleRemotePanel(raw, options = {}) {
  if (!raw || raw.ok !== true) {
    const error = raw?.error ?? 'the remote reader did not answer'
    const dbPath = raw?.dbPath ?? options.path ?? ''
    const configState = parseConfigFile(raw?.files?.config)
    return {
      ok: false,
      dbPath,
      error,
      version: parseJsonFile(raw?.files?.version)?.version ?? '',
      projectPath: raw?.projectPath ?? null,
      projectFrom: raw?.projectFrom ?? null,
      tmpdir: typeof raw?.files?.tmpdir === 'string' ? raw.files.tmpdir : null,
      status: { ok: false, dbPath, errors: [], error },
      projectStatus: null,
      globalStatus: {
        ok: false,
        dbPath,
        errors: [{ field: 'globalStatus', message: error }],
        error,
        config: configState.ok
          ? { status: 'loaded', error: null }
          : configState.exists
            ? { status: 'error', error: configState.error ?? 'config could not be read' }
            : { status: 'missing', error: null },
        userProfile: { activeCount: null, version: null },
        tickFailure: null
      },
      projectRead: null
    }
  }

  const configState = parseConfigFile(raw.files?.config)
  const config = configState.ok ? configState.config : null
  const catalog = parseJsonFile(raw.files?.catalog)
  const projectPath = raw.projectPath ?? null
  const projectFrom = raw.projectFrom ?? null
  const status = assembleStatus(raw.queries, {
    path: raw.dbPath,
    sessionId: options.sessionId,
    aliases: options.aliases,
    config,
    catalog,
    now: options.now
  })
  const projectStatus = projectPath
    ? assembleProjectStatus(raw.queries, { path: raw.dbPath, projectPath, config })
    : null
  const globalStatus = assembleGlobalStatus(raw.queries, {
    path: raw.dbPath,
    configState
  })
  const projectRead = projectPath
    ? assembleProject(raw.queries, {
        path: raw.dbPath,
        projectPath,
        now: options.now,
        windowMs: options.windowMs,
        limit: options.limit
      })
    : null
  return {
    ok: true,
    dbPath: raw.dbPath,
    version: parseJsonFile(raw.files?.version)?.version ?? '',
    projectPath,
    projectFrom,
    tmpdir: typeof raw.files?.tmpdir === 'string' ? raw.files.tmpdir : null,
    status,
    projectStatus,
    globalStatus,
    projectRead
  }
}

export { GLOBAL_PROFILE_PROJECT_PATH, GLOBAL_TICK_FAILURE_KEY, parseTickFailure, openReadOnly }
