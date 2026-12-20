// What the panel shows, given one read of the database.
//
// These tests pin the view Magic Context's own `/ctx-status` shows: the same section titles, the same
// row labels, the same order, and the same number formatting. The rows are produced from a real
// database built to Magic Context's schema, so a query that stops working fails here rather than in
// the panel.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { readGlobalStatus, readProjectStatus, readStatus } from './read.mjs'
import { buildSessions, buildSnapshot } from './snapshot.mjs'
import { fixtureDb, PROJECT, SESSION, tempDir } from './test-fixture.mjs'

const NOW = 1_700_000_180_000

/** A fixture database plus the catalog and config the view reads next to it. */
function setup(options = {}) {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath, options)
  if (options.catalog !== false) {
    writeFileSync(
      join(dir, 'model-context-limits-pi.json'),
      JSON.stringify({
        'buddy/coder-b': { contextLimit: 1_000_000, outputLimit: 250_000 }
      })
    )
  }
  return { dir, dbPath, cleanup }
}

function snapshotOf(dbPath, options = {}) {
  const config = options.config === undefined ? { execute_threshold_percentage: 30 } : options.config
  const status = readStatus(dbPath, { sessionId: SESSION, now: NOW, config })
  const projectPath = options.projectPath === undefined ? PROJECT : options.projectPath
  const project = projectPath === null ? null : readProjectStatus(dbPath, projectPath, { config })
  const globalStatus = readGlobalStatus(dbPath, { config })
  return buildSnapshot(status, NOW, {
    version: '0.49.132',
    project,
    globalStatus,
    projectNotice:
      projectPath === null
        ? { code: 'project-unknown', message: 'unknown project' }
        : project?.ok === false
          ? { code: 'project-read-failed', message: project.error }
          : null
  })
}

/** The section titles, in the order the panel draws them. */
function titles(view) {
  return view.sections.map((section) => section.title)
}

/** One section's rows as `label: value` strings. */
function rows(view, title) {
  const section = view.sections.find((candidate) => candidate.title === title)
  assert.ok(section !== undefined, `no section ${title}`)
  return section.rows.map((row) => `${row.label}: ${row.value}`)
}

test('the view is Magic Context`s own status view', (t) => {
  const { dbPath, cleanup } = setup()
  t.after(cleanup)

  const snapshot = snapshotOf(dbPath)
  const view = snapshot.view
  assert.equal(view.title, '⚡ Magic Context Status')
  assert.equal(view.version, 'v0.49.132')
  // Pressure against the configured execute threshold, then the absolute count.
  assert.equal(view.headline.left.text, '42.5% / 30%')
  // `750K` is what Magic Context prints for the same window: 1M minus the 250K output reserve, with
  // the wall margin inside the number it rounds.
  assert.equal(view.headline.right.text, '90K / 746K tokens')
  assert.equal(view.windowLine, '90.1k / 745.9k usable · window 1m · 250k output reserve')
})

