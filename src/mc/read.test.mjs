// The reader: what it takes from Magic Context's database, and that a table this database does not
// have is reported instead of answered with a zero.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { sessionIdsFor } from '../host-session.mjs'
import {
  DB_RELATIVE_PATH,
  readGlobalStatus,
  readProject,
  readProjectStatus,
  projectPathForSession,
  readStatus,
  resolveDbPath
} from './read.mjs'
import { ALL_TABLES, PROJECT, SESSION, fixtureDb, tempDir } from './test-fixture.mjs'

/** A fixture database, read once, with the temporary directory cleaned up afterwards. */
function readFixture(options) {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath, options)
    // The fixture's own session is the one a host would name for these reads.
    return readStatus(dbPath, { sessionId: SESSION })
  } finally {
    cleanup()
  }
}

test('the status bar figures come from the session row', () => {
  const status = readFixture()
  assert.equal(status.ok, true)
  assert.equal(status.session.sessionId, SESSION)
  assert.equal(status.session.harness, 'pi')
  assert.equal(status.session.inputTokens, 90_100)
  assert.equal(status.session.usagePercentage, 42.5)
  assert.equal(status.session.contextLimit, 200_000)
  assert.equal(status.session.modelKey, 'buddy/coder-b')
  assert.equal(status.session.cacheTtl, '5m')
  assert.equal('projectPath' in status.session, false)
  assert.equal('project' in status, false)
})

test('every count is read from the table Magic Context keeps it in', () => {
  const { counts } = readFixture().session
  assert.equal(counts.compartments, 2)
  assert.deepEqual(counts.latestCompartment, {
    sequence: 2,
    title: 'second',
    createdAt: 1_700_000_000_000
  })
  assert.equal('memories' in counts, false, 'project memories must not be on a session read')
  assert.equal(counts.sessionNotes, 2)
  assert.equal('smartNotes' in counts, false, 'project smart notes must not be on a session read')
  assert.equal(counts.sessionFacts, 2)
  assert.deepEqual(counts.tags.counts, { active: 2, dropped: 1, compacted: 1 })
  assert.deepEqual(counts.tags.tokens, { active: 1_200, dropped: 2_000, compacted: 300 })
  assert.deepEqual(counts.pendingOps, {
    total: 3,
    byOperation: [
      { operation: 'drop', count: 2 },
      { operation: 'merge', count: 1 }
    ]
  })
  assert.deepEqual(counts.historian.runs, { success: 2, failed: 1, noop: 0 })
  assert.deepEqual(counts.historian.lastRun, {
    status: 'failed',
    failureReason: 'provider 429',
    compartmentsProduced: 0,
    at: 1_700_000_000_000
  })
  assert.equal(counts.toolDefinitions.tokens, 4_000)
  assert.equal(counts.toolDefinitions.tools, 2)
  assert.equal(counts.toolDefinitions.model, 'coder-b')
  assert.equal('dream' in counts, false, 'dreamer scheduling is project state, not session state')
  assert.equal('profileVersion' in counts, false, 'the global profile version is outside the session')
})

test('an empty database is a session-less read, not a failure', () => {
  const status = readFixture({ seed: false })
  assert.equal(status.ok, true)
  assert.equal(status.session, null)
  assert.deepEqual(status.errors, [])
})

test('a database that is not there fails the read and says why', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    const status = readStatus(dbPath, { sessionId: SESSION })
    assert.equal(status.ok, false)
    assert.match(status.error, /unable to open|no such file/i)
  } finally {
    cleanup()
  }
})

test('a missing table is reported per field and reads as null, never as zero', () => {
  const status = readFixture({ tables: ALL_TABLES.filter((t) => t !== 'tags' && t !== 'pending_ops') })
  assert.equal(status.ok, true)
  assert.equal(status.session.counts.tags, null)
  assert.equal(status.session.counts.pendingOps, null)
  // The tables that are there still answer.
  assert.equal(status.session.counts.compartments, 2)
  const fields = status.errors.map((error) => error.field)
  assert.ok(fields.includes('tags'), `no tags error in ${fields.join(', ')}`)
  assert.ok(fields.includes('pendingOps'), `no pendingOps error in ${fields.join(', ')}`)
  const tags = status.errors.find((error) => error.field === 'tags')
  assert.match(tags.message, /no such table: tags/)
})

