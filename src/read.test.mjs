// The database read: which session wins, what the counts are, and how a database that is missing,
// empty, older than today's Magic Context, or not writable by anyone comes back.
import assert from 'node:assert/strict'
import { chmodSync } from 'node:fs'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { readStatus, resolveDbPath } from './read.mjs'
import { fixtureDb, PROJECT, SESSION, tempDir } from './test-fixture.mjs'

test('a seeded database reads back every field the panel shows', () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  try {
    const status = readStatus(dbPath)
    assert.equal(status.ok, true)
    assert.equal(status.dbPath, dbPath)
    const session = status.session
    assert.equal(session.sessionId, SESSION)
    assert.equal(session.harness, 'pi')
    assert.equal(session.inputTokens, 90_100)
    assert.equal(session.usagePercentage, 42.5)
    assert.equal(session.contextLimit, 200_000)
    assert.equal(session.systemPromptTokens, 12_000)
    assert.equal(session.conversationTokens, 7_400)
    assert.equal(session.toolCallTokens, 2_300)
    assert.equal(session.memoryBlockCount, 3)
    assert.equal(session.cacheTtl, '5m')
    assert.equal(session.compartmentInProgress, false)
    assert.equal(session.historianFailureCount, 0)
    assert.equal(session.historianLastError, null)
    assert.equal(session.lastTransformError, null)
    assert.equal(session.projectPath, PROJECT)
    // Counts come from the same queries Magic Context's own sidebar runs.
    assert.equal(session.compartmentCount, 2)
    assert.equal(session.memoryCount, 2, 'archived memories are not counted')
    assert.equal(session.sessionNoteCount, 2, 'dismissed session notes are not counted')
    assert.equal(session.readySmartNoteCount, 1, 'pending smart notes are not counted')
    assert.equal(session.pendingOpsCount, 1)
  } finally {
    cleanup()
  }
})

test('a pi session wins over a newer opencode one, and subagent sessions never win', () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  try {
    const db = new DatabaseSync(dbPath)
    const columns =
      'session_id, harness, last_response_time, last_input_tokens, last_context_percentage, is_subagent'
    const insert = db.prepare(`insert into session_meta (${columns}) values (?,?,?,?,?,?)`)
    insert.run('opencode-newest', 'opencode', 1_900_000_000_000, 999, 99, 0)
    insert.run('pi-subagent', 'pi', 1_950_000_000_000, 777, 88, 1)
    db.close()

    const status = readStatus(dbPath)
    assert.equal(status.session.sessionId, SESSION)
    assert.equal(status.session.harness, 'pi')
  } finally {
    cleanup()
  }
})

test('an opencode-only machine still reads: pi is a preference, not a requirement', () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath, { seed: false })
  try {
    const db = new DatabaseSync(dbPath)
    db.prepare(
      'insert into session_meta (session_id, harness, last_response_time, last_input_tokens, last_context_percentage) values (?,?,?,?,?)'
    ).run('oc-1', 'opencode', 1_900_000_000_000, 4_200, 12)
    db.close()

    const status = readStatus(dbPath)
    assert.equal(status.ok, true)
    assert.equal(status.session.sessionId, 'oc-1')
    assert.equal(status.session.harness, 'opencode')
  } finally {
    cleanup()
  }
})

test('an empty database reads as "no session", not as a failure', () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath, { seed: false })
  try {
    const status = readStatus(dbPath)
    assert.deepEqual(status, { ok: true, dbPath, session: null })
  } finally {
    cleanup()
  }
})

test('counts degrade to zero when Magic Context has not created those tables yet', () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath, { tables: [] })
  try {
    const session = readStatus(dbPath).session
    assert.equal(session.compartmentCount, 0)
    assert.equal(session.memoryCount, 0)
    assert.equal(session.sessionNoteCount, 0)
    assert.equal(session.readySmartNoteCount, 0)
    assert.equal(session.pendingOpsCount, 0)
  } finally {
    cleanup()
  }
})

test('a missing database is a failed read carrying the path, never a throw', () => {
  const { dbPath, cleanup } = tempDir()
  try {
    const status = readStatus(dbPath)
    assert.equal(status.ok, false)
    assert.equal(status.dbPath, dbPath)
    assert.match(status.error, /unable to open|no such file|cannot open/i)
  } finally {
    cleanup()
  }
})

test('a database nobody may write to still reads: the connection is opened read-only', () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  try {
    chmodSync(dbPath, 0o444)
    const status = readStatus(dbPath)
    assert.equal(status.ok, true)
    assert.equal(status.session.inputTokens, 90_100)
  } finally {
    cleanup()
  }
})

test('the path setting falls back to Magic Context storage, and any value overrides it', () => {
  assert.equal(resolveDbPath('', '/home/x'), '/home/x/.local/share/cortexkit/magic-context/context.db')
  assert.equal(resolveDbPath('   ', '/home/x'), '/home/x/.local/share/cortexkit/magic-context/context.db')
  assert.equal(resolveDbPath('/tmp/other.db', '/home/x'), '/tmp/other.db')
})

test('an explicit session id wins over recency and harness', () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  try {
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
    assert.equal(readStatus(dbPath, { sessionId: 'never-written' }).session.sessionId, SESSION)
  } finally {
    cleanup()
  }
})