test('the sections and their rows are Magic Context`s, in its order', (t) => {
  const { dbPath, cleanup } = setup()
  t.after(cleanup)

  const snapshot = snapshotOf(dbPath)
  const view = snapshot.view
  assert.deepEqual(titles(view), [
    'Tags',
    'Reductions',
    'Pending Queue',
    'Context Details',
    'Cache TTL',
    'History Compression',
    'Memory'
  ])

  assert.deepEqual(rows(view, 'Tags'), ['Active: 2 (~5 KB)', 'Dropped: 1', 'Total: 4'])
  assert.deepEqual(rows(view, 'Reductions'), [
    'Execute threshold: 30%',
    'Last reduce anchor: 175K tok'
  ])
  assert.deepEqual(rows(view, 'Pending Queue'), ['Drops: 3', 'Marker: healthy'])
  assert.deepEqual(rows(view, 'Context Details'), [
    'Protected tags: —',
    'Subagent: no',
    'Denominator: 745904 tokens',
    'Window source: observed'
  ])
  assert.deepEqual(rows(view, 'Cache TTL'), [
    // The session froze Magic Context's built-in default, which is what its own view prints.
    'Configured: 5m (built-in default, frozen for this session)',
    'Last response: 3m ago',
    'Remaining: 2m 0s',
    'Auto-execute: at ≥30%'
  ])
  assert.deepEqual(rows(view, 'History Compression'), [
    'History block: ~1K tok',
    // 745904 × 30% × 15% = 33565, printed the way Magic Context prints it.
    'Budget: ~34K tok (4% used)',
  ])
  assert.deepEqual(rows(view, 'Memory'), ['Memory injected (this session): 3'])
  // Project-wide rows are not repeated inside the session's status: they sit in `project`.
  assert.deepEqual(
    snapshot.project.rows.map((row) => `${row.label}: ${row.value}`),
    [
      `Project: ${PROJECT}`,
      'Memories active: 2',
      'Memory categories: CONSTRAINTS 1 · PROJECT_RULES 1',
      'Memory importance: 0-19 0 · 20-39 0 · 40-59 1 · 60-79 0 · 80-100 1 · 1 unclassified',
      'Smart notes ready: 1',
      'Smart notes pending: 1',
      'Project docs: 2 files · v3',
      'Primers active: 2',
      'Primers last observed: last 11d ago',
      'Dreamer last run: last 5d ago',
      'Dreamer failing: curate — provider 429',
      'Dreamer skipped: evaluate-smart-notes: smart notes disabled',
      'Dreamer backlog: map-memories 1/2 · verify 1/1 · classify-memories 0/2 · evaluate-smart-notes 1/1 · promote-primers 1/1 · refresh-primers 1/2',
      'Dreamer unsupported: —',
      'Project state: epoch 42 · updated 11d ago',
      'Embedding model: test-model (chunk test-chunk)',
      'Embedding coverage: memories 1/2 · commits 1/2'
    ]
  )
  // The global/user layer is separate from both the session view and the project card.
  assert.deepEqual(
    snapshot.global.rows.map((row) => `${row.label}: ${row.value}`),
    ['User Profile active: 2', 'User Profile version: 19', 'Config: loaded']
  )
})

test('the token bar is the attribution of the cached m[0] blocks', (t) => {
  const { dbPath, cleanup } = setup()
  t.after(cleanup)

  const view = snapshotOf(dbPath).view
  assert.deepEqual(
    view.bar.map((segment) => `${segment.label}: ${segment.tokens}`),
    // The counts include the block's own tags, because Magic Context tokenizes the block it sends.
    [
      'System: 12000',
      'Docs: 359',
      'Compartments (2): 1410',
      'Memories (3): 290',
      'User Profile: 79',
      // Conversation is the remainder after every named bucket, so it moves when Tool Defs is known.
      'Conversation: 69662',
      'Tool Calls: 2300',
      // The newest tool-schema measurement: 1200 + 2800 tokens.
      'Tool Defs: 4000'
    ]
  )
  assert.deepEqual(
    view.breakdown.map((row) => `${row.label} ${row.value}`),
    [
      'System 12K (13.3%)',
      'Docs 359 (0.4%)',
      'Compartments (2) 1K (1.6%)',
      'Memories (3) 290 (0.3%)',
      'User Profile 79 (0.1%)',
      'Conversation 70K (77.3%)',
      'Tool Calls 2K (2.6%)',
      'Tool Defs 4K (4.4%)'
    ]
  )
})

test('a failing maintenance task is named, not hidden behind a blank row', (t) => {
  const { dbPath, cleanup } = setup()
  t.after(cleanup)

  const snapshot = snapshotOf(dbPath)
  assert.deepEqual(snapshot.view.warnings, [])
  assert.deepEqual(snapshot.project.warnings, [
    {
      text: 'A background maintenance task keeps failing on its schedule. Check the Magic Context log.',
      detail: 'curate: provider 429',
      tone: 'warning'
    }
  ])
})