test('a column this database does not have yet does not take the whole read down', () => {
  // Magic Context adds columns over time; a database created before one of them existed is the
  // normal case, not an error. Selecting a missing column used to fail the entire session read.
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    db.exec('alter table session_meta drop column cached_m0_project_user_profile_version')
    db.close()
    const status = readStatus(dbPath, { sessionId: SESSION })
    assert.equal(status.ok, true, `the read failed: ${status.error}`)
    assert.equal(status.session.sessionId, SESSION)
    // What is there still answers in full.
    assert.equal(status.session.inputTokens, 90_100)
    assert.equal(status.session.counts.compartments, 2)
    // What is not there is null, and the missing column is named once.
    assert.equal(status.session.cachedProfileVersion, null)
    const columns = status.errors.find((error) => error.field === 'sessionColumns')
    assert.ok(columns, `no sessionColumns error in ${status.errors.map((e) => e.field).join(', ')}`)
    assert.match(columns.message, /cached_m0_project_user_profile_version/)
  } finally {
    cleanup()
  }
})

test('the session read is independent of project bindings and carries no project fields', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    db.exec('delete from session_projects')
    db.close()
    const status = readStatus(dbPath, { sessionId: SESSION })
    assert.equal(status.ok, true)
    assert.equal(status.errors.length, 0)
    assert.equal(status.session.sessionId, SESSION)
    assert.equal(status.session.counts.compartments, 2)
    assert.equal('projectPath' in status.session, false)
    // Project and global data are their own reads and do not need a session binding.
    const project = readProjectStatus(dbPath, PROJECT)
    assert.equal(project.ok, true)
    assert.equal(project.memoriesActive, 2)
    const global = readGlobalStatus(dbPath)
    assert.equal(global.ok, true)
    assert.equal(global.userProfile.activeCount, 2)
  } finally {
    cleanup()
  }
})

test('no tool measurements yet is null, not a zero cost', () => {
  const status = readFixture({
    tables: ALL_TABLES.filter((table) => table !== 'tool_definition_measurements')
  })
  assert.equal(status.session.counts.toolDefinitions, null)
  assert.ok(status.errors.some((error) => error.field === 'toolDefinitions'))
})

test('the session is the one the host named, whatever its age or harness', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    db.prepare(
      'insert into session_meta (session_id, harness, last_response_time, last_input_tokens, last_context_percentage) values (?,?,?,?,?)'
    ).run('older-opencode', 'opencode', 1_600_000_000_000, 4_200, 12)
    db.close()

    // Older than the fixture's own session, and a different harness: still the one being shown.
    const own = readStatus(dbPath, { sessionId: 'older-opencode' }).session
    assert.equal(own.sessionId, 'older-opencode')
    assert.equal(own.harness, 'opencode')
    assert.equal(own.inputTokens, 4_200)
  } finally {
    cleanup()
  }
})

test('with no session named there is no session, and the reason says which case it is', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)

    // No id at all: nothing identified the agent, so the panel has nothing to describe. It must not
    // substitute another conversation — that is the defect this pins.
    const nothing = readStatus(dbPath)
    assert.equal(nothing.ok, true)
    assert.equal(nothing.session, null)
    assert.equal(nothing.reason.code, 'no-session-signal')

    // An id this database has never written: identified, just not recorded yet. Semantically the
    // opposite of "nothing identified", and the panel says so.
    const unnamed = readStatus(dbPath, { sessionId: 'never-written' })
    assert.equal(unnamed.session, null)
    assert.equal(unnamed.reason.code, 'not-written-yet')
    assert.match(unnamed.reason.message, /never-wr/)
  } finally {
    cleanup()
  }
})

