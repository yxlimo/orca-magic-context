// What the panel and the status bar show, given one read of the database. These tests pin the
// labels themselves: the panel renders them verbatim, so this file is where "the panel shows the
// same sections as Magic Context's sidebar" is actually checked.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { ageLabel, buildSnapshot } from './snapshot.mjs'

const NOW = 1_700_000_180_000
const HERE = dirname(fileURLToPath(import.meta.url))

/** One read of the fixture, in the shape `readStatus` returns. */
function fixtureStatus({ errors = [] } = {}) {
  return {
    ok: true,
    dbPath: '/tmp/context.db',
    errors,
    session: {
      sessionId: '01a25f8c-c20b-7469-a451-9711a049fe42',
      source: 'agent',
      harness: 'pi',
      lastResponseTime: NOW - 180_000,
      inputTokens: 90_100,
      usagePercentage: 42.5,
      contextLimit: 200_000,
      contextLimitProvenance: 'observed',
      modelKey: 'buddy/coder-b',
      systemPromptTokens: 12_000,
      conversationTokens: 7_400,
      toolCallTokens: 2_300,
      memoryBlockCount: 3,
      newWorkTokens: 4_100,
      totalInputTokens: 90_100,
      protectedTokens: 18_000,
      boundaryOrdinal: 4,
      executeThresholdHits: 2,
      cacheTtl: '5m',
      compartmentInProgress: false,
      historianFailureCount: 0,
      historianLastFailureAt: 0,
      historianLastError: null,
      lastTransformError: null,
      projectPath: '/home/shay/extensions/orca-magic-context',
      counts: {
        compartments: 2,
        latestCompartment: { sequence: 2, title: 'second', createdAt: NOW - 60_000 },
        memories: 2,
        sessionNotes: 2,
        smartNotes: 1,
        sessionFacts: 2,
        tags: {
          counts: { active: 2, dropped: 1, compacted: 1 },
          tokens: { active: 1_200, dropped: 2_000, compacted: 300 },
          total: 4
        },
        pendingOps: { total: 3, byOperation: [{ operation: 'drop', count: 2 }, { operation: 'merge', count: 1 }] },
        historian: {
          runs: { success: 2, failed: 1, noop: 0 },
          lastRun: { status: 'failed', failureReason: 'provider 429', compartmentsProduced: 0, at: NOW - 120_000 }
        },
        toolDefinitions: {
          provider: 'buddy',
          model: 'coder-b',
          agent: 'build',
          tools: 2,
          tokens: 4_000,
          recordedAt: NOW - 3_600_000
        },
        dream: {
          startedAt: NOW - 7_200_000,
          finishedAt: NOW - 3_600_000,
          tasksSucceeded: 3,
          tasksFailed: 1,
          smartNotesSurfaced: 2,
          smartNotesPending: 1
        }
      }
    }
  }
}

/** One section by title, failing loudly when the section is missing. */
function section(snapshot, title) {
  const found = snapshot.sections.find((entry) => entry.title === title)
  assert.ok(found, `no ${title} section in ${snapshot.sections.map((s) => s.title).join(', ')}`)
  return found
}

/** One row by label inside a section. */
function row(snapshot, title, label) {
  const found = section(snapshot, title).rows.find((entry) => entry.label === label)
  assert.ok(found, `no ${label} row in ${title}`)
  return found
}

test('the snapshot carries the status bar text and the session header', () => {
  const snapshot = buildSnapshot(fixtureStatus(), NOW)
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.generatedAt, NOW)
  assert.equal(snapshot.statusLine, 'mc: 90.1K (43%) · idle')
  assert.equal(snapshot.tone, 'neutral')
  assert.equal(snapshot.session.shortId, '01a25f8c')
  assert.equal(snapshot.session.contextLabel, '43%')
  assert.equal(snapshot.session.lastResponseAge, '3m ago')
  assert.equal(snapshot.session.source, 'agent')
})

test('every section Magic Context`s sidebar shows is present, in its order', () => {
  const snapshot = buildSnapshot(fixtureStatus(), NOW)
  assert.deepEqual(
    snapshot.sections.map((entry) => entry.title),
    [
      'System',
      'Context',
      'Compartments',
      'Memories',
      'User Profile',
      'Conversation',
      'Tool Defs',
      'Tags',
      'Reductions',
      'Historian',
      'Dreamer'
    ]
  )
})