test('global/user rows stay outside the session and project layers, with tick failure named', (t) => {
  const { dbPath, cleanup } = setup()
  t.after(cleanup)
  const db = new DatabaseSync(dbPath)
  db.prepare('insert into schema_migrations_meta values (?,?)').run(
    'dreamer_tick_last_failure',
    JSON.stringify({ at: NOW - 3 * 60_000, stage: 'tick', message: 'provider 429' })
  )
  db.close()
  const config = { execute_threshold_percentage: 30 }
  const snapshot = buildSnapshot(readStatus(dbPath, { sessionId: SESSION, now: NOW, config }), NOW, {
    version: '0.49.132',
    project: readProjectStatus(dbPath, PROJECT, { config }),
    globalStatus: readGlobalStatus(dbPath, { config })
  })
  assert.deepEqual(
    snapshot.global.rows.map((row) => `${row.label}: ${row.value}`),
    [
      'User Profile active: 2',
      'User Profile version: 19',
      'Config: loaded',
      'Dreamer blocked: tick failed 3m ago'
    ]
  )
  // The session view has no global/project counters; User Profile there is only the m[0] token bucket.
  assert.equal(JSON.stringify(snapshot.view).includes('User Profile active'), false)
  assert.equal(JSON.stringify(snapshot.view).includes('Memories active'), false)
  assert.equal(JSON.stringify(snapshot.view).includes('Dreamer blocked'), false)
})

test('a database with no catalog entry still shows the count it recorded', (t) => {
  const { dbPath, cleanup } = setup({ catalog: false })
  t.after(cleanup)

  const view = snapshotOf(dbPath).view
  // No catalog entry: no window line to draw, and the denominator is the detected limit.
  assert.equal(view.windowLine, null)
  assert.equal(view.headline.right.text, '90K / 200K tokens')
  assert.deepEqual(rows(view, 'Context Details')[2], 'Denominator: 200000 tokens')
})

test('compartments still served from m[1] are counted, not pinned to m[0]', (t) => {
  const { dbPath, cleanup } = setup()
  t.after(cleanup)
  // Magic Context serves compartments published since the last m[0] fold from m[1]; counting m[0]
  // alone would show the empty wrapper's size for a session that just compartmented.
  const db = new DatabaseSync(dbPath)
  db.prepare('update session_meta set cached_m1_bytes = ?').run(
    Buffer.from(`<new-compartments>${'y'.repeat(1_400)}</new-compartments>`)
  )
  db.close()

  const view = snapshotOf(dbPath).view
  const compartment = view.bar.find((segment) => segment.label.startsWith('Compartments'))
  // m[0]'s session-history (1410) plus the m[1] block including its own tags (411).
  assert.equal(compartment.tokens, 1_410 + 411)
})

test('a session with no cached m[0] leaves the buckets unknown, not zero', (t) => {
  const { dbPath, cleanup } = setup()
  t.after(cleanup)
  // Magic Context writes this text; without it there is no attribution to count.
  const db = new DatabaseSync(dbPath)
  db.exec('update session_meta set cached_m0_bytes = null')
  db.close()

  const view = snapshotOf(dbPath).view
  assert.equal(view.bar.some((segment) => segment.label.startsWith('Compartments')), false)
  assert.equal(view.bar.some((segment) => segment.label.startsWith('Memories')), false)
  assert.deepEqual(rows(view, 'History Compression').slice(0, 1), ['History block: ~— tok'])
})



test('a count that could not be read shows a dash, never a zero', (t) => {
  // An older schema without the tags table: the count is unknown, which is not the same as zero.
  const { dbPath, cleanup } = setup({ tables: ['compartments', 'memories', 'notes'] })
  t.after(cleanup)

  const status = readStatus(dbPath, { sessionId: SESSION, now: NOW })
  const snapshot = buildSnapshot(status, NOW, {
    version: '0.49.132',
    project: readProjectStatus(dbPath, PROJECT),
    globalStatus: readGlobalStatus(dbPath)
  })
  const view = snapshot.view
  assert.deepEqual(rows(view, 'Tags'), ['Active: —', 'Dropped: —', 'Total: —'])
  assert.ok(status.errors.some((error) => error.field === 'tags'))
  // Every other section still draws: one unreadable table costs its own rows only.
  assert.deepEqual(rows(view, 'Memory'), ['Memory injected (this session): 3'])
  assert.equal(
    snapshot.project.rows.find((row) => row.label === 'Memories active')?.value,
    '2'
  )
})

test('an unreadable database says so instead of drawing a view', (t) => {
  const { dir, cleanup } = tempDir()
  t.after(cleanup)
  const missing = join(dir, 'nothing.db')

  const snapshot = buildSnapshot(readStatus(missing, { sessionId: SESSION, now: NOW }), NOW)
  assert.equal(snapshot.ok, false)
  assert.equal(snapshot.view, null)
  assert.match(snapshot.error, /no such file|unable to open|EMPTY/i)
})