test('every form of the one id the host reported is looked up, and only those', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    // pi reports a transcript path; this table keys on the id inside the name. The read layer is
    // handed the candidates the host layer derived, and the first one that exists wins.
    const [id] = sessionIdsFor(
      `C:\\Users\\shay\\.pi\\agent\\sessions\\--C--Users-shay--\\2026-12-12T13-00-32-205Z_${SESSION}.jsonl`
    )
    const fromPath = readStatus(dbPath, { sessionId: id, aliases: [] })
    assert.equal(fromPath.session?.sessionId, SESSION)
    assert.equal(fromPath.ok, true)

    // The same, with the path itself as the first candidate: the alias still resolves it.
    const viaAlias = readStatus(dbPath, {
      sessionId: `C:\\Users\\shay\\.pi\\agent\\sessions\\x\\2026-12-12T13-00-32-205Z_${SESSION}.jsonl`,
      aliases: [id]
    })
    assert.equal(viaAlias.session?.sessionId, SESSION)

    // A candidate list that matches nothing is still "no row", not "some row".
    const bogus = readStatus(dbPath, { sessionId: 'no-such-session', aliases: ['also-not-a-session'] })
    assert.equal(bogus.session, null)
    assert.equal(bogus.reason.code, 'not-written-yet')

    // Case is not held against a lookup: a host that upper-cases an id still finds its row.
    const shouted = readStatus(dbPath, { sessionId: SESSION.toUpperCase(), aliases: [] })
    assert.equal(shouted.session?.sessionId, SESSION)
  } finally {
    cleanup()
  }
})

test('the footprint separates "this session is empty" from "this database is empty"', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    // Another conversation Magic Context has written plenty for, newer than the fixture's own.
    db.prepare(
      'insert into session_meta (session_id, harness, last_response_time, is_subagent) values (?,?,?,?)'
    ).run('other-session', 'opencode2', 1_800_000_000_000, 0)
    db.prepare('insert into compartments (session_id, sequence, title, created_at) values (?,?,?,?)').run(
      'other-session',
      1,
      'theirs',
      1_800_000_000_000
    )
    db.close()

    const status = readStatus(dbPath, { sessionId: 'other-session' })
    assert.equal(status.ok, true)
    const { footprint } = status
    // The database as a whole is not empty...
    assert.equal(footprint.sessions, 2)
    assert.equal(footprint.compartments, 3)
    assert.equal(footprint.memories, 3)
    // ...and the session on screen is not the one it is empty for.
    assert.equal(footprint.session.compartments, 1)
    assert.equal(footprint.session.projects, 0)
    assert.equal(footprint.newest[0].sessionId, 'other-session')

    // A session Magic Context wrote a row for but nothing else: zero for it, not a zero database.
    const db2 = new DatabaseSync(dbPath)
    db2
      .prepare('insert into session_meta (session_id, harness, last_response_time, is_subagent) values (?,?,?,?)')
      .run('fresh-session', 'pi', 1_900_000_000_000, 0)
    db2.close()
    const empty = readStatus(dbPath, { sessionId: 'fresh-session' })
    assert.equal(empty.session.sessionId, 'fresh-session')
    assert.equal(empty.footprint.session.compartments, 0)
    assert.equal(empty.footprint.session.tags, 0)
    assert.equal(empty.footprint.compartments, 3)

    // An id the database has no row for is "not written yet", never some other session's numbers.
    assert.equal(readStatus(dbPath, { sessionId: 'never-written' }).session, null)
  } finally {
    cleanup()
  }
})

test('a named session is read even when it is a subagent: the id is the answer, not a listing rule', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    db.prepare(
      'insert into session_meta (session_id, harness, last_response_time, is_subagent) values (?,?,?,?)'
    ).run('subagent-session', 'pi', 1_800_000_000_000, 1)
    db.close()
    assert.equal(readStatus(dbPath, { sessionId: 'subagent-session' }).session.sessionId, 'subagent-session')
  } finally {
    cleanup()
  }
})

test('the database path defaults to Magic Context`s own location', () => {
  // The separator is the platform's, not this test's: `join` is what the reader uses, so asserting a
  // `/`-joined string made the suite pass on POSIX and fail on Windows (the machine that installs
  // this plugin). A path the operator typed is passed through untouched.
  const expected = join('/home/x', DB_RELATIVE_PATH)
  assert.equal(resolveDbPath('', '/home/x'), expected)
  assert.equal(resolveDbPath('   ', '/home/x'), expected)
  assert.equal(resolveDbPath('/tmp/other.db', '/home/x'), '/tmp/other.db')
  // Teeth on every platform, not just Windows: a home with a trailing separator must not leave a
  // doubled one, which is what a hand-rolled `${home}/${relative}` produces. On POSIX `join` and
  // that concatenation are otherwise indistinguishable, which is how the Windows failure shipped.
  assert.equal(resolveDbPath('', `${join('/home/x', '')}${sep}`), expected)
  assert.equal(resolveDbPath('', '/home/x/'), expected)
})

