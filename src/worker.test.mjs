// The worker end to end: it reads the database, keeps the status bar item current, pushes to open
// panels, stops polling when nothing is watching, and follows the database being renamed away and
// put back. Node's mock timers stand in for the clock, so no test waits.
import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import activate, { deactivate } from '../worker/main.mjs'
import { fixtureDb, SESSION, tempDir } from './mc/test-fixture.mjs'

/** The smallest host the worker uses: settings, one status bar item, and panel handlers. */
function fakeOrca({ settings = {}, statusBarEnabled = true, agents = null } = {}) {
  // One array serves both sides: the worker calls `update`, the test reads what it recorded.
  const statusBarCalls = []
  statusBarCalls.update = async (item) => {
    statusBarCalls.push(item)
  }
  const pushed = []
  const handlers = new Map()
  const logs = []
  /** Every `agents.list` call, so a test can see which workspace was asked about. */
  const agentCalls = []
  return {
    statusBar: statusBarEnabled ? statusBarCalls : undefined,
    statusBarCalls,
    pushed,
    handlers,
    logs,
    agentCalls,
    grantedCapabilities: ['settings:own', 'agent:read'],
    settings: { get: async () => ({ dbPath: '', pollSeconds: 2, statusBar: true, ...settings }) },
    agents: {
      list: async (params) => {
        agentCalls.push(params)
        return { agents: agents ?? [] }
      }
    },
    panels: {
      handle: (name, handler) => handlers.set(name, handler),
      post: (name, snapshot) => pushed.push({ name, snapshot })
    },
    log: (message) => logs.push(message)
  }
}

// Orca names the caller as `{ id, surface, contributionId }`. A test that passed the string 'p1'
// once hid a bug where the worker read this as a string, registered no panel at all, and therefore
// never pushed an update — the panel showed its first read forever.
const panelContext = {
  panel: { id: 'p1', surface: 'panel', contributionId: 'magic-context' },
  signal: new AbortController().signal
}