test('a profile version of zero reads as "no m0 built yet", not version zero', () => {
  // Magic Context stores 0 until it builds the cached m0. Printing that 0 invites a hunt for a bug
  // that is not there, so the row goes to a dash and says why.
  const status = fixtureStatus()
  status.session.cachedProfileVersion = 0
  status.session.counts.profileVersion = 0
  const snapshot = buildSnapshot(status, NOW)
  const cached = row(snapshot, 'User Profile', 'Cached m0')
  assert.equal(cached.value, '—')
})

test('a profile block built from an older profile version says it is stale', () => {
  const status = fixtureStatus()
  status.session.cachedProfileVersion = 17
  status.session.counts.profileVersion = 19
  const snapshot = buildSnapshot(status, NOW)
  assert.match(row(snapshot, 'User Profile', 'Cached m0').note, /stale/)
})

test('the numbers come through formatted, not recomputed', () => {
  const snapshot = buildSnapshot(fixtureStatus(), NOW)
  assert.equal(row(snapshot, 'System', 'Model').value, 'buddy/coder-b')
  assert.equal(row(snapshot, 'System', 'Context limit').value, '200K')
  assert.equal(row(snapshot, 'System', 'Context limit').note, 'observed')
  assert.equal(row(snapshot, 'System', 'System prompt').value, '12K')
  assert.equal(row(snapshot, 'Context', 'Used').value, '42.5%')
  assert.equal(row(snapshot, 'Context', 'Input').value, '90.1K / 200K')
  assert.equal(row(snapshot, 'Context', 'Protected').value, '18K')
  assert.equal(row(snapshot, 'Context', 'Boundary').value, 'ordinal 4')
  assert.equal(row(snapshot, 'Context', 'Threshold hits').value, '2')
  assert.equal(row(snapshot, 'Compartments', 'Count').value, '2')
  assert.equal(row(snapshot, 'Compartments', 'Latest').value, '#2 second')
  assert.equal(row(snapshot, 'Compartments', 'Latest age').value, '1m ago')
  assert.equal(row(snapshot, 'Memories', 'Active (project)').value, '2')
  assert.equal(row(snapshot, 'Conversation', 'Tool calls').value, '2.3K')
  assert.equal(row(snapshot, 'Tool Defs', 'Schema cost').value, '4K')
  assert.equal(row(snapshot, 'Tool Defs', 'Schema cost').note, '2 tools, coder-b')
  assert.equal(row(snapshot, 'Tags', 'Dropped').value, '1')
  assert.equal(row(snapshot, 'Reductions', 'Pending').value, '3')
  assert.equal(row(snapshot, 'Reductions', 'Pending').note, 'drop 2, merge 1')
  assert.equal(row(snapshot, 'Reductions', 'Dropped tokens').value, '2K')
  assert.equal(row(snapshot, 'Historian', 'Runs').value, '2 ok, 1 failed')
  assert.equal(row(snapshot, 'Historian', 'Last run').value, 'failed · 2m ago')
  assert.equal(row(snapshot, 'Historian', 'Last run').note, 'provider 429')
  assert.equal(row(snapshot, 'Dreamer', 'Tasks').value, '3 ok, 1 failed')
})

test('a count that could not be read shows a dash, never a zero', () => {
  const status = fixtureStatus({ errors: [{ field: 'tags', message: 'no such table: tags' }] })
  status.session.counts.tags = null
  const snapshot = buildSnapshot(status, NOW)
  assert.equal(row(snapshot, 'Tags', 'Total').value, '—')
  assert.equal(row(snapshot, 'Reductions', 'Dropped tokens').value, '—')
  assert.deepEqual(snapshot.errors, [{ field: 'tags', message: 'no such table: tags' }])
})

test('a project-scoped count with no project binding reads as a dash', () => {
  const status = fixtureStatus()
  status.session.projectPath = null
  status.session.counts.memories = null
  status.session.counts.smartNotes = null
  status.session.counts.dream = null
  const snapshot = buildSnapshot(status, NOW)
  assert.equal(row(snapshot, 'Memories', 'Active (project)').value, '—')
  assert.equal(row(snapshot, 'Dreamer', 'Last run').value, '—')
  assert.equal(row(snapshot, 'Dreamer', 'Last run').note, 'never ran for this project')
})