/** The fixture session's own timestamp: fixture rows are placed relative to it. */
const T0 = 1_700_000_000_000
const DAY = 86_400_000

/**
 * The fixture's own project plus the rows the workspace session list has to sift: a second
 * session in the project, one older than the window, one that is a subagent, and one in another
 * project. Each is a row a person would or would not expect to see under this project.
 */
function projectRows(dbPath) {
  const db = new DatabaseSync(dbPath)
  const meta = db.prepare(
    'insert into session_meta (session_id, harness, last_response_time, last_context_percentage, is_subagent, last_observed_model_key) values (?,?,?,?,?,?)'
  )
  const project = db.prepare('insert into session_projects values (?,?,?,?)')
  const add = (sessionId, harness, at, usage, subagent, modelKey, projectPath = PROJECT) => {
    meta.run(sessionId, harness, at, usage, subagent, modelKey)
    project.run(sessionId, harness, projectPath, at)
  }
  // Newer than the fixture's session: same project, another harness.
  add('recent-other', 'opencode', T0 + 60_000, 12.5, 0, 'agentfacade/coder-main')
  add('stale-session', 'pi', T0 - 8 * DAY, 30, 0, 'agentfacade/coder-main')
  // Newest of all, but a subagent: the list is for conversations a person opens.
  add('subagent-session', 'pi', T0 + 120_000, 5, 1, 'agentfacade/coder-main')
  // Magic Context can miss the flag for pi-subagents runs; their model key still names them.
  add('model-subagent-session', 'pi', T0 + 90_000, 5, 0, 'agentfacade/coder-subagent')
  add('review-subagent-session', 'pi', T0 + 80_000, 5, 0, 'agentfacade/reviewer-subagent')
  add('mixed-case-subagent-session', 'pi', T0 + 70_000, 5, 0, 'AgentFacade/Reviewer-Subagent')
  // Ordinary models and an unrecorded model stay in the list.
  add('ordinary-model-session', 'pi', T0 + 50_000, 6, 0, 'agentfacade/coder-free')
  add('null-model-session', 'pi', T0 + 40_000, 6, 0, null)
  add('other-project-session', 'pi', T0 + 120_000, 5, 0, 'agentfacade/coder-main', '/elsewhere')
  db.close()
}

test('the project session list holds this project`s recent, non-subagent sessions newest first', (t) => {
  const { dbPath, cleanup } = tempDir()
  t.after(cleanup)
  fixtureDb(dbPath)
  projectRows(dbPath)

  const list = readProject(dbPath, PROJECT, { now: T0 + 180_000 })
  assert.equal(list.ok, true)
  assert.deepEqual(
    list.sessions.map((row) => row.sessionId),
    ['recent-other', 'ordinary-model-session', 'null-model-session', SESSION]
  )
  assert.equal(list.total, 4)
  assert.equal(list.sessions[0].harness, 'opencode')
  assert.equal(list.sessions[0].usagePercentage, 12.5)
  assert.equal(list.sessions[0].lastResponseTime, T0 + 60_000)
  assert.deepEqual(list.errors, [])
  // Nothing outside the project, older than the window, flagged, or named as a subagent model was listed.
  const listed = new Set(list.sessions.map((row) => row.sessionId))
  assert.equal(listed.has('other-project-session'), false)
  assert.equal(listed.has('stale-session'), false)
  assert.equal(listed.has('subagent-session'), false)
  assert.equal(listed.has('model-subagent-session'), false)
  assert.equal(listed.has('review-subagent-session'), false)
  assert.equal(listed.has('mixed-case-subagent-session'), false)

  // Seven days is the default window, and it is a real boundary: at 7 days minus a millisecond
  // the fixture's session is still inside, a millisecond later it is out.
  const inside = readProject(dbPath, PROJECT, { now: T0 + 7 * DAY - 1 })
  assert.equal(inside.sessions.some((row) => row.sessionId === SESSION), true)
  const outside = readProject(dbPath, PROJECT, { now: T0 + 7 * DAY + 1 })
  assert.equal(outside.sessions.some((row) => row.sessionId === SESSION), false)
  // The newer rows are still inside; the fixture's own is the one that fell out.
  assert.deepEqual(
    outside.sessions.map((row) => row.sessionId),
    ['recent-other', 'ordinary-model-session', 'null-model-session']
  )
  assert.equal(outside.total, 3)
  // A wider window is what lets the eight-day-old session in, so it is the window at work.
  const wide = readProject(dbPath, PROJECT, { now: T0 + 180_000, windowMs: 9 * DAY })
  assert.deepEqual(
    wide.sessions.map((row) => row.sessionId),
    ['recent-other', 'ordinary-model-session', 'null-model-session', SESSION, 'stale-session']
  )
  assert.equal(wide.total, 5)
})

