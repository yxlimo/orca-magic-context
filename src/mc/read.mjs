// The local Magic Context reads. The query plan and assembly live in `query.mjs` so the same read
// runs against a local database or a remote Orca environment; this file keeps the local entry
// points and the small path helpers callers import.

import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  assembleGlobalStatus,
  assembleProject,
  assembleProjectStatus,
  assembleStatus,
  openReadOnly,
  readPanelData
} from './query.mjs'
import { readMagicContextConfig, readMagicContextConfigState } from './source.mjs'

/** Where Magic Context keeps its database, relative to the home directory. */
export const DB_RELATIVE_PATH = '.local/share/cortexkit/magic-context/context.db'

/** The database path a plugin setting can override. */
export function resolveDbPath(setting, home = homedir()) {
  const value = typeof setting === 'string' ? setting.trim() : ''
  return value === '' ? join(home, DB_RELATIVE_PATH) : value
}

/**
 * One session-scoped read: the session row, its own counts, and the session-scoped view source.
 * Nothing here looks up or computes a project or global/user field.
 */
export function readStatus(path, options = {}) {
  const panel = readPanelData(path, options)
  if (!panel.ok) {
    return { ok: false, dbPath: path, errors: [], error: panel.error }
  }
  return assembleStatus(panel.queries, {
    path,
    sessionId: options.sessionId,
    aliases: options.aliases,
    config: options.config ?? readMagicContextConfig(),
    now: options.now
  })
}

/** Project-scoped read: it only needs a project path, never a session. */
export function readProjectStatus(path, projectPath, options = {}) {
  if (typeof projectPath !== 'string' || projectPath === '') {
    return null
  }
  const panel = readPanelData(path, { ...options, projectPath })
  if (!panel.ok) {
    const message = panel.error
    return {
      ok: false,
      dbPath: path,
      projectPath,
      errors: [{ field: 'projectShared', message }],
      error: message
    }
  }
  return assembleProjectStatus(panel.queries, {
    path,
    projectPath,
    config: options.config ?? readMagicContextConfig(),
    now: options.now
  })
}

/** Global / user / runtime read: no session or project key. */
export function readGlobalStatus(path, options = {}) {
  const configState =
    options.configState ??
    (options.config !== undefined
      ? { ok: true, exists: true, config: options.config, error: null }
      : readMagicContextConfigState())
  const panel = readPanelData(path, options)
  if (!panel.ok) {
    const message = panel.error
    const config = configState.ok
      ? { status: 'loaded', error: null }
      : configState.exists
        ? { status: 'error', error: configState.error ?? 'config could not be read' }
        : { status: 'missing', error: null }
    return {
      ok: false,
      dbPath: path,
      errors: [{ field: 'globalStatus', message }],
      error: message,
      config,
      userProfile: { activeCount: null, version: null },
      tickFailure: null
    }
  }
  return assembleGlobalStatus(panel.queries, { path, configState })
}

/** How far back the project's session list looks: older sessions would bury the live ones. */
export const PROJECT_WINDOW_DAYS = 7
/** The most session rows one project list hands the panel; `total` carries how many were left out. */
export const PROJECT_SESSION_LIMIT = 20

/** The sessions Magic Context holds for one project — the workspace's session list. */
export function readProject(
  path,
  projectPath,
  { now = Date.now(), windowMs = PROJECT_WINDOW_DAYS * 86_400_000, limit = PROJECT_SESSION_LIMIT } = {}
) {
  if (typeof projectPath !== 'string' || projectPath === '') {
    return { ok: true, path: null, sessions: [], total: 0, errors: [] }
  }
  const panel = readPanelData(path, { projectPath, now, windowMs, limit })
  if (!panel.ok) {
    const message = panel.error
    return {
      ok: false,
      path: projectPath,
      sessions: [],
      total: 0,
      errors: [{ field: 'project', message }],
      error: message
    }
  }
  return assembleProject(panel.queries, { path, projectPath, now, windowMs, limit })
}

/**
 * The project Magic Context recorded a session under, from any form of the id the host named.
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