/** Lets queued promise jobs run: the timers are mocked, `setImmediate` is not. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

test('activation publishes the status line and answers a panel', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath } })
  try {
    await activate(orca)
    assert.equal(orca.statusBar.length, 1)
    assert.equal(orca.statusBar[0].id, 'context')
    assert.equal(orca.statusBar[0].visible, true)
    assert.match(orca.statusBar[0].text, /^mc: 90\.1K \(\d+%\) · idle$/)
    assert.equal(orca.statusBar[0].tone, 'neutral')

    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.session.shortId, '01a25f8c')
    // The panel is fed the same view its own tests pin.
    assert.equal(snapshot.view.title, '⚡ Magic Context Status')
    const memory = snapshot.view.sections.find((entry) => entry.title === 'Memory')
    assert.equal(memory.rows.find((row) => row.label === 'Active').value, '2')
    assert.equal(snapshot.view.sections.length, 7)
    assert.deepEqual(snapshot.errors, [])
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a poll refreshes the status bar and pushes to the open panel', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath, pollSeconds: 2 } })
  try {
    await activate(orca)
    await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    const afterSnapshot = orca.statusBar.length

    t.mock.timers.tick(2000)
    await settle()
    assert.equal(orca.statusBar.length, afterSnapshot + 1, 'the poll updates the status bar item')
    assert.equal(orca.pushed.length, 1, 'the poll pushes to the subscribed panel')
    assert.equal(orca.pushed[0].name, 'mc.snapshot')
    assert.equal(orca.pushed[0].snapshot.ok, true)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('turning the status bar item off hides it and stops polling with no panel open', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath, statusBar: false, pollSeconds: 2 } })
  try {
    await activate(orca)
    assert.deepEqual(orca.statusBar.at(-1), { id: 'context', visible: false })
    await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    t.mock.timers.tick(10_000)
    await settle()
    assert.equal(orca.statusBar.length, 1, 'nothing polls while the item is off')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a renamed database degrades on the next read and recovers when it comes back', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath, pollSeconds: 2 } })
  const away = `${dir}/away.db`
  try {
    await activate(orca)
    assert.match(orca.statusBar.at(-1).text, /^mc: 90\.1K/)

    renameSync(dbPath, away)
    const failed = await orca.handlers.get('mc.refresh')(undefined, panelContext)
    assert.equal(failed.ok, false)
    assert.match(failed.statusLine, /^mc: -- \(--\) · no database$/)
    assert.equal(orca.statusBar.at(-1).text, 'mc: -- (--) · no database')

    renameSync(away, dbPath)
    t.mock.timers.tick(2000)
    await settle()
    assert.match(orca.statusBar.at(-1).text, /^mc: 90\.1K/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('deactivate stops the timer, so nothing reads after the worker is gone', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath, pollSeconds: 2 } })
  try {
    await activate(orca)
    const before = orca.statusBar.length
    await deactivate()
    t.mock.timers.tick(10_000)
    await settle()
    assert.equal(orca.statusBar.length, before)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a host without a status bar still answers panels', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath }, statusBarEnabled: false })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.ok, true)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('the focused agent decides which session shows, whatever its harness', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  // An opencode session older than the pi one: only the agent can pick it.
  const db = new DatabaseSync(dbPath)
  db.prepare(
    'insert into session_meta (session_id, harness, last_response_time, last_input_tokens, last_context_percentage, is_subagent) values (?,?,?,?,?,?)'
  ).run('oc-focused', 'opencode', 1_600_000_000_000, 4_200, 12, 0)
  db.close()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({
    settings: { dbPath },
    agents: [{ sessionId: 'oc-focused', agent: 'opencode', state: 'working', stateStartedAt: 1 }]
  })
  try {
    await activate(orca)
    assert.equal(orca.statusBar.at(-1).text, 'mc: 4.2K (12%) · idle')
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.session.harness, 'opencode')
    assert.equal(snapshot.session.source, 'agent')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('with no agent to ask, the newest session is shown and labelled as such', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath } })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.session.source, 'recent')
    assert.equal(snapshot.session.harness, 'pi')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('the worker says what it decided, where the plugin host is, and who it read', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath } })
  try {
    await activate(orca)
    const logs = orca.logs.join('\n')
    // Which machine runs this worker matters: the panel may be on another one.
    assert.match(logs, /worker started on \w+/)
    assert.match(logs, /capabilities=\["settings:own","agent:read"\]/)
    assert.match(logs, /settings \{"statusBar":true,"pollSeconds":2,"dbPath":/)
    assert.match(logs, /context\.db readable \(/)
    assert.match(logs, /read startup — session=01a25f8c source=recent agent=- errors=0 sections=7/)
    assert.match(logs, /status bar item shown — "mc: 90\.1K/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('what the worker answers is JSON, so the panel gets it instead of an error', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath } })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    // Orca parses panel answers with z.json(); one undefined key fails the whole answer.
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot)
    assert.match(orca.logs.join('\n'), /mc\.snapshot answered \(cached\) panel=p1/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a field that cannot be read is logged once, not on every poll', async (t) => {
  const { dbPath, cleanup } = tempDir()
  // No tags table: the panel shows a dash and the log has to say why.
  fixtureDb(dbPath, {
    tables: ['compartments', 'memories', 'notes', 'pending_ops', 'historian_runs', 'dream_runs', 'session_facts']
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath } })
  try {
    await activate(orca)
    t.mock.timers.tick(2000)
    await settle()
    t.mock.timers.tick(2000)
    await settle()
    const lines = orca.logs.filter((line) => line.includes('read failed — tags:'))
    assert.equal(lines.length, 1, `expected one tags line, got ${lines.length}`)
    assert.match(lines[0], /no such table: tags/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a poll pushes to the panel that asked, so the panel is not frozen at its first read', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath, pollSeconds: 2 } })
  try {
    await activate(orca)
    await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    const pushedBefore = orca.pushed.length

    t.mock.timers.tick(2000)
    await settle()

    assert.ok(
      orca.pushed.length > pushedBefore,
      'a registered panel must hear each poll: without this it keeps showing its mount-time read'
    )
    assert.equal(orca.pushed.at(-1).name, 'mc.snapshot')
    assert.match(orca.logs.join('\n'), /panel p1 attached \(1 open\)/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('the panel`s workspace decides which project`s session is read', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  // The host names the fixture's own session as the one running in this workspace.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({
    settings: { dbPath },
    agents: [
      {
        terminalId: 't1',
        title: 'pi',
        agent: 'pi',
        state: 'working',
        stateStartedAt: 10,
        sessionId: SESSION
      }
    ]
  })
  try {
    await activate(orca)
    await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    // The first read has no workspace to name yet.
    assert.deepEqual(orca.agentCalls.at(-1), {})

    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'ws-project-b' },
      panelContext
    )
    assert.deepEqual(orca.agentCalls.at(-1), { workspaceId: 'ws-project-b' })
    assert.equal(snapshot.session.source, 'agent')
    assert.equal(snapshot.session.shortId, '01a25f8c')
    // The hint is remembered, so the poll keeps following the same project.
    t.mock.timers.tick(2000)
    await settle()
    assert.deepEqual(orca.agentCalls.at(-1), { workspaceId: 'ws-project-b' })
  } finally {
    await deactivate()
    cleanup()
  }
})