test('the project session list is capped and says how many it left out', (t) => {
  const { dbPath, cleanup } = tempDir()
  t.after(cleanup)
  fixtureDb(dbPath)
  projectRows(dbPath)

  const capped = readProject(dbPath, PROJECT, { now: T0 + 180_000, limit: 1 })
  assert.deepEqual(
    capped.sessions.map((row) => row.sessionId),
    ['recent-other']
  )
  assert.equal(capped.total, 4, 'total counts every session in the window, not the page')
})

test('a database predating the subagent flag still drops subagent model keys', (t) => {
  const { dbPath, cleanup } = tempDir()
  t.after(cleanup)
  fixtureDb(dbPath)
  projectRows(dbPath)
  const db = new DatabaseSync(dbPath)
  db.exec('alter table session_meta drop column is_subagent')
  db.close()

  const list = readProject(dbPath, PROJECT, { now: T0 + 180_000 })
  assert.equal(list.ok, true)
  assert.deepEqual(list.errors, [])
  assert.equal(list.total, 5, 'without the flag the model filter still removes subagent models')
  const listed = new Set(list.sessions.map((row) => row.sessionId))
  assert.equal(listed.has('subagent-session'), true, 'the flag is unavailable, so a normal model stays')
  assert.equal(listed.has('model-subagent-session'), false)
  assert.equal(listed.has('review-subagent-session'), false)
})

test('a database predating the model-key column still applies the subagent flag', (t) => {
  const { dbPath, cleanup } = tempDir()
  t.after(cleanup)
  fixtureDb(dbPath)
  projectRows(dbPath)
  const db = new DatabaseSync(dbPath)
  db.exec('alter table session_meta drop column last_observed_model_key')
  db.close()

  const list = readProject(dbPath, PROJECT, { now: T0 + 180_000 })
  assert.equal(list.ok, true)
  assert.deepEqual(list.errors, [])
  assert.equal(list.total, 7, 'without the model key the flag filter still applies')
  assert.equal(list.sessions.some((row) => row.sessionId === 'subagent-session'), false)
})

test('a database predating both subagent columns still lists its sessions', (t) => {
  const { dbPath, cleanup } = tempDir()
  t.after(cleanup)
  fixtureDb(dbPath)
  projectRows(dbPath)
  const db = new DatabaseSync(dbPath)
  db.exec('alter table session_meta drop column is_subagent')
  db.exec('alter table session_meta drop column last_observed_model_key')
  db.close()

  const list = readProject(dbPath, PROJECT, { now: T0 + 180_000 })
  assert.equal(list.ok, true)
  assert.deepEqual(list.errors, [])
  assert.equal(list.total, 8, 'without either column the list is unfiltered, not empty')
})

test('an unreadable project listing is an error entry, not an empty project', (t) => {
  const { dbPath, cleanup } = tempDir()
  t.after(cleanup)
  fixtureDb(dbPath)
  // The fixture always creates this table; an old schema without it is what the read must survive.
  const db = new DatabaseSync(dbPath)
  db.exec('drop table session_projects')
  db.close()

  const list = readProject(dbPath, PROJECT, { now: T0 + 180_000 })
  assert.equal(list.ok, true)
  assert.deepEqual(list.sessions, [])
  assert.ok(list.errors.some((error) => error.field === 'projectSessions'))
})

