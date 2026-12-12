// The reader: what it takes from Magic Context's database, and that a table this database does not
// have is reported instead of answered with a zero.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { DB_RELATIVE_PATH, readStatus, resolveDbPath } from './read.mjs'
import { ALL_TABLES, PROJECT, SESSION, fixtureDb, tempDir } from './test-fixture.mjs'

/** A fixture database, read once, with the temporary directory cleaned up afterwards. */
function readFixture(options) {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath, options)
    return readStatus(dbPath)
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
  assert.equal(status.session.projectPath, PROJECT)
})

test('every count is read from the table Magic Context keeps it in', () => {
  const { counts } = readFixture().session
  assert.equal(counts.compartments, 2)
  assert.deepEqual(counts.latestCompartment, {
    sequence: 2,
    title: 'second',
    createdAt: 1_700_000_000_000
  })
  assert.equal(counts.memories, 2)
  assert.equal(counts.sessionNotes, 2)
  assert.equal(counts.smartNotes, 1)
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
  assert.equal(counts.dream.tasksSucceeded, 3)
  assert.equal(counts.dream.tasksFailed, 1)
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
    const status = readStatus(dbPath)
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
    const status = readStatus(dbPath)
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

test('a session with no project row says so instead of reading zero memories', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    db.exec('delete from session_projects')
    db.close()
    const status = readStatus(dbPath)
    assert.equal(status.session.projectPath, null)
    assert.equal(status.session.counts.memories, null)
    assert.equal(status.session.counts.smartNotes, null)
    assert.equal(status.session.counts.dream, null)
    assert.ok(
      status.errors.some((error) => error.field === 'projectPath'),
      'a missing project binding has to be reported'
    )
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

test('an explicit session id wins over recency and harness', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    db.prepare(
      'insert into session_meta (session_id, harness, last_response_time, last_input_tokens, last_context_percentage) values (?,?,?,?,?)'
    ).run('older-opencode', 'opencode', 1_600_000_000_000, 4_200, 12)
    db.close()

    const own = readStatus(dbPath, { sessionId: 'older-opencode' }).session
    assert.equal(own.sessionId, 'older-opencode')
    assert.equal(own.harness, 'opencode')
    assert.equal(own.inputTokens, 4_200)
    assert.equal(own.source, 'agent')

    // No id, or an id this database never saw: the most recent session, labelled `recent`.
    assert.equal(readStatus(dbPath).session.source, 'recent')
    assert.equal(readStatus(dbPath, { sessionId: 'never-written' }).session.source, 'recent')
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

    // An id the database has no row for falls back to the newest session rather than showing nothing:
    // the panel must show something real, not an empty shell.
    assert.equal(readStatus(dbPath, { sessionId: 'never-written' }).session.sessionId, 'fresh-session')
  } finally {
    cleanup()
  }
})

test('subagent sessions are not conversations', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    db.prepare(
      'insert into session_meta (session_id, harness, last_response_time, is_subagent) values (?,?,?,?)'
    ).run('subagent-session', 'pi', 1_800_000_000_000, 1)
    db.close()
    // Newer, but a subagent: the conversation is still the one it belongs to.
    assert.equal(readStatus(dbPath).session.sessionId, SESSION)
  } finally {
    cleanup()
  }
})

test('with no host signal, the conversation that moved last wins whatever harness wrote it', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    fixtureDb(dbPath)
    const db = new DatabaseSync(dbPath)
    // The fixture's own pi session is older than an opencode conversation Magic Context is writing.
    db.prepare(
      'insert into session_meta (session_id, harness, last_response_time, is_subagent) values (?,?,?,?)'
    ).run('opencode-live', 'opencode2', Number.MAX_SAFE_INTEGER, 0)
    db.close()

    // Preferring one harness pinned the panel to that harness's newest row forever — the reason a
    // stale pi session stayed on screen while another conversation was the one being written.
    assert.equal(readStatus(dbPath).session.sessionId, 'opencode-live')
    assert.equal(readStatus(dbPath).session.source, 'recent')
  } finally {
    cleanup()
  }
})

test('the database path defaults to Magic Context`s own location', () => {
  assert.equal(
    resolveDbPath('', '/home/x'),
    `/home/x/${DB_RELATIVE_PATH}`
  )
  assert.equal(resolveDbPath('   ', '/home/x'), `/home/x/${DB_RELATIVE_PATH}`)
  assert.equal(resolveDbPath('/tmp/other.db', '/home/x'), '/tmp/other.db')
})