test('an empty database has no session to describe', (t) => {
  const { dbPath, cleanup } = setup({ seed: false })
  t.after(cleanup)

  const snapshot = snapshotOf(dbPath)
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.view, null)
})

test('the panel-facing snapshot carries no undefined values', (t) => {
  const { dbPath, cleanup } = setup()
  t.after(cleanup)

  const snapshot = snapshotOf(dbPath)
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot)
})

test('a compacted session swaps to Magic Context`s knowledge view', (t) => {
  const { dbPath, cleanup } = setup()
  t.after(cleanup)

  const snapshot = snapshotOf(dbPath, { config: { compaction_enabled: false } })
  const view = snapshot.view
  assert.deepEqual(titles(view), ['Knowledge'])
  assert.deepEqual(rows(view, 'Knowledge'), [
    'Notes: 2',
    // The fixture has compartments, so Magic Context lists them in the knowledge view too.
    'Archived compartments: 2'
  ])
  assert.deepEqual(
    snapshot.project.rows.map((row) => `${row.label}: ${row.value}`),
    [
      `Project: ${PROJECT}`,
      'Memories active: 2',
      'Memory categories: CONSTRAINTS 1 · PROJECT_RULES 1',
      'Memory importance: 0-19 0 · 20-39 0 · 40-59 1 · 60-79 0 · 80-100 1 · 1 unclassified',
      'Smart notes ready: 1',
      'Smart notes pending: 1',
      'Project docs: 2 files · v3',
      'Primers active: 2',
      'Primers last observed: last 11d ago',
      'Dreamer last run: last 5d ago',
      'Dreamer failing: curate — provider 429',
      'Dreamer skipped: evaluate-smart-notes: smart notes disabled',
      'Dreamer backlog: map-memories 1/2 · verify 1/1 · classify-memories 0/2 · evaluate-smart-notes 1/1 · promote-primers 1/1 · refresh-primers 1/2',
      'Dreamer unsupported: —',
      'Project state: epoch 42 · updated 11d ago',
      'Embedding model: test-model (chunk test-chunk)',
      'Embedding coverage: memories 1/2 · commits 1/2'
    ]
  )
})

test('the project session list marks the session on screen and says how many it left out', () => {
  const list = buildSessions({
    project: 'git:abc',
    from: 'workspace',
    now: NOW,
    current: SESSION,
    total: 5,
    sessions: [
      { sessionId: 'aaaa1111', harness: 'pi', lastResponseTime: NOW - 5 * 60_000 },
      { sessionId: SESSION, harness: 'opencode', lastResponseTime: NOW - 80 * 60_000 }
    ]
  })
  assert.equal(list.project, 'git:abc')
  assert.equal(list.from, 'workspace')
  assert.equal(list.windowDays, 7)
  assert.equal(list.more, 3)
  assert.deepEqual(
    list.rows.map((row) => [row.shortId, row.harness, row.age, row.current]),
    [
      ['aaaa1111', 'pi', '5m ago', false],
      [SESSION.slice(0, 8), 'opencode', '1h ago', true]
    ]
  )
})

test('an unknown project is no list at all, not an empty project', () => {
  // With no project key nothing can be listed: the panel draws no list rather than claiming the
  // project holds no sessions.
  assert.equal(buildSessions({ project: null, sessions: [] }), null)

  // A known project with nothing in the window is an empty list, and says how the key was found.
  const empty = buildSessions({ project: 'dir:abc', from: 'session', sessions: [], total: 0, now: NOW })
  assert.deepEqual(empty.rows, [])
  assert.equal(empty.more, 0)
  assert.equal(empty.from, 'session')

  // No session on screen: nothing is marked current.
  const unmarked = buildSessions({
    project: 'dir:abc',
    now: NOW,
    current: null,
    sessions: [{ sessionId: SESSION, harness: 'pi', lastResponseTime: NOW }]
  })
  assert.equal(unmarked.rows[0].current, false)
  assert.equal(unmarked.rows[0].age, 'just now')
})