test('nothing named as a project asks the database nothing', () => {
  assert.deepEqual(readProject('/does/not/exist.db', '', { now: T0 + 180_000 }), {
    ok: true,
    path: null,
    sessions: [],
    total: 0,
    errors: []
  })
})

test('a session`s own project binding answers which project it belongs to', (t) => {
  const { dbPath, cleanup } = tempDir()
  t.after(cleanup)
  fixtureDb(dbPath)
  projectRows(dbPath)

  assert.equal(projectPathForSession(dbPath, [SESSION]), PROJECT)
  // Case-insensitive, the same way the session lookup is.
  assert.equal(projectPathForSession(dbPath, [SESSION.toUpperCase()]), PROJECT)
  // Any of the candidate forms may be the bound one.
  assert.equal(projectPathForSession(dbPath, ['not-bound', 'recent-other']), PROJECT)
  assert.equal(projectPathForSession(dbPath, ['not-bound-at-all']), null)
  assert.equal(projectPathForSession(dbPath, []), null)
})

test('the project read uses only project tables and never touches session tables', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    db.exec(
      'drop table session_meta; drop table session_projects; drop table compartments; ' +
        'drop table tags; drop table pending_ops; drop table historian_runs; ' +
        'drop table session_facts; drop table dream_runs'
    )
    db.close()
    const project = readProjectStatus(dbPath, PROJECT, {
      config: { execute_threshold_percentage: 30 }
    })
    assert.equal(project.ok, true)
    assert.deepEqual(project.errors, [])
    assert.equal(project.memoriesActive, 2)
    assert.equal(project.smartNotesReady, 1)
    assert.equal(project.projectDocsFiles, 2)
    assert.equal(project.projectDocsVersion, 3)
    assert.equal(project.primersActive, 2)
    // Dreamer state comes from task_schedule_state, not the retired dream_runs row (which was newer).
    assert.equal(project.lastDreamerRunAt, 1_699_500_000_000)
    assert.deepEqual(project.dreamerFailing, [{ task: 'curate', error: 'provider 429' }])
    assert.deepEqual(project.dreamerSkipped, ['evaluate-smart-notes: smart notes disabled'])
    assert.deepEqual(project.dreamerBacklog, {
      'map-memories': { pending: 1, total: 2 },
      verify: { pending: 1, total: 1 },
      'verify-broad': null,
      curate: null,
      'compress-cues': null,
      'classify-memories': { pending: 0, total: 2 },
      retrospective: null,
      'maintain-docs': null,
      'evaluate-smart-notes': { pending: 1, total: 1 },
      'review-user-memories': null,
      'promote-primers': { pending: 1, total: 1 },
      'refresh-primers': { pending: 1, total: 2 }
    })
  } finally {
    cleanup()
  }
})

test('the global read uses only global tables and reports the tick failure and config state', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    db.exec(
      'drop table session_meta; drop table session_projects; drop table compartments; ' +
        'drop table memories; drop table notes; drop table primers; drop table project_key_files'
    )
    db.prepare('insert into schema_migrations_meta values (?,?)').run(
      'dreamer_tick_last_failure',
      JSON.stringify({ at: 1_699_600_000_000, stage: 'curate', message: 'provider 429' })
    )
    db.close()
    const global = readGlobalStatus(dbPath, {
      config: { execute_threshold_percentage: 30 }
    })
    assert.equal(global.ok, true)
    assert.deepEqual(global.errors, [])
    assert.deepEqual(global.userProfile, { activeCount: 2, version: 19 })
    assert.deepEqual(global.tickFailure, {
      at: 1_699_600_000_000,
      stage: 'curate',
      message: 'provider 429'
    })
    assert.deepEqual(global.config, { status: 'loaded', error: null })

    const missingConfig = readGlobalStatus(dbPath, {
      configState: { ok: false, exists: false, config: null, error: null }
    })
    assert.deepEqual(missingConfig.config, { status: 'missing', error: null })
  } finally {
    cleanup()
  }
})