test('no measurements yet reads as "not measured", not as zero cost', () => {
  const status = fixtureStatus()
  status.session.counts.toolDefinitions = null
  const snapshot = buildSnapshot(status, NOW)
  assert.equal(row(snapshot, 'Tool Defs', 'Schema cost').value, '—')
  assert.equal(row(snapshot, 'Tool Defs', 'Schema cost').note, 'not measured yet')
})

test('an unreadable database and an empty database both keep every section empty', () => {
  const failed = buildSnapshot({ ok: false, dbPath: '/tmp/x', error: 'unable to open', errors: [] }, NOW)
  assert.equal(failed.ok, false)
  assert.equal(failed.session, null)
  assert.deepEqual(failed.sections, [])
  assert.equal(failed.statusLine, 'mc: -- (--) · no database')

  const empty = buildSnapshot({ ok: true, dbPath: '/tmp/x', session: null, errors: [] }, NOW)
  assert.equal(empty.session, null)
  assert.deepEqual(empty.sections, [])
  assert.equal(empty.statusLine, 'mc: -- (--) · no session')
})

test('ages are coarse and honest about unknown timestamps', () => {
  assert.equal(ageLabel(0, NOW), 'unknown')
  assert.equal(ageLabel(Number.NaN, NOW), 'unknown')
  assert.equal(ageLabel(NOW - 5_000, NOW), 'just now')
  assert.equal(ageLabel(NOW - 600_000, NOW), '10m ago')
  assert.equal(ageLabel(NOW - 7_200_000, NOW), '2h ago')
  assert.equal(ageLabel(NOW - 172_800_000, NOW), '2d ago')
})

test('the panel only reads fields the snapshot declares', () => {
  const panel = readFileSync(join(HERE, '..', 'panel', 'panel.tsx'), 'utf8')
  const protocol = readFileSync(join(HERE, '..', 'protocol.ts'), 'utf8')
  const snapshot = buildSnapshot(fixtureStatus(), NOW)

  // `session.x` / `data.x` / `section.x` reads in the panel must exist in the snapshot it renders.
  const sessionFields = new Set([
    ...Object.keys(snapshot.session),
    'source',
    'harness',
    'shortId',
    'contextPercent',
    'contextLabel',
    'lastResponseAge',
    'historian',
    'historianFailures',
    'historianLastError',
    'lastTransformError',
    'projectPath'
  ])
  for (const match of panel.matchAll(/\bsession\.([a-zA-Z]+)/g)) {
    assert.ok(sessionFields.has(match[1]), `panel reads session.${match[1]}, which the snapshot lacks`)
  }
  for (const match of panel.matchAll(/\bdata\.(session|sections|errors|ok|dbPath|error|tone)\b/g)) {
    assert.ok(match[1] in snapshot, `panel reads data.${match[1]}, which the snapshot lacks`)
  }
  // The panel's row contract is the protocol's, so a field added to one must be added to the other.
  assert.match(protocol, /label: string\n  value: string/)
  assert.match(protocol, /note\?: string/)
})

test('the snapshot is JSON: no undefined anywhere, and it survives a round trip', () => {
  // Orca parses every panel answer with its own JSON schema (z.json()). A single `note: undefined`
  // in a row made the whole answer "answered with a non-JSON value" and the panel showed nothing.
  const shapes = [
    fixtureStatus(),
    fixtureStatus({ errors: [{ field: 'tags', message: 'no such table: tags' }] }),
    { ok: true, dbPath: '/tmp/x', session: null, errors: [] },
    { ok: false, dbPath: '/tmp/x', error: 'unable to open', errors: [] }
  ]
  for (const status of shapes) {
    const snapshot = buildSnapshot(status, NOW)
    const paths = []
    const walk = (value, path) => {
      if (Array.isArray(value)) {
        value.forEach((entry, index) => walk(entry, `${path}[${index}]`))
        return
      }
      if (value === null || typeof value !== 'object') {
        if (value === undefined) {
          paths.push(path)
        }
        return
      }
      for (const [key, inner] of Object.entries(value)) {
        walk(inner, path === '' ? key : `${path}.${key}`)
      }
    }
    walk(snapshot, '')
    assert.deepEqual(paths, [], `undefined values at ${paths.join(', ')}`)
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot, 'the snapshot must survive JSON')
  }
})
