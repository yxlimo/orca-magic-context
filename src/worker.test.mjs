// The worker end to end: it reads the database, keeps the status bar item current, pushes to open
// panels, stops polling when nothing is watching, and follows the database being renamed away and
// put back. Node's mock timers stand in for the clock, so no test waits.
import assert from 'node:assert/strict'
import { mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import activateWorker, { deactivate } from '../worker/main.mjs'
import { directoryIdentity } from './mc/identity.mjs'
import { createRemoteSessionTitleLookup } from './remote/session-titles.mjs'
import { readPanelData } from './mc/query.mjs'
import { fixtureDb, PROJECT, SESSION, tempDir } from './mc/test-fixture.mjs'

/** The agent the fixture's session belongs to, as `agents.list` reports it. */
const defaultAgent = {
  terminalId: 't1',
  title: 'pi',
  agent: 'pi',
  state: 'working',
  stateStartedAt: 10,
  sessionId: SESSION
}
const OTHER_REMOTE = 'b0b0b0b0-1111-2222-3333-444444444444'

/**
 * The host, with the fixture's own session named as the agent running in it — the state the plugin
 * needs to show anything at all now that it only reports the session a host identifies.
 */
function fakeOrca({
  settings = {},
  statusBarMethod = true,
  agents = [defaultAgent],
  failing = null,
  stored = null,
  workspaces = [],
  workspaceContext = null,
  historySessions = [],
  terminalCreate = { terminalId: 't-log' }
} = {}) {
  const pushed = []
  const handlers = new Map()
  const logs = []
  /**
   * Every host call, in order. The fake has the *real* worker shape: `orca` has no `statusBar` and no
   * `agents` member — Orca's `PluginWorkerOrcaApi` reaches all of that through
   * `orca.host.call(name, params)`. A fake that grew those members is how the status bar kept showing
   * its manifest text: the real worker's `orca.statusBar?.update` was simply undefined, and optional
   * chaining returned without a word.
   */
  const calls = []
  const implemented = new Set(
    statusBarMethod === false
      ? [
          'agents.list',
          'agent.listSessions',
          'storage.get',
          'storage.set',
          'workspace.list',
          'workspace.readContext',
          'terminal.create'
        ]
      : [
          'statusBar.update',
          'agents.list',
          'agent.listSessions',
          'storage.get',
          'storage.set',
          'workspace.list',
          'workspace.readContext',
          'terminal.create'
        ]
  )
  /** The plugin's private store: a real key/value bag, so a choice can be seen to survive a restart. */
  const store = new Map(Object.entries(stored ?? {}))
  return {
    calls,
    pushed,
    handlers,
    logs,
    /** `statusBar.update` params, in order. */
    get statusBarCalls() {
      return calls.filter((call) => call.method === 'statusBar.update').map((call) => call.params)
    },
    /** `agents.list` params, so a test can see which workspace was asked about. */
    get agentCalls() {
      return calls.filter((call) => call.method === 'agents.list').map((call) => call.params)
    },
    /** The plugin's private store, so a test can pre-seed a remembered choice or read one back. */
    store,
    /** `storage.set` params, in order. */
    get storageWrites() {
      return calls.filter((call) => call.method === 'storage.set').map((call) => call.params)
    },
    grantedCapabilities: ['settings:own', 'agent:read', 'storage:own', 'terminal:send'],
    settings: { get: async () => ({ dbPath: '', pollSeconds: 2, statusBar: true, ...settings }) },
    host: {
      has: (method) => implemented.has(method),
      call: async (method, params) => {
        calls.push({ method, params })
        if (!implemented.has(method)) {
          throw new Error(`this Orca has no handler for ${method}`)
        }
        // A host that answers, then starts refusing, then answers again: the log must not repeat.
        // `workspaces` narrows a failure to some workspace ids — the observed `selector_not_found`
        // happens for one workspace while `agents.list()` (no workspace: the focused one) still works.
        const only = failing?.workspaces
        const narrowed = only === undefined || (params?.workspaceId !== undefined && only.includes(params.workspaceId))
        if (failing !== null && failing.methods.includes(method) && failing.now && narrowed) {
          throw new Error(failing.message)
        }
        if (method === 'workspace.readContext') {
          // The focused workspace's `workspaceId` (and terminals), or null when none is focused.
          return typeof workspaceContext === 'function' ? workspaceContext(params ?? {}) : workspaceContext
        }
        if (method === 'workspace.list') {
          // Each row carries the directory behind a workspace id, which the worker turns into a
          // Magic Context project identity; `hostId: 'local'` is the host this worker runs on.
          const rows = typeof workspaces === 'function' ? workspaces(params ?? {}) : workspaces
          return { workspaces: rows, truncated: false }
        }
        if (method === 'agent.listSessions') {
          return { sessions: historySessions, truncated: false }
        }
        if (method === 'agents.list') {
          // A function of the params, so a test can make the panel's workspace and the focused one
          // answer differently — which is the whole reason both are asked.
          const rows = typeof agents === 'function' ? agents(params ?? {}) : (agents ?? [])
          return { agents: rows }
        }
        if (method === 'storage.get') {
          return { value: store.has(params.key) ? store.get(params.key) : null }
        }
        if (method === 'storage.set') {
          store.set(params.key, params.value)
        }
        if (method === 'terminal.create') {
          if (terminalCreate instanceof Error) throw terminalCreate
          if (terminalCreate === null) throw new Error('terminal.create unavailable')
          return terminalCreate
        }
        return { ok: true }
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

/** Waits for the worker's background startup read (deferred so ready never waits for a remote read). */
async function waitForStartup(orca) {
  for (let i = 0; i < 2000; i += 1) {
    const line = orca.logs.find(
      (entry) =>
        entry.startsWith('mc: startup read complete') || entry.startsWith('mc: startup read failed')
    )
    if (line) {
      await settle()
      if (!line.startsWith('mc: startup read complete')) {
        throw new Error(line)
      }
      return
    }
    await settle()
  }
  throw new Error('startup read did not finish')
}

/** Existing tests exercise the worker after its first read; the slow-read test uses activateWorker. */
async function activate(orca, options) {
  await activateWorker(orca, options)
  await waitForStartup(orca)
}

test('activation publishes the status line and answers a panel', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath } })
  try {
    await activate(orca)
    assert.equal(orca.statusBarCalls.length, 1)
    assert.equal(orca.statusBarCalls[0].id, 'context')
    assert.equal(orca.statusBarCalls[0].visible, true)
    assert.match(orca.statusBarCalls[0].text, /^mc: 90\.1K \(\d+%\) · idle$/)
    assert.equal(orca.statusBarCalls[0].tone, 'neutral')

    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.session.shortId, '01a25f8c')
    // The panel is fed the same view its own tests pin.
    assert.equal(snapshot.view.title, '⚡ Magic Context Status')
    const memory = snapshot.view.sections.find((entry) => entry.title === 'Memory')
    assert.equal(
      memory.rows.find((row) => row.label === 'Memory injected (this session)').value,
      '3'
    )
    assert.equal(snapshot.project.rows.find((row) => row.label === 'Memories active').value, '2')
    assert.equal(snapshot.global.rows.find((row) => row.label === 'User Profile active').value, '2')
    assert.equal(snapshot.global.rows.find((row) => row.label === 'User Profile version').value, '19')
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
    const afterSnapshot = orca.statusBarCalls.length

    t.mock.timers.tick(2000)
    await settle()
    assert.equal(orca.statusBarCalls.length, afterSnapshot + 1, 'the poll updates the status bar item')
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
    assert.deepEqual(orca.statusBarCalls.at(-1), { id: 'context', visible: false })
    await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    t.mock.timers.tick(10_000)
    await settle()
    assert.equal(orca.statusBarCalls.length, 1, 'nothing polls while the item is off')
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
    assert.match(orca.statusBarCalls.at(-1).text, /^mc: 90\.1K/)

    renameSync(dbPath, away)
    const failed = await orca.handlers.get('mc.refresh')(undefined, panelContext)
    assert.equal(failed.ok, false)
    assert.match(failed.statusLine, /^mc: -- \(--\) · no database$/)
    assert.equal(orca.statusBarCalls.at(-1).text, 'mc: -- (--) · no database')

    renameSync(away, dbPath)
    t.mock.timers.tick(2000)
    await settle()
    assert.match(orca.statusBarCalls.at(-1).text, /^mc: 90\.1K/)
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
    const before = orca.statusBarCalls.length
    await deactivate()
    t.mock.timers.tick(10_000)
    await settle()
    assert.equal(orca.statusBarCalls.length, before)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a host without a status bar still answers panels, and says why the item never moves', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath }, statusBarMethod: false })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.ok, true)
    // Silence is what hid the real bug for releases: the item kept its manifest text and nothing said
    // so. A method this host cannot answer has to leave a line in the log.
    assert.match(orca.logs.join('\n'), /does not implement statusBar\.update/)
    assert.deepEqual(orca.statusBarCalls, [], 'nothing is sent to a method this host does not have')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('the status bar patch fits the limits Orca validates it against', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // A long path is normal on Windows, and a failed read puts it in the tooltip. Over the limit Orca
  // rejects the whole patch, which would freeze the item at whatever it last said.
  const nested = join(dir, 'a'.repeat(120), 'b'.repeat(120), 'c'.repeat(40))
  const orca = fakeOrca({ settings: { dbPath: `${nested}/context.db` } })
  try {
    await activate(orca)
    const last = orca.statusBarCalls.at(-1)
    assert.ok(last.text.length <= 64, `text is ${last.text.length} long`)
    assert.ok(last.tooltip.length <= 256, `tooltip is ${last.tooltip.length} long`)
    assert.match(last.tooltip, /…$/, 'a cut tooltip says it was cut')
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
    assert.equal(orca.statusBarCalls.at(-1).text, 'mc: 4.2K (12%) · idle')
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.session.harness, 'opencode')
    // The id the host named, not the newest row: this session is a year older than the fixture's own.
    assert.equal(snapshot.session.shortId, 'oc-focus')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('with no agent named, the panel shows no session instead of borrowing one', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The host lists nothing, yet the database has a session. Showing that one would be the panel
  // describing a conversation the user is not looking at.
  const orca = fakeOrca({ settings: { dbPath }, agents: [] })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.notice.code, 'no-session-signal')
    assert.equal(snapshot.view, null)
    assert.equal(orca.statusBarCalls.at(-1).text, 'mc: -- (--) · no session')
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
    assert.match(
      logs,
      /capabilities=\["settings:own","agent:read","storage:own","terminal:send"\]/
    )
    assert.match(logs, /settings \{"statusBar":true,"pollSeconds":2,"dbPath":/)
    assert.match(logs, /context\.db readable \(/)
    assert.match(logs, /read startup — session=01a25f8c notice=- agent=01a25f8c errors=0 sections=7/)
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
    // The first read has no workspace to name yet, so the two questions would be the same one: it is
    // asked once, and nothing claims to have asked this panel's workspace.
    assert.deepEqual(orca.agentCalls, [{}])
    assert.match(orca.logs.join('\n'), /term=- => \S+ orca=- from=focused context=- focused=1\/1\/1/)

    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'ws-project-b' },
      panelContext
    )
    // A named workspace is asked about directly. The focused list is not consulted: it may belong
    // to another workspace, and borrowing its agent is the bug this plugin exists to keep out.
    assert.deepEqual(orca.agentCalls.slice(-1), [{ workspaceId: 'ws-project-b' }])
    assert.equal(snapshot.session.shortId, '01a25f8c')
    // The hint is remembered, so the poll keeps following the same project.
    t.mock.timers.tick(2000)
    await settle()
    assert.deepEqual(orca.agentCalls.slice(-1), [{ workspaceId: 'ws-project-b' }])
  } finally {
    await deactivate()
    cleanup()
  }
})

test('the session an agent event named outranks the one the agent list would pick', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // A second session Magic Context knows, newer than the one the event names: without the event this
  // is what the automatic rule would show, so the assertion below really is about precedence.
  const db = new DatabaseSync(dbPath)
  db.prepare(
    'insert into session_meta (session_id, harness, last_response_time, is_subagent) values (?,?,?,?)'
  ).run('newer-session', 'pi', 1_900_000_000_000, 0)
  db.close()
  const orca = fakeOrca({
    settings: { dbPath },
    agents: [
      { sessionId: 'newer-session', agent: 'pi', state: 'working', stateStartedAt: 1, terminalId: 't1' }
    ]
  })
  try {
    await activate(orca)
    await orca.handlers.get('mc.snapshot')(undefined, panelContext)

    const snapshot = await orca.handlers.get('mc.refresh')(
      { sessionId: SESSION, terminalIds: ['t1'] },
      panelContext
    )

    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
    // The poll keeps following it, so the next read does not fall back to another conversation.
    t.mock.timers.tick(2000)
    await settle()
    assert.equal(orca.pushed.at(-1).snapshot.session.shortId, SESSION.slice(0, 8))
  } finally {
    await deactivate()
    cleanup()
  }
})

test('an event that names no session it can vouch for unpins the one in hand', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath }, agents: [] })
  try {
    await activate(orca)
    await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    // The panel knows its workspace first; only the session hint changes below, so this test cannot
    // pass by way of "another workspace clears it".
    await orca.handlers.get('mc.refresh')({ workspaceId: 'ws-a' }, panelContext)
    const first = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'ws-a', sessionId: SESSION, terminalIds: ['t1'] },
      panelContext
    )
    assert.equal(first.session.shortId, SESSION.slice(0, 8))

    // The panel could not tell whose event it saw (`sessionId: null`), so it must not keep showing
    // the session it had: that would be the same "whoever spoke last" mistake.
    const next = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'ws-a', terminalIds: ['t1'], sessionId: null },
      panelContext
    )
    assert.equal(next.session, null)
    assert.equal(next.notice.code, 'no-session-signal')
    // And the poll does not quietly restore it.
    t.mock.timers.tick(2000)
    await settle()
    assert.equal(orca.pushed.at(-1).snapshot.session, null)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('moving to another workspace forgets the session seen in the old one', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The listing answers for the focused workspace: no agents, so nothing rescues the old session.
  const orca = fakeOrca({ settings: { dbPath }, agents: [] })
  try {
    await activate(orca)
    await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    const here = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'ws-a', sessionId: SESSION },
      panelContext
    )
    assert.equal(here.session.shortId, SESSION.slice(0, 8))

    const there = await orca.handlers.get('mc.refresh')({ workspaceId: 'ws-b' }, panelContext)
    assert.equal(there.session, null, 'a session from ws-a cannot be shown as ws-b`s')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('the agent listing is refused when it belongs to other panes, and the event decides', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({
    settings: { dbPath },
    agents: [
      { terminalId: 't-other', agent: 'pi', state: 'working', stateStartedAt: 10, sessionId: 'theirs' }
    ]
  })
  try {
    await activate(orca)
    await orca.handlers.get('mc.snapshot')(undefined, panelContext)

    // The panel's own panes are `t1`; the host answered about another workspace's pane.
    const snapshot = await orca.handlers.get('mc.refresh')({ terminalIds: ['t1'] }, panelContext)
    // Another workspace's agent must not be borrowed: with nothing identified, there is no session.
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.notice.code, 'no-session-signal')
    // With no workspace named there is one question, so one answer — and it must say what it saw.
    assert.match(
      orca.logs.join('\n'),
      /term=1 => none orca=- from=none context=- focused=1\/1\/0/,
      'the log has to say the listing was there but belonged to other panes'
    )

    // Its own event then names the session exactly.
    const own = await orca.handlers.get('mc.refresh')(
      { terminalIds: ['t1'], sessionId: SESSION },
      panelContext
    )
    assert.equal(own.session.shortId, SESSION.slice(0, 8))

    // On a real machine the harness reports a transcript path, not the id this table keys on. The
    // worker has to resolve it, or the panel says "no row yet" about the session it is writing.
    const transcript = `C:\\Users\\shay\\.pi\\agent\\sessions\\--C--Users-shay--\\2026-12-12T13-00-32-205Z_${SESSION}.jsonl`
    const fromPath = await orca.handlers.get('mc.refresh')({ sessionId: transcript }, panelContext)
    assert.equal(fromPath.session?.shortId, SESSION.slice(0, 8))
    assert.equal(fromPath.notice, undefined, 'a resolved session has no empty-state notice')
    assert.match(orca.logs.join('\n'), /raw=…/, 'the log has to show the id as the host reported it')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a host method that keeps failing is logged once, and once more when it clears', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The observed case: a panel on a workspace this Orca cannot resolve answers `selector_not_found`
  // on every poll — twelve identical lines a minute, which buries everything else in the log.
  const failing = { methods: ['agents.list'], message: 'no workspace has this id', now: true }
  const orca = fakeOrca({
    settings: { dbPath },
    agents: [],
    failing,
    workspaceContext: { workspaceId: 'ws-1', branch: 'main', displayName: 'one', terminals: [] }
  })
  try {
    await activate(orca)
    // Two questions go out only once the panel knows its workspace, so the second one is asked here:
    // a host that refuses both is two facts, not one — each named so the pair is not read as a repeat.
    await orca.handlers.get('mc.refresh')({ workspaceId: 'ws-1' }, panelContext)
    const failedLines = () => orca.logs.filter((line) => line.includes('agents.list failed'))
    const scopes = () => failedLines().map((line) => line.match(/\((context|focused)\)$/)?.[1] ?? 'none')
    assert.deepEqual([...scopes()].sort(), ['context', 'focused'], 'each failing call gets its own line')

    for (let poll = 0; poll < 3; poll += 1) {
      t.mock.timers.tick(2000)
      await settle()
    }
    assert.equal(failedLines().length, 2, 'the same failure repeated is the same line')

    // A different failure is news again.
    failing.message = 'permission denied'
    t.mock.timers.tick(2000)
    await settle()
    assert.equal(failedLines().length, 4)
    assert.match(failedLines().at(-1), /permission denied/)

    // And recovering says so, once per call.
    const recoveredLines = () => orca.logs.filter((line) => line.includes('agents.list answers again'))
    failing.now = false
    t.mock.timers.tick(2000)
    await settle()
    assert.equal(recoveredLines().length, 2)
    assert.match(recoveredLines()[0], /\(context\)$/)
    t.mock.timers.tick(2000)
    await settle()
    assert.equal(recoveredLines().length, 2, 'recovery is not said again on every later poll')
  } finally {
    await deactivate()
    cleanup()
  }
})

const DAY = 86_400_000

/** A workspace whose directory is a plain folder, plus the project identity Magic Context uses for it. */
function workspaceProject(dir, name = 'workspace') {
  const path = join(dir, name)
  mkdirSync(path, { recursive: true })
  return {
    workspace: { id: `folder:${name}`, path, hostId: 'local', kind: 'folder', name, branch: null },
    project: directoryIdentity(path)
  }
}

/** A session row in Magic Context's database, optionally bound to a project, with a chosen age. */
function addSession(dbPath, { sessionId, project, harness = 'pi', at = Date.now(), subagent = 0, modelKey = null }) {
  const db = new DatabaseSync(dbPath)
  db.prepare('delete from session_meta where session_id = ?').run(sessionId)
  db.prepare(
    'insert into session_meta (session_id, harness, last_response_time, is_subagent, last_observed_model_key) values (?,?,?,?,?)'
  ).run(sessionId, harness, at, subagent, modelKey)
  if (project !== undefined) {
    db.prepare('delete from session_projects where session_id = ?').run(sessionId)
    db.prepare('insert into session_projects values (?,?,?,?)').run(sessionId, harness, project, at)
  }
  db.close()
}

test('the workspace`s project decides the session list, read from the database', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { workspace, project } = workspaceProject(dir, 'w1')
  const now = Date.now()
  addSession(dbPath, { sessionId: SESSION, project, harness: 'pi', at: now - 1000 })
  addSession(dbPath, { sessionId: 'recent-other', project, harness: 'opencode', at: now - 3600_000 })
  // Neither of these belongs in the list: one is a subagent's conversation, one aged out of the week.
  addSession(dbPath, { sessionId: 'subagent-session', project, at: now - 1000, subagent: 1 })
  addSession(dbPath, { sessionId: 'model-subagent-session', project, at: now - 500, modelKey: 'agentfacade/coder-subagent' })
  addSession(dbPath, { sessionId: 'review-subagent-session', project, at: now - 600, modelKey: 'AgentFacade/Reviewer-Subagent' })
  addSession(dbPath, { sessionId: 'stale-session', project, at: now - 8 * DAY })
  const agents = [
    { terminalId: 't1', title: 'pi', agent: 'pi', state: 'working', stateStartedAt: 10, sessionId: SESSION }
  ]
  const orca = fakeOrca({ settings: { dbPath }, agents, workspaces: [workspace] })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    assert.ok(
      orca.calls.some((call) => call.method === 'workspace.readContext'),
      'the worker watches the focused workspace even when the panel named its own'
    )
    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
    assert.equal(snapshot.sessions.project, project)
    assert.equal(snapshot.sessions.from, 'workspace')
    assert.equal(snapshot.sessions.windowDays, 7)
    assert.deepEqual(
      snapshot.sessions.rows.map((row) => [row.id, row.harness, row.current]),
      [
        [SESSION, 'pi', true],
        ['recent-other', 'opencode', false]
      ]
    )
    assert.equal(snapshot.sessions.more, 0)
    assert.match(orca.logs.join('\n'), /project=dir:\w+\(workspace\) sessions=2\/2/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('without a usable workspace directory the session`s own project binding supplies the list', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // The fixture's own session, made recent so the seven-day window includes it.
  addSession(dbPath, { sessionId: SESSION, project: PROJECT, at: Date.now() - 1000 })
  // No workspace row this Orca can name locally: `workspace.list` answers, without this workspace.
  const orca = fakeOrca({ settings: { dbPath }, agents: [defaultAgent], workspaces: [] })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:not-in-list', terminalIds: ['t1'] },
      panelContext
    )
    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
    assert.equal(snapshot.sessions.project, PROJECT)
    assert.equal(snapshot.sessions.from, 'session')
    assert.deepEqual(snapshot.sessions.rows.map((row) => [row.id, row.current]), [[SESSION, true]])
    assert.match(orca.logs.join('\n'), /project=\S+\(session\) sessions=1\/1/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a pick outranks events, is stored under the workspace id, and ends when its session leaves the list', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { workspace, project } = workspaceProject(dir, 'w1')
  const now = Date.now()
  addSession(dbPath, { sessionId: SESSION, project, harness: 'pi', at: now - 1000 })
  addSession(dbPath, { sessionId: 'other-session', project, harness: 'opencode', at: now - 3600_000 })
  // The other session's agent is working, so the automatic answer is that one.
  const agents = [
    { terminalId: 't1', title: 'pi pane', agent: 'pi', state: 'done', stateStartedAt: 5, sessionId: SESSION },
    {
      terminalId: 't2',
      title: 'opencode pane',
      agent: 'opencode',
      state: 'working',
      stateStartedAt: 9,
      sessionId: 'other-session'
    }
  ]
  const orca = fakeOrca({ settings: { dbPath }, agents, workspaces: [workspace] })
  try {
    await activate(orca)
    const first = await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1', 't2'] },
      panelContext
    )
    assert.deepEqual(
      first.sessions.rows.map((row) => [row.id, row.current]),
      [
        [SESSION, false],
        ['other-session', true]
      ]
    )
    assert.equal(first.session.shortId, 'other-se', 'the automatic answer picks the working agent')

    const picked = await orca.handlers.get('mc.select')(
      { workspaceId: workspace.id, sessionId: SESSION },
      panelContext
    )
    assert.equal(picked.session.shortId, SESSION.slice(0, 8))
    assert.equal(picked.sessionSource, 'picked')
    // Remembered by the id Orca lists the workspace by, not by the raw path-bearing one.
    assert.deepEqual(orca.store.get(`session-choice/${workspace.id}`), { sessionId: SESSION })
    assert.deepEqual(picked.sessions.rows.map((row) => row.current), [true, false])

    // An event naming the other session must not steal the panel back: a pick is not a hint.
    const afterEvent = await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1', 't2'], sessionId: 'other-session' },
      panelContext
    )
    assert.equal(afterEvent.session.shortId, SESSION.slice(0, 8))
    assert.equal(afterEvent.sessionSource, 'picked')

    // The picked session's last response ages past seven days: it leaves the list, and a pick with
    // nothing left to point at ends instead of showing a session the project no longer lists.
    addSession(dbPath, { sessionId: SESSION, project, harness: 'pi', at: now - 8 * DAY })
    const after = await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1', 't2'] },
      panelContext
    )
    assert.equal(after.session.shortId, 'other-se', 'back to the automatic answer')
    assert.equal(orca.store.get(`session-choice/${workspace.id}`), null)
    assert.deepEqual(after.sessions.rows.map((row) => [row.id, row.current]), [['other-session', true]])
    const cleared = orca.logs.filter((line) => line.includes('session choice cleared'))
    assert.equal(cleared.length, 1)
    assert.match(cleared[0], /no longer among this project`s sessions/)

    // A later poll has nothing to clear again.
    await orca.handlers.get('mc.refresh')({ workspaceId: workspace.id, terminalIds: ['t1', 't2'] }, panelContext)
    assert.equal(orca.logs.filter((line) => line.includes('session choice cleared')).length, 1)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a remembered choice is read back when the worker starts again', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { workspace, project } = workspaceProject(dir, 'w1')
  addSession(dbPath, { sessionId: SESSION, project, at: Date.now() - 1000 })
  const agents = [defaultAgent]
  const first = fakeOrca({ settings: { dbPath }, agents, workspaces: [workspace] })
  let carried = null
  try {
    await activate(first)
    await first.handlers.get('mc.select')({ workspaceId: workspace.id, sessionId: SESSION }, panelContext)
    carried = Object.fromEntries(first.store)
  } finally {
    await deactivate()
  }
  const second = fakeOrca({ settings: { dbPath }, agents, workspaces: [workspace], stored: carried })
  try {
    await activate(second)
    const snapshot = await second.handlers.get('mc.snapshot')(
      { workspaceId: workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    assert.equal(snapshot.sessionSource, 'picked')
    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
    assert.deepEqual(snapshot.sessions.rows.map((row) => [row.id, row.current]), [[SESSION, true]])
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a project read that fails keeps the pick, shows no list, and logs the failure once', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { workspace, project } = workspaceProject(dir, 'w1')
  addSession(dbPath, { sessionId: SESSION, project, at: Date.now() - 1000 })
  const orca = fakeOrca({ settings: { dbPath }, agents: [defaultAgent], workspaces: [workspace] })
  try {
    await activate(orca)
    const picked = await orca.handlers.get('mc.select')(
      { workspaceId: workspace.id, sessionId: SESSION },
      panelContext
    )
    assert.equal(picked.sessionSource, 'picked')

    // The project listing starts failing: it proves nothing about where the session went.
    const db = new DatabaseSync(dbPath)
    db.exec('drop table session_projects')
    db.close()
    const during = await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    assert.equal(during.session.shortId, SESSION.slice(0, 8))
    assert.equal(during.sessionSource, 'picked', 'a failed read must never end a pick')
    assert.equal(during.sessions, null, 'a failed read is no list, not an empty project')
    assert.ok(during.errors.some((error) => error.field === 'projectSessions'))
    assert.deepEqual(orca.store.get(`session-choice/${workspace.id}`), { sessionId: SESSION })

    await orca.handlers.get('mc.refresh')({ workspaceId: workspace.id, terminalIds: ['t1'] }, panelContext)
    assert.equal(orca.logs.filter((line) => line.includes('read failed — projectSessions')).length, 1)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a pick made without a workspace stays in memory and is not remembered', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  addSession(dbPath, { sessionId: SESSION, project: PROJECT, at: Date.now() - 1000 })
  const orca = fakeOrca({ settings: { dbPath }, agents: [defaultAgent] })
  try {
    await activate(orca)
    const picked = await orca.handlers.get('mc.select')({ sessionId: SESSION }, panelContext)
    assert.equal(picked.sessionSource, 'picked')
    assert.equal(picked.session.shortId, SESSION.slice(0, 8))
    assert.equal(picked.sessions.project, PROJECT)
    assert.equal(picked.sessions.from, 'session')
    assert.equal(orca.store.size, 0)
    assert.match(orca.logs.join('\n'), /not remembered/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a project with one session still lists it', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  addSession(dbPath, { sessionId: SESSION, project: PROJECT, at: Date.now() - 1000 })
  const orca = fakeOrca({ settings: { dbPath }, agents: [defaultAgent] })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
    assert.deepEqual(snapshot.sessions.rows.map((row) => [row.id, row.current]), [[SESSION, true]])
  } finally {
    await deactivate()
    cleanup()
  }
})

test('the list shows from the workspace`s project even when no session is identified', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { workspace, project } = workspaceProject(dir, 'w1')
  addSession(dbPath, { sessionId: 'other-session', project, harness: 'opencode', at: Date.now() - 1000 })
  const orca = fakeOrca({ settings: { dbPath }, agents: [], workspaces: [workspace] })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: [] },
      panelContext
    )
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.notice.code, 'no-session-signal')
    assert.equal(snapshot.sessionSource, null)
    assert.equal(snapshot.sessions.project, project)
    assert.equal(snapshot.sessions.from, 'workspace')
    assert.deepEqual(snapshot.sessions.rows.map((row) => [row.id, row.current]), [['other-session', false]])
    // With no session identified, project-wide Magic Context data is still answered for the panel.
    assert.equal(snapshot.project.projectPath, project)
    assert.ok(snapshot.project.rows.some((row) => row.label === 'Memories active'))
    assert.equal(snapshot.global.rows.find((row) => row.label === 'User Profile active').value, '2')
    assert.equal(snapshot.projectNotice, null)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('without a panel workspace the focused context resolves the project even with no session', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { workspace, project } = workspaceProject(dir, 'focused-w1')
  addSession(dbPath, { sessionId: 'focused-history', project, harness: 'opencode', at: Date.now() - 1000 })
  const orca = fakeOrca({
    settings: { dbPath },
    agents: [],
    workspaces: [workspace],
    workspaceContext: { workspaceId: workspace.id, branch: 'main', displayName: 'w1', terminals: [] }
  })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.deepEqual(
      orca.calls.filter((call) => call.method === 'workspace.readContext').map((call) => call.params),
      [{}],
      'the worker asks workspace.readContext because the panel sent no workspaceId'
    )
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.notice.code, 'no-session-signal')
    assert.equal(snapshot.sessions.project, project)
    assert.equal(snapshot.sessions.from, 'workspace')
    assert.deepEqual(snapshot.sessions.rows.map((row) => [row.id, row.current]), [['focused-history', false]])
    assert.equal(snapshot.project.projectPath, project)
    assert.equal(snapshot.projectNotice, null)
    assert.ok(snapshot.project.rows.some((row) => row.label === 'Memories active'))
    assert.equal(snapshot.global.rows.find((row) => row.label === 'User Profile active').value, '2')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a failed focused workspace lookup leaves the project unknown instead of borrowing another workspace', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { workspace: other, project: otherProject } = workspaceProject(dir, 'other-w1')
  addSession(dbPath, { sessionId: 'other-history', project: otherProject, at: Date.now() - 1000 })
  const orca = fakeOrca({
    settings: { dbPath },
    agents: [],
    workspaces: [other],
    workspaceContext: { workspaceId: 'folder:not-present', branch: 'main', displayName: 'gone', terminals: [] }
  })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.project, null)
    assert.equal(snapshot.sessions, null)
    assert.equal(snapshot.projectNotice.code, 'project-unknown')
    assert.equal(snapshot.global.rows.find((row) => row.label === 'User Profile active').value, '2')
    assert.ok(orca.calls.some((call) => call.method === 'workspace.readContext'))
    assert.ok(orca.calls.some((call) => call.method === 'workspace.list'), 'it looks up the id the host named')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('an unknown project says so and still answers global/user data', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath }, agents: [], workspaces: [] })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.sessions, null)
    assert.equal(snapshot.project, null)
    assert.equal(snapshot.projectNotice.code, 'project-unknown')
    assert.match(snapshot.projectNotice.message, /No local workspace directory or session binding/)
    assert.equal(snapshot.global.rows.find((row) => row.label === 'User Profile active').value, '2')
    assert.equal(snapshot.global.rows.find((row) => row.label === 'User Profile version').value, '19')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('picks belong to the workspace they were made in, not to the panel', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const one = workspaceProject(dir, 'w1')
  const two = workspaceProject(dir, 'w2')
  addSession(dbPath, { sessionId: SESSION, project: one.project, at: Date.now() - 1000 })
  addSession(dbPath, { sessionId: 'other-session', project: two.project, at: Date.now() - 1000 })
  const orca = fakeOrca({ settings: { dbPath }, agents: [], workspaces: [one.workspace, two.workspace] })
  try {
    await activate(orca)
    await orca.handlers.get('mc.select')(
      { workspaceId: one.workspace.id, sessionId: SESSION },
      panelContext
    )
    await orca.handlers.get('mc.select')(
      { workspaceId: two.workspace.id, sessionId: 'other-session' },
      panelContext
    )
    assert.deepEqual([...orca.store.entries()].sort(), [
      [`session-choice/${one.workspace.id}`, { sessionId: SESSION }],
      [`session-choice/${two.workspace.id}`, { sessionId: 'other-session' }]
    ])

    const back = await orca.handlers.get('mc.refresh')(
      { workspaceId: one.workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    assert.equal(back.sessionSource, 'picked')
    assert.equal(back.session.shortId, SESSION.slice(0, 8))
    assert.equal(back.sessions.project, one.project)
    assert.deepEqual(back.sessions.rows.map((row) => row.id), [SESSION])

    const other = await orca.handlers.get('mc.refresh')(
      { workspaceId: two.workspace.id, terminalIds: ['t2'] },
      panelContext
    )
    assert.equal(other.session.shortId, 'other-se')
    assert.equal(other.sessions.project, two.project)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a remote workspace panel never borrows the focused workspace active session', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  addSession(dbPath, { sessionId: SESSION, project: PROJECT, at: Date.now() - 1000 })
  // The reported case: MediaNexus on nas-1 is a workspace whose raw id Orca strips from frames, so
  // the panel reports `workspaceId: null` with no local terminals. Focus is on the local research
  // workspace, whose active session must never become this panel's session or project.
  let focusedContext = {
    workspaceId: 'folder:research',
    branch: 'main',
    displayName: 'research',
    terminals: [{ id: 't-research' }]
  }
  let focusedAgents = [
    {
      terminalId: 't-research',
      agent: 'pi',
      state: 'working',
      stateStartedAt: 9,
      sessionId: SESSION
    }
  ]
  const orca = fakeOrca({
    settings: { dbPath },
    workspaceContext: () => focusedContext,
    agents: (params) => (params.workspaceId === undefined ? focusedAgents : [])
  })
  try {
    await activate(orca)
    const focusedCallsBefore = orca.agentCalls.length
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: null, terminalIds: [], sessionId: SESSION },
      panelContext
    )
    assert.equal(snapshot.session, null, 'the active research session is not this panel')
    assert.equal(snapshot.sessionSource, null)
    assert.equal(snapshot.project, null)
    assert.equal(snapshot.sessions, null)
    assert.equal(snapshot.projectNotice.code, 'project-unknown')
    assert.equal(
      orca.agentCalls.length,
      focusedCallsBefore,
      'no agents.list question about the focused workspace after the panel reported its own'
    )
    assert.match(orca.logs.join('\n'), /term=0 => none/)

    // Later the local focus moves to yet another workspace. The panel is still the remote workspace:
    // a focus move must not adopt it either.
    focusedContext = {
      workspaceId: 'folder:other',
      branch: 'main',
      displayName: 'other',
      terminals: [{ id: 't-other' }]
    }
    focusedAgents = [
      {
        terminalId: 't-other',
        agent: 'pi',
        state: 'working',
        stateStartedAt: 11,
        sessionId: SESSION
      }
    ]
    const afterMove = await orca.handlers.get('mc.refresh')(
      { workspaceId: null, terminalIds: [], sessionId: null },
      panelContext
    )
    assert.equal(afterMove.session, null)
    assert.equal(afterMove.project, null)
    assert.equal(afterMove.workspaceReset, null, 'a focus move does not reset an unresolved workspace')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a remote workspace with its own panes stays unknown when focus is on another workspace', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  addSession(dbPath, { sessionId: SESSION, project: PROJECT, at: Date.now() - 1000 })
  const orca = fakeOrca({
    settings: { dbPath },
    workspaceContext: {
      workspaceId: 'folder:research',
      branch: 'main',
      displayName: 'research',
      terminals: [{ id: 't-research' }]
    },
    agents: (params) =>
      params.workspaceId === undefined
        ? [
            {
              terminalId: 't-research',
              agent: 'pi',
              state: 'working',
              stateStartedAt: 9,
              sessionId: SESSION
            }
          ]
        : []
  })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: null, terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    // The focused list was asked only because the panel has panes to filter by; its research agent
    // is on `t-research`, not `t-remote`, so it is refused.
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.sessionSource, null)
    assert.equal(snapshot.project, null)
    assert.equal(snapshot.sessions, null)
    assert.equal(snapshot.projectNotice.code, 'project-unknown')
    assert.match(orca.logs.join('\n'), /term=1 => none .* focused=1\/1\/0/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a remote worktree whose raw id Orca stripped is resolved by its reported branch and name', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    const RAW_ID = '4c301d2c-7d78-4676-9254-4b433a9a752a::/home/shay/projects/media-nexus'
    const calls = []
    const remote = {
      readRemote: async (options) => {
        calls.push(options)
        return remoteAnswer(remoteDb.dbPath, 'git:remote-project')
      },
      closeAll: async () => {}
    }
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath },
      workspaces: [
        {
          id: RAW_ID,
          path: '/home/shay/projects/media-nexus',
          hostId: 'runtime:nas-1',
          kind: 'worktree',
          name: 'MediaNexus',
          branch: 'feat/strm'
        }
      ],
      workspaceContext: {
        workspaceId: RAW_ID,
        branch: 'feat/strm',
        displayName: 'MediaNexus',
        terminals: []
      },
      agents: []
    })
    await activate(orca, { remote, remoteTitles: quietRemoteTitles })
    calls.length = 0
    const snapshot = await orca.handlers.get('mc.refresh')(
      {
        workspaceId: null,
        terminalIds: [],
        sessionId: null,
        branch: 'feat/strm',
        displayName: 'MediaNexus'
      },
      panelContext
    )
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.session, null, 'no agent signal names a remote session automatically')
    assert.deepEqual(
      snapshot.sessions.rows.map((row) => row.id),
      [SESSION]
    )
    assert.equal(
      snapshot.project.rows.find((row) => row.label === 'Project').value,
      'git:remote-project'
    )
    assert.equal(snapshot.projectNotice, null)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].hostId, 'runtime:nas-1')
    assert.equal(calls[0].workspaceId, RAW_ID)
    assert.equal(calls[0].workspacePath, '/home/shay/projects/media-nexus')

    const picked = await orca.handlers.get('mc.select')(
      { workspaceId: null, sessionId: SESSION },
      panelContext
    )
    assert.equal(picked.session.shortId, SESSION.slice(0, 8))
    assert.equal(calls.length, 2, 'the pick re-reads the same remote host')
  } finally {
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('a stripped remote workspace does not borrow a focused workspace with a different label', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  addSession(dbPath, { sessionId: SESSION, project: PROJECT, at: Date.now() - 1000 })
  let remoteCalls = 0
  const remote = {
    readRemote: async () => {
      remoteCalls += 1
      return { ok: false, error: 'must not be called' }
    },
    closeAll: async () => {}
  }
  const orca = fakeOrca({
    settings: { dbPath },
    workspaces: [
      {
        id: 'folder:research',
        path: '/home/shay/research',
        hostId: 'local',
        kind: 'folder',
        name: 'research',
        branch: 'main'
      }
    ],
    workspaceContext: {
      workspaceId: 'folder:research',
      branch: 'main',
      displayName: 'research',
      terminals: []
    },
    agents: []
  })
  try {
    await activate(orca, { remote, remoteTitles: quietRemoteTitles })
    const snapshot = await orca.handlers.get('mc.refresh')(
      {
        workspaceId: null,
        terminalIds: [],
        sessionId: null,
        branch: 'feat/strm',
        displayName: 'MediaNexus'
      },
      panelContext
    )
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.project, null)
    assert.equal(snapshot.sessions, null)
    assert.equal(snapshot.projectNotice.code, 'project-unknown')
    assert.equal(remoteCalls, 0, 'the local focused workspace must not be read as the remote one')
  } finally {
    await deactivate()
    cleanup()
  }
})

/** A remote helper's answer built from a real local fixture database, with remote file metadata. */
function remoteAnswer(dbPath, projectPath, { version = '0.50.1', sessionId = SESSION } = {}) {
  const panel = readPanelData(dbPath, { sessionId, projectPath, now: Date.now() })
  return {
    ok: true,
    dbPath: '/home/shay/.local/share/cortexkit/magic-context/context.db',
    queries: panel.queries,
    projectPath,
    projectFrom: 'workspace',
    files: {
      config: { exists: false, text: null, error: null },
      version: { exists: true, text: JSON.stringify({ version }), error: null },
      catalog: { exists: false, text: null, error: null }
    }
  }
}

test('a paired-environment workspace missing from workspace.list is resolved through the Orca CLI lookup', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    const RAW_ID = 'cb7d4d24-4189-43ee-bc81-6ddf346acfc7::/home/shay/projects/agentfacade'
    const ENV_ID = '94479a73-6977-481c-a841-2954f35e65d5'
    const lookupCalls = []
    const workspaceLookup = {
      find: async (query) => {
        lookupCalls.push(query)
        return {
          id: `identity:wt2:remote:${ENV_ID}`,
          rawId: RAW_ID,
          identityKey: `wt2:remote:${ENV_ID}`,
          kind: 'worktree',
          name: 'agentfacade: main',
          displayName: 'agentfacade: main',
          path: '/home/shay/projects/agentfacade',
          branch: 'main',
          hostId: `runtime:${ENV_ID}`,
          environmentId: ENV_ID
        }
      }
    }
    const calls = []
    const remote = {
      readRemote: async (options) => {
        calls.push(options)
        return remoteAnswer(remoteDb.dbPath, 'git:remote-project')
      },
      closeAll: async () => {}
    }
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath },
      workspaces: [
        {
          id: 'folder:local-research',
          path: '/home/shay/research',
          hostId: 'local',
          kind: 'folder',
          name: 'research',
          branch: 'main'
        }
      ],
      workspaceContext: {
        workspaceId: RAW_ID,
        branch: 'main',
        displayName: 'agentfacade',
        terminals: []
      },
      agents: []
    })
    await activate(orca, { remote, workspaceLookup, remoteTitles: quietRemoteTitles })
    calls.length = 0
    lookupCalls.length = 0
    const snapshot = await orca.handlers.get('mc.refresh')(
      {
        workspaceId: null,
        terminalIds: [],
        sessionId: null,
        branch: 'main',
        displayName: 'agentfacade'
      },
      panelContext
    )
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.session, null, 'no session is identified without an agent signal')
    assert.equal(snapshot.projectNotice, null)
    assert.equal(
      snapshot.project.rows.find((row) => row.label === 'Project').value,
      'git:remote-project'
    )
    assert.equal(snapshot.sessions.rows.length, 1)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].hostId, `runtime:${ENV_ID}`)
    assert.equal(calls[0].workspaceId, RAW_ID)
    assert.equal(calls[0].workspacePath, '/home/shay/projects/agentfacade')
    assert.equal(lookupCalls.length, 1)
    assert.equal(lookupCalls[0].workspaceId, RAW_ID)
    assert.equal(lookupCalls[0].branch, 'main')
    assert.equal(lookupCalls[0].displayName, 'agentfacade')
  } finally {
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('a workspace.list row wins, so the CLI lookup is not consulted for a known workspace', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    const lookupCalls = []
    const workspaceLookup = {
      find: async (query) => {
        lookupCalls.push(query)
        return null
      }
    }
    const calls = []
    const remote = {
      readRemote: async (options) => {
        calls.push(options)
        return remoteAnswer(remoteDb.dbPath, 'git:remote-project')
      },
      closeAll: async () => {}
    }
    const orca = remoteOrca({ dbPath: local.dbPath, remote })
    await activate(orca, { remote, workspaceLookup, remoteTitles: quietRemoteTitles })
    lookupCalls.length = 0
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.projectNotice, null)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].hostId, 'ssh:nas-1')
    assert.equal(lookupCalls.length, 0)
  } finally {
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('an unresolved remote workspace stays unknown when the CLI lookup finds no match', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  addSession(dbPath, { sessionId: SESSION, project: PROJECT, at: Date.now() - 1000 })
  const RAW_ID = 'cb7d4d24-4189-43ee-bc81-6ddf346acfc7::/home/shay/projects/agentfacade'
  const lookupCalls = []
  const workspaceLookup = {
    find: async (query) => {
      lookupCalls.push(query)
      return null
    }
  }
  let remoteCalls = 0
  const remote = {
    readRemote: async () => {
      remoteCalls += 1
      return { ok: false, error: 'must not be called' }
    },
    closeAll: async () => {}
  }
  const orca = fakeOrca({
    settings: { dbPath },
    workspaces: [
      {
        id: 'folder:local-research',
        path: '/home/shay/research',
        hostId: 'local',
        kind: 'folder',
        name: 'research',
        branch: 'main'
      }
    ],
    workspaceContext: {
      workspaceId: RAW_ID,
      branch: 'main',
      displayName: 'agentfacade',
      terminals: []
    },
    agents: []
  })
  try {
    await activate(orca, { remote, workspaceLookup, remoteTitles: quietRemoteTitles })
    lookupCalls.length = 0
    const snapshot = await orca.handlers.get('mc.refresh')(
      {
        workspaceId: null,
        terminalIds: [],
        sessionId: null,
        branch: 'main',
        displayName: 'agentfacade'
      },
      panelContext
    )
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.project, null)
    assert.equal(snapshot.sessions, null)
    assert.equal(snapshot.projectNotice.code, 'project-unknown')
    assert.equal(remoteCalls, 0)
    assert.equal(lookupCalls.length, 1)
    assert.equal(lookupCalls[0].workspaceId, RAW_ID)
  } finally {
    await deactivate()
    cleanup()
  }
})

const REMOTE_WORKSPACE = {
  id: 'folder:media',
  path: '/home/shay/projects/media-nexus',
  hostId: 'ssh:nas-1',
  kind: 'folder',
  name: 'MediaNexus',
  branch: 'feat/strm'
}

/** Remote title lookup stub for tests that are not about titles: no titles, no CLI calls. */
const quietRemoteTitles = { get: async () => ({ openAgents: [], historySessions: [] }) }

function remoteOrca({ dbPath, remote }) {
  return fakeOrca({
    settings: { dbPath },
    workspaces: [REMOTE_WORKSPACE],
    workspaceContext: {
      workspaceId: 'folder:research',
      branch: 'main',
      displayName: 'research',
      terminals: [{ id: 't-research' }]
    },
    agents: (params) =>
      params.workspaceId === 'folder:media'
        ? [
            {
              terminalId: 't-remote',
              title: 'MediaNexus',
              agent: 'pi',
              state: 'working',
              stateStartedAt: 9,
              sessionId: SESSION
            }
          ]
        : [
            {
              terminalId: 't-research',
              agent: 'pi',
              state: 'working',
              stateStartedAt: 9,
              sessionId: SESSION
            }
          ]
  })
}

test('a named workspace on another host is read from that host, never from the local database', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    addSession(remoteDb.dbPath, { sessionId: 'remote-model-subagent', project: 'git:remote-project', at: Date.now() - 500, modelKey: 'agentfacade/coder-subagent' })
    const calls = []
    const closed = []
    const remote = {
      readRemote: async (options) => {
        calls.push(options)
        return remoteAnswer(remoteDb.dbPath, 'git:remote-project')
      },
      closeAll: async () => {
        closed.push(true)
      }
    }
    const orca = remoteOrca({ dbPath: local.dbPath, remote })
    await activate(orca, { remote, remoteTitles: quietRemoteTitles })
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
    assert.equal(snapshot.view.version, 'v0.50.1')
    assert.equal(
      snapshot.project.rows.find((row) => row.label === 'Project').value,
      'git:remote-project'
    )
    assert.equal(snapshot.sessions.rows.length, 1)
    assert.equal(snapshot.projectNotice, null)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].hostId, 'ssh:nas-1')
    assert.equal(calls[0].workspaceId, 'folder:media')
    assert.equal(calls[0].workspacePath, '/home/shay/projects/media-nexus')
    assert.equal(calls[0].params.c0, SESSION)
    await deactivate()
    assert.equal(closed.length, 1)
  } finally {
    local.cleanup()
    remoteDb.cleanup()
  }
})


test('a remote session with huge cached fields still opens through mc.session', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    const db = new DatabaseSync(remoteDb.dbPath)
    db.prepare(
      'update session_meta set trailing_blank_decisions = ?, auto_search_hint_decisions = ?, deferred_execute_state = ?, memory_block_cache = ? where session_id = ?'
    ).run('x'.repeat(500_000), 'y'.repeat(8192), 'z'.repeat(128_000), 'w'.repeat(60_000), SESSION)
    db.close()
    const calls = []
    const remote = {
      readRemote: async (options) => {
        calls.push(options)
        return remoteAnswer(remoteDb.dbPath, 'git:remote-project', {
          sessionId: options.params?.c0 || SESSION
        })
      },
      closeAll: async () => {}
    }
    const orca = remoteOrca({ dbPath: local.dbPath, remote })
    await activate(orca, { remote, remoteTitles: quietRemoteTitles })
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: SESSION },
      panelContext
    )
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
    assert.deepEqual(snapshot.sessions.rows.map((row) => row.id), [SESSION])
    const detail = await orca.handlers.get('mc.session')({ sessionId: SESSION }, panelContext)
    assert.equal(detail.ok, true)
    assert.equal(detail.sessionId, SESSION)
    assert.equal(detail.view.title, '⚡ Magic Context Status')
    assert.equal(calls.length, 2)
    const answer = remoteAnswer(remoteDb.dbPath, 'git:remote-project')
    assert.ok(Buffer.byteLength(JSON.stringify(answer), 'utf8') < 48 * 1024)
    assert.equal(
      Object.prototype.hasOwnProperty.call(answer.queries.sessionRow.rows[0], 'trailing_blank_decisions'),
      false
    )
  } finally {
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('a remote workspace titles its sessions from the remote lookup, never from local Orca history', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    const remote = {
      readRemote: async () => remoteAnswer(remoteDb.dbPath, 'git:remote-project'),
      closeAll: async () => {}
    }
    const titleQueries = []
    const remoteTitles = {
      get: async (query) => {
        titleQueries.push(query)
        return {
          openAgents: [{ sessionId: SESSION, title: '远程标签' }],
          historySessions: []
        }
      }
    }
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath },
      workspaces: [REMOTE_WORKSPACE],
      workspaceContext: {
        workspaceId: 'folder:research',
        branch: 'main',
        displayName: 'research',
        terminals: [{ id: 't-research' }]
      },
      agents: (params) =>
        params.workspaceId === 'folder:media'
          ? [
              {
                terminalId: 't-remote',
                title: 'LOCAL OPEN TITLE',
                agent: 'pi',
                state: 'working',
                stateStartedAt: 9,
                sessionId: SESSION
              }
            ]
          : [],
      historySessions: [{ sessionId: SESSION, title: 'LOCAL HISTORY TITLE' }]
    })
    await activate(orca, { remote, remoteTitles })
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.sessions.rows[0].title, '远程标签')
    assert.equal(snapshot.sessions.rows[0].titleSource, 'open')
    assert.equal(
      orca.calls.filter((call) => call.method === 'agent.listSessions').length,
      0,
      'local session history must not be consulted for a remote workspace'
    )
    assert.equal(titleQueries.length, 1)
    assert.equal(titleQueries[0].hostId, 'ssh:nas-1')
    assert.equal(titleQueries[0].workspace.path, '/home/shay/projects/media-nexus')
    assert.equal(titleQueries[0].workspace.branch, 'feat/strm')
    assert.equal(titleQueries[0].workspace.displayName, 'MediaNexus')
    // The first remote lookup resolves the workspace's focused agent before selection; it already
    // carries this session's title, so no second lookup is needed for titles.
    assert.equal(titleQueries[0].currentSessionId, null)
    assert.equal(titleQueries[0].currentOrcaSessionId, null)
    assert.match(orca.logs.join('\n'), /mc: session titles open=1 history=0 missing=0/)
  } finally {
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('a remote workspace with no remote title stays Untitled instead of using a local title', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    const remote = {
      readRemote: async () => remoteAnswer(remoteDb.dbPath, 'git:remote-project'),
      closeAll: async () => {}
    }
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath },
      workspaces: [REMOTE_WORKSPACE],
      workspaceContext: {
        workspaceId: 'folder:research',
        branch: 'main',
        displayName: 'research',
        terminals: [{ id: 't-research' }]
      },
      agents: (params) =>
        params.workspaceId === 'folder:media'
          ? [
              {
                terminalId: 't-remote',
                title: 'LOCAL OPEN TITLE',
                agent: 'pi',
                state: 'working',
                stateStartedAt: 9,
                sessionId: SESSION
              }
            ]
          : [],
      historySessions: [{ sessionId: SESSION, title: 'LOCAL HISTORY TITLE' }]
    })
    await activate(orca, { remote, remoteTitles: quietRemoteTitles })
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.sessions.rows[0].title, null)
    assert.equal(snapshot.sessions.rows[0].titleSource, 'none')
    assert.equal(orca.calls.filter((call) => call.method === 'agent.listSessions').length, 0)
    assert.match(orca.logs.join('\n'), /mc: session titles open=0 history=0 missing=1/)
  } finally {
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('a remote title lookup failure is logged once and leaves the session rows readable', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    const remote = {
      readRemote: async () => remoteAnswer(remoteDb.dbPath, 'git:remote-project'),
      closeAll: async () => {}
    }
    const remoteTitles = {
      get: async () => {
        throw new Error('remote CLI vanished')
      }
    }
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath },
      workspaces: [REMOTE_WORKSPACE],
      workspaceContext: {
        workspaceId: 'folder:research',
        branch: 'main',
        displayName: 'research',
        terminals: [{ id: 't-research' }]
      },
      agents: []
    })
    await activate(orca, { remote, remoteTitles })
    const hint = { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null }
    const first = await orca.handlers.get('mc.refresh')(hint, panelContext)
    const second = await orca.handlers.get('mc.refresh')(hint, panelContext)
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.equal(first.sessions.rows.length, 1)
    assert.equal(first.sessions.rows[0].title, null)
    const failureLines = orca.logs.filter((line) =>
      line.includes('mc: remote session titles lookup failed')
    )
    assert.equal(failureLines.length, 1)
    assert.match(failureLines[0], /remote CLI vanished/)
  } finally {
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('the current Orca id reaches the remote title lookup only for an event session, not a picked one', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    const remote = {
      readRemote: async () => remoteAnswer(remoteDb.dbPath, 'git:remote-project'),
      closeAll: async () => {}
    }
    const queries = []
    const remoteTitles = {
      get: async (query) => {
        queries.push(query)
        return { openAgents: [], historySessions: [] }
      }
    }
    const ORCA_ID = '2d3f7393-0000-4000-8000-0000000000cc'
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath },
      workspaces: [REMOTE_WORKSPACE],
      workspaceContext: {
        workspaceId: 'folder:research',
        branch: 'main',
        displayName: 'research',
        terminals: [{ id: 't-research' }]
      },
      agents: []
    })
    await activate(orca, { remote, remoteTitles })
    const eventHint = {
      workspaceId: 'folder:media',
      terminalIds: ['t-remote'],
      sessionId: SESSION,
      orcaSessionId: ORCA_ID
    }
    const eventSnapshot = await orca.handlers.get('mc.refresh')(eventHint, panelContext)
    assert.equal(eventSnapshot.session.shortId, SESSION.slice(0, 8))
    assert.equal(queries.at(-1).currentOrcaSessionId, ORCA_ID)

    await orca.handlers.get('mc.select')({ workspaceId: 'folder:media', sessionId: SESSION }, panelContext)
    const pickedSnapshot = await orca.handlers.get('mc.refresh')(eventHint, panelContext)
    assert.equal(pickedSnapshot.sessionSource, 'picked')
    assert.equal(queries.at(-1).currentOrcaSessionId, null)
  } finally {
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('a failed remote read is reported on the panel and never falls back to the local project', async () => {
  const local = tempDir()
  try {
    fixtureDb(local.dbPath)
    const remote = {
      readRemote: async () => ({ ok: false, error: 'remote terminal is gone' }),
      closeAll: async () => {}
    }
    const orca = remoteOrca({ dbPath: local.dbPath, remote })
    await activate(orca, { remote, remoteTitles: quietRemoteTitles })
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    assert.equal(snapshot.ok, false)
    assert.match(snapshot.error, /remote terminal is gone/)
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.project, null)
    assert.equal(snapshot.sessions, null)
    assert.equal(snapshot.projectNotice.code, 'project-read-failed')
    assert.match(snapshot.projectNotice.message, /ssh:nas-1/)
    assert.match(snapshot.projectNotice.message, /remote terminal is gone/)
  } finally {
    await deactivate()
    local.cleanup()
  }
})

test('the panel`s own workspace outranks the focused one, so two open workspaces do not mix', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  // Two workspaces open side by side: the panel belongs to the one holding SESSION, while focus (and
  // therefore `agents.list()`) is on another workspace's agent. Mixing them would show one project's
  // numbers under the other project's panel, which is the bug this file exists to keep out.
  const orca = fakeOrca({
    settings: { dbPath },
    agents: (params) =>
      params.workspaceId === 'ws-mine'
        ? [{ terminalId: 't1', agent: 'pi', state: 'done', stateStartedAt: 5, sessionId: SESSION }]
        : [{ terminalId: 't9', agent: 'pi', state: 'working', stateStartedAt: 99, sessionId: 'other-workspace-session' }]
  })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'ws-mine', terminalIds: ['t1'] },
      panelContext
    )
    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
    assert.equal(snapshot.sessionSource, 'context')
  } finally {
    await deactivate()
    cleanup()
  }
})

const ORCA_SESSION = '2d3f7393-7385-4ed8-978d-493e18681605'

test('Orca`s own session id is reported for the session an event named, and only then', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  // The fixture's own session, recent enough for the seven-day project list so a pick of it stands.
  addSession(dbPath, { sessionId: SESSION, project: PROJECT, at: Date.now() - 1000 })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath }, agents: [defaultAgent] })
  try {
    await activate(orca)
    // An agent event names both ids: its own session and Orca's conversation (`paneKey`, parsed by
    // the panel). Both reach the snapshot, because a person reading one of them needs to know which.
    const named = await orca.handlers.get('mc.refresh')(
      { sessionId: SESSION, terminalIds: ['t1'], orcaSessionId: ORCA_SESSION },
      panelContext
    )
    assert.equal(named.sessionSource, 'event')
    assert.equal(named.orcaSessionId, ORCA_SESSION)
    assert.match(orca.logs.join('\n'), /orca=2d3f7393 from=event/)
    assert.equal(named.sessions.project, PROJECT, 'the event-named session still gives the project')
    assert.equal(named.sessions.from, 'session')

    // The same session without an Orca id must not keep the old one on screen: the id is about the
    // event that carried it, and an id describing a conversation nobody is looking at is a lie.
    const sameSession = await orca.handlers.get('mc.refresh')(
      { sessionId: SESSION, terminalIds: ['t1'] },
      panelContext
    )
    assert.equal(sameSession.session.shortId, SESSION.slice(0, 8))
    assert.equal(sameSession.orcaSessionId, null)
    assert.match(orca.logs.join('\n'), /orca=- from=event/)

    // Choosing a session drops it as well: the id belonged to the event, not to the choice, and
    // `agents.list` rows (what a choice is made from) carry no `paneKey` at all.
    await orca.handlers.get('mc.select')({ workspaceId: 'folder:w1', sessionId: SESSION }, panelContext)
    const picked = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(picked.sessionSource, 'picked')
    assert.equal(picked.orcaSessionId, null)

    // A live agent event keeps arriving while the pick is on screen. It names its own session and
    // Orca conversation, but a pick outranks events: the panel still shows the picked session, and
    // that event's Orca id describes a different conversation, so it must not appear beside it.
    const duringPick = await orca.handlers.get('mc.refresh')(
      {
        workspaceId: 'folder:w1',
        terminalIds: ['t1'],
        sessionId: 'other-live-session',
        orcaSessionId: ORCA_SESSION
      },
      panelContext
    )
    assert.equal(duringPick.sessionSource, 'picked')
    assert.equal(duringPick.session.shortId, SESSION.slice(0, 8))
    assert.equal(duringPick.orcaSessionId, null, 'a live event cannot lend its Orca id to a picked session')
    assert.match(orca.logs.join('\n'), /orca=- from=picked/)
  } finally {
    await deactivate()
    cleanup()
  }
})


test('session rows are named by Orca tabs or history, and mc.session reads one without switching', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const { workspace, project } = workspaceProject(dir, 'w1')
  addSession(dbPath, { sessionId: SESSION, project, harness: 'pi', at: Date.now() - 1000 })
  addSession(dbPath, { sessionId: 'old-session', project, harness: 'opencode', at: Date.now() - 2 * 3600_000 })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({
    settings: { dbPath },
    workspaces: [workspace],
    agents: [{ ...defaultAgent, title: 'Fix login bug' }],
    historySessions: [{ sessionId: 'old-session', title: 'Old investigation' }]
  })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    assert.deepEqual(
      snapshot.sessions.rows.map((row) => [row.id, row.title, row.titleSource, row.current]),
      [
        [SESSION, 'Fix login bug', 'open', true],
        ['old-session', 'Old investigation', 'history', false]
      ]
    )
    assert.ok(
      orca.calls.some(
        (call) => call.method === 'agent.listSessions' && call.params?.limit === 200
      ),
      'history supplies names for sessions with no open tab'
    )
    assert.match(orca.logs.join('\n'), /session titles open=1 history=1 missing=0/)

    const pushedBefore = orca.pushed.length
    const detail = await orca.handlers.get('mc.session')({ sessionId: 'old-session' }, panelContext)
    assert.equal(detail.ok, true)
    assert.equal(detail.sessionId, 'old-session')
    assert.equal(detail.view.title, '⚡ Magic Context Status')
    assert.equal(
      detail.view.sections.some((section) => section.title === 'Project shared'),
      false
    )
    assert.equal(orca.pushed.length, pushedBefore, 'a detail read does not replace the panel snapshot')
    const stillCurrent = await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    assert.equal(stillCurrent.session.shortId, SESSION.slice(0, 8))
    assert.equal(stillCurrent.sessionSource, 'context')
  } finally {
    await deactivate()
    cleanup()
  }
})


test('when agent.listSessions is refused, open tab titles stay and unknown rows are Untitled', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const { workspace, project } = workspaceProject(dir, 'w1')
  addSession(dbPath, { sessionId: SESSION, project, harness: 'pi', at: Date.now() - 1000 })
  addSession(dbPath, { sessionId: 'old-session', project, harness: 'opencode', at: Date.now() - 2 * 3600_000 })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const failing = {
    methods: ['agent.listSessions'],
    message: 'history:read was not granted',
    now: true
  }
  const orca = fakeOrca({
    settings: { dbPath },
    workspaces: [workspace],
    agents: [{ ...defaultAgent, title: 'Fix login bug' }],
    historySessions: [{ sessionId: 'old-session', title: 'Old investigation' }],
    failing
  })
  try {
    await activate(orca)
    const failedLines = () =>
      orca.logs.filter((line) => line.includes('agent.listSessions failed'))
    const first = await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    assert.deepEqual(
      first.sessions.rows.map((row) => [row.id, row.title, row.titleSource]),
      [
        [SESSION, 'Fix login bug', 'open'],
        ['old-session', null, 'none']
      ]
    )
    assert.equal(failedLines().length, 1)
    await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    assert.equal(failedLines().length, 1, 'the same refusal is one log line, not one per read')

    // The grant is approved later: the list fills in without a reload.
    failing.now = false
    const recovered = await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    assert.deepEqual(
      recovered.sessions.rows.map((row) => [row.id, row.title, row.titleSource]),
      [
        [SESSION, 'Fix login bug', 'open'],
        ['old-session', 'Old investigation', 'history']
      ]
    )
    assert.match(orca.logs.join('\n'), /agent\.listSessions answers again/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a project switch whose raw workspace id Orca stripped replaces project, list and picked session', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = workspaceProject(dir, 'old-project')
  const next = workspaceProject(dir, 'new-project')
  const NEXT_SESSION = '01b11111-2222-3333-4444-555555555555'
  const now = Date.now()
  addSession(dbPath, { sessionId: SESSION, project: old.project, harness: 'pi', at: now - 1000 })
  addSession(dbPath, { sessionId: NEXT_SESSION, project: next.project, harness: 'pi', at: now - 1000 })
  const oldAgent = {
    terminalId: 't-old',
    title: 'old tab',
    agent: 'pi',
    state: 'done',
    stateStartedAt: 5,
    sessionId: SESSION
  }
  const newAgent = {
    terminalId: 't-new',
    title: 'new tab',
    agent: 'pi',
    state: 'working',
    stateStartedAt: 9,
    sessionId: NEXT_SESSION
  }
  let focus = { workspaceId: old.workspace.id, terminalId: oldAgent.terminalId, agent: oldAgent }
  const orca = fakeOrca({
    settings: { dbPath },
    workspaces: [old.workspace, next.workspace],
    workspaceContext: () => ({
      workspaceId: focus.workspaceId,
      branch: 'main',
      displayName: focus.workspaceId,
      terminals: [{ id: focus.terminalId }]
    }),
    agents: (params) =>
      params.workspaceId === old.workspace.id
        ? [oldAgent]
        : params.workspaceId === next.workspace.id
          ? [newAgent]
          : [focus.agent]
  })
  try {
    await activate(orca)
    await orca.handlers.get('mc.refresh')(
      { workspaceId: old.workspace.id, terminalIds: ['t-old'] },
      panelContext
    )
    const picked = await orca.handlers.get('mc.select')(
      { workspaceId: old.workspace.id, sessionId: SESSION },
      panelContext
    )
    assert.equal(picked.sessionSource, 'picked')
    assert.equal(picked.sessions.project, old.project)

    focus = { workspaceId: next.workspace.id, terminalId: newAgent.terminalId, agent: newAgent }
    // What the panel sends for a `workspace.changed` to a path-bearing workspace: Orca strips the raw
    // workspace id from the frame, and the panel explicitly clears the old session with nulls.
    const after = await orca.handlers.get('mc.refresh')(
      { workspaceId: null, terminalIds: ['t-new'], sessionId: null },
      panelContext
    )
    assert.equal(after.project.projectPath, next.project)
    assert.equal(after.sessions.project, next.project)
    assert.deepEqual(
      after.sessions.rows.map((row) => [row.id, row.current]),
      [[NEXT_SESSION, true]]
    )
    assert.equal(after.session.shortId, NEXT_SESSION.slice(0, 8))
    assert.equal(after.sessionSource, 'focused')
    assert.equal(after.orcaSessionId, null)
    const lastWorkspaceLine = orca.logs.filter((line) => line.includes('mc: workspace ')).at(-1)
    assert.match(lastWorkspaceLine, /from=focused/)
    assert.doesNotMatch(lastWorkspaceLine, /picked=/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a focus move noticed on the poll replaces the old project even when no workspace event arrived', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const old = workspaceProject(dir, 'old-project')
  const next = workspaceProject(dir, 'new-project')
  const NEXT_SESSION = '01b11111-2222-3333-4444-555555555555'
  const now = Date.now()
  addSession(dbPath, { sessionId: SESSION, project: old.project, harness: 'pi', at: now - 1000 })
  addSession(dbPath, { sessionId: NEXT_SESSION, project: next.project, harness: 'pi', at: now - 1000 })
  const oldAgent = {
    terminalId: 't-old',
    title: 'old tab',
    agent: 'pi',
    state: 'done',
    stateStartedAt: 5,
    sessionId: SESSION
  }
  const newAgent = {
    terminalId: 't-new',
    title: 'new tab',
    agent: 'pi',
    state: 'working',
    stateStartedAt: 9,
    sessionId: NEXT_SESSION
  }
  let focus = { workspaceId: old.workspace.id, terminalId: oldAgent.terminalId, agent: oldAgent }
  const orca = fakeOrca({
    settings: { dbPath },
    workspaces: [old.workspace, next.workspace],
    workspaceContext: () => ({
      workspaceId: focus.workspaceId,
      branch: 'main',
      displayName: focus.workspaceId,
      terminals: [{ id: focus.terminalId }]
    }),
    agents: (params) =>
      params.workspaceId === old.workspace.id
        ? [oldAgent]
        : params.workspaceId === next.workspace.id
          ? [newAgent]
          : [focus.agent]
  })
  try {
    await activate(orca)
    await orca.handlers.get('mc.refresh')(
      { workspaceId: old.workspace.id, terminalIds: ['t-old'] },
      panelContext
    )
    const picked = await orca.handlers.get('mc.select')(
      { workspaceId: old.workspace.id, sessionId: SESSION },
      panelContext
    )
    assert.equal(picked.sessionSource, 'picked')

    // The person switches project, but the panel hears no `workspace.changed`: only the host's
    // focused workspace moved. The poll's `workspace.readContext` notices and drops the old project.
    focus = { workspaceId: next.workspace.id, terminalId: newAgent.terminalId, agent: newAgent }
    t.mock.timers.tick(2000)
    await settle()
    const after = orca.pushed.at(-1).snapshot
    assert.equal(after.project.projectPath, next.project)
    assert.equal(after.sessions.project, next.project)
    assert.deepEqual(after.sessions.rows.map((row) => row.id), [NEXT_SESSION])
    assert.equal(after.session.shortId, NEXT_SESSION.slice(0, 8))
    assert.equal(after.sessionSource, 'focused')
    assert.deepEqual(after.workspaceReset, {
      terminalIds: ['t-new'],
      fromWorkspaceId: old.workspace.id
    })
    const lastWorkspaceLine = orca.logs.filter((line) => line.includes('mc: workspace ')).at(-1)
    assert.match(lastWorkspaceLine, /workspace -( term=1)? .*from=focused/)
    assert.doesNotMatch(lastWorkspaceLine, /picked=/)
  } finally {
    await deactivate()
    cleanup()
  }
})


test('a slow remote startup read does not block worker ready, then updates status bar and snapshot', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  let guardTimer = null
  let resolveFirst = null
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    let reads = 0
    const remote = {
      readRemote: async () => {
        reads += 1
        if (reads === 1) {
          return await new Promise((resolve) => {
            resolveFirst = resolve
          })
        }
        return remoteAnswer(remoteDb.dbPath, 'git:remote-project')
      },
      closeAll: async () => {}
    }
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath, pollSeconds: 2 },
      workspaces: [REMOTE_WORKSPACE],
      workspaceContext: {
        workspaceId: 'folder:media',
        branch: 'feat/strm',
        displayName: 'MediaNexus',
        terminals: [{ id: 't-remote' }]
      },
      agents: [
        {
          terminalId: 't-remote',
          title: 'MediaNexus',
          agent: 'pi',
          state: 'working',
          stateStartedAt: 9,
          sessionId: SESSION
        }
      ]
    })
    const guard = new Promise((resolve) => {
      guardTimer = setTimeout(() => resolve('timeout'), 1000)
      guardTimer.unref?.()
    })
    const outcome = await Promise.race([
      activateWorker(orca, { remote, remoteTitles: quietRemoteTitles }).then(() => 'ready'),
      guard
    ])
    assert.equal(outcome, 'ready', 'activate resolves while the remote first read is still pending')
    for (let i = 0; i < 500 && reads === 0; i += 1) await settle()
    assert.equal(reads, 1, 'the background startup read has started the slow remote call')
    assert.equal(orca.statusBarCalls.length, 0, 'the status bar waits for the first read')

    const pendingSnapshot = orca.handlers.get('mc.snapshot')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    await settle()
    assert.equal(reads, 1, 'a panel read waits behind the in-flight startup read')

    resolveFirst(remoteAnswer(remoteDb.dbPath, 'git:remote-project'))
    await waitForStartup(orca)
    assert.ok(orca.statusBarCalls.length >= 1, 'the status bar is published once the read finishes')
    assert.match(orca.statusBarCalls[0].text, /^mc: /)

    const snapshot = await pendingSnapshot
    assert.equal(snapshot.ok, true)
    assert.equal(
      snapshot.project.rows.find((row) => row.label === 'Project').value,
      'git:remote-project'
    )
    assert.deepEqual(snapshot.sessions.rows.map((row) => row.id), [SESSION])
    assert.ok(orca.statusBarCalls.length >= 2, 'the queued panel read updates the status bar again')
    const refreshed = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    assert.equal(refreshed.ok, true)
    assert.equal(orca.pushed.at(-1)?.name, 'mc.snapshot')
  } finally {
    clearTimeout(guardTimer)
    if (resolveFirst) resolveFirst(remoteAnswer(remoteDb.dbPath, 'git:remote-project'))
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('deactivate during a slow startup read closes the remote reader and publishes nothing afterwards', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  let resolveFirst = null
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    let reads = 0
    let closed = 0
    const remote = {
      readRemote: async () => {
        reads += 1
        return await new Promise((resolve) => {
          resolveFirst = resolve
        })
      },
      closeAll: async () => {
        closed += 1
      }
    }
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath },
      workspaces: [REMOTE_WORKSPACE],
      workspaceContext: {
        workspaceId: 'folder:media',
        branch: 'feat/strm',
        displayName: 'MediaNexus',
        terminals: [{ id: 't-remote' }]
      },
      agents: []
    })
    await activateWorker(orca, { remote, remoteTitles: quietRemoteTitles })
    for (let i = 0; i < 500 && reads === 0; i += 1) await settle()
    assert.equal(reads, 1)
    await deactivate()
    assert.equal(closed, 1)
    resolveFirst(remoteAnswer(remoteDb.dbPath, 'git:remote-project'))
    for (let i = 0; i < 20; i += 1) await settle()
    assert.equal(orca.statusBarCalls.length, 0, 'a deactivated worker never publishes the status bar')
    assert.equal(orca.pushed.length, 0)
    assert.equal(orca.logs.some((line) => line.includes('startup read complete')), false)
  } finally {
    if (resolveFirst) resolveFirst(remoteAnswer(remoteDb.dbPath, 'git:remote-project'))
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('a remote workspace follows its live remote agent and reports remote provenance', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    const now = Date.now()
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: now - 1000 })
    addSession(remoteDb.dbPath, { sessionId: OTHER_REMOTE, project: 'git:remote-project', at: now - 2000 })
    const REMOTE_ORCA = '15629e59-0000-4000-8000-000000000001'
    const remote = {
      readRemote: async (options) =>
        remoteAnswer(remoteDb.dbPath, 'git:remote-project', {
          sessionId: options.params?.c0 || SESSION
        }),
      closeAll: async () => {}
    }
    const remoteTitles = {
      get: async () => ({
        openAgents: [
          { sessionId: SESSION, title: 'MN 管理者' },
          { sessionId: OTHER_REMOTE, title: '跑通 media-nexus' }
        ],
        historySessions: [],
        focused: {
          sessionId: SESSION,
          agent: 'pi',
          state: 'working',
          title: 'MN 管理者',
          orcaSessionId: REMOTE_ORCA,
          stateStartedAt: 10
        }
      })
    }
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath },
      workspaces: [
        {
          ...REMOTE_WORKSPACE,
          hostId: 'runtime:94479a73-aaaa-bbbb-cccc-000000000001',
          environmentName: 'nas-1'
        }
      ],
      workspaceContext: {
        workspaceId: 'folder:research',
        branch: 'main',
        displayName: 'research',
        terminals: [{ id: 't-research' }]
      },
      agents: (params) =>
        params.workspaceId === 'folder:media'
          ? []
          : [
              {
                terminalId: 't-research',
                agent: 'pi',
                state: 'working',
                stateStartedAt: 99,
                sessionId: OTHER_REMOTE
              }
            ]
    })
    await activate(orca, { remote, remoteTitles })
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
    assert.equal(snapshot.sessionSource, 'remote')
    assert.equal(snapshot.orcaSessionId, REMOTE_ORCA)
    assert.equal(snapshot.sessions.rows.find((row) => row.id === SESSION)?.title, 'MN 管理者')
    assert.equal(snapshot.projectNotice, null)
    assert.equal(snapshot.project.rows.find((row) => row.label === 'Memories active').value, '2')
    assert.deepEqual(snapshot.provenance, {
      host: 'runtime:94479a73-aaaa-bbbb-cccc-000000000001',
      label: 'Remote host nas-1',
      hostShort: 'nas-1',
      workspaceName: 'MediaNexus',
      branch: 'feat/strm',
      path: '/home/shay/projects/media-nexus',
      project: 'git:remote-project'
    })
    assert.match(orca.logs.join('\n'), /from=remote/)

    const byEvent = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: OTHER_REMOTE, orcaSessionId: '2d3f7393-7385-4ed8-978d-493e18681605' },
      panelContext
    )
    assert.equal(byEvent.session.shortId, OTHER_REMOTE.slice(0, 8))
    assert.equal(byEvent.sessionSource, 'event')

    const picked = await orca.handlers.get('mc.select')(
      { workspaceId: 'folder:media', sessionId: OTHER_REMOTE },
      panelContext
    )
    assert.equal(picked.session.shortId, OTHER_REMOTE.slice(0, 8))
    assert.equal(picked.sessionSource, 'picked')
    assert.equal(picked.orcaSessionId, null)
  } finally {
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('a done remote chat maps by updatedAt to its provider session instead of saying no session identified', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    const updatedMs = Date.now() - 1000
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: updatedMs })
    const ORCA_SESSION = '15629e59-0000-4000-8000-000000000009'
    const remote = {
      readRemote: async () =>
        remoteAnswer(remoteDb.dbPath, 'git:remote-project', { sessionId: SESSION }),
      closeAll: async () => {}
    }
    const remoteTitles = createRemoteSessionTitleLookup({
      runCli: async (args) => {
        if (args[0] === 'agent') {
          return {
            ok: true,
            result: {
              agents: [
                {
                  worktreeId: 'folder:media',
                  orcaSessionId: ORCA_SESSION,
                  kind: 'chat',
                  agent: 'pi',
                  state: 'done',
                  title: 'MN 管理者',
                  updatedAt: updatedMs
                }
              ]
            }
          }
        }
        if (args[0] === 'search') {
          return {
            ok: true,
            result: {
              kind: 'results',
              hits: [
                {
                  agent: 'pi',
                  sessionId: SESSION,
                  title: 'MN 管理者',
                  cwd: '/home/shay/projects/media-nexus',
                  updatedAt: new Date(updatedMs).toISOString()
                }
              ]
            }
          }
        }
        return { ok: false, error: `unexpected ${args[0]}` }
      }
    })
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath },
      workspaces: [REMOTE_WORKSPACE],
      workspaceContext: {
        workspaceId: 'folder:research',
        branch: 'main',
        displayName: 'research',
        terminals: [{ id: 't-research' }]
      },
      agents: []
    })
    await activate(orca, { remote, remoteTitles })
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
    assert.equal(snapshot.sessionSource, 'remote')
    assert.equal(snapshot.orcaSessionId, ORCA_SESSION)
    assert.equal(snapshot.notice, undefined)
    assert.equal(snapshot.sessions.rows.find((row) => row.id === SESSION)?.title, 'MN 管理者')
  } finally {
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('a remote workspace with no live remote agent says no session identified and still reads project data', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    const remote = {
      readRemote: async () => remoteAnswer(remoteDb.dbPath, 'git:remote-project'),
      closeAll: async () => {}
    }
    const orca = fakeOrca({
      settings: { dbPath: local.dbPath },
      workspaces: [REMOTE_WORKSPACE],
      workspaceContext: {
        workspaceId: 'folder:research',
        branch: 'main',
        displayName: 'research',
        terminals: [{ id: 't-research' }]
      },
      agents: []
    })
    await activate(orca, { remote, remoteTitles: quietRemoteTitles })
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.sessionSource, null)
    assert.equal(snapshot.notice.code, 'no-session-signal')
    assert.equal(snapshot.projectNotice, null)
    assert.equal(snapshot.project.rows.find((row) => row.label === 'Memories active').value, '2')
    assert.equal(snapshot.sessions.rows.length, 1)
    assert.equal(snapshot.provenance.label, 'Remote host nas-1 (SSH)')
    assert.equal(snapshot.provenance.workspaceName, 'MediaNexus')
  } finally {
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('mc.openLog opens a background terminal in the workspace on screen', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  t.after(cleanup)
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { workspace, project } = workspaceProject(dir, 'w1')
  addSession(dbPath, { sessionId: SESSION, project, at: Date.now() - 1000 })
  const orca = fakeOrca({ settings: { dbPath }, workspaces: [workspace], agents: [defaultAgent] })
  try {
    await activate(orca)
    await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    const answer = await orca.handlers.get('mc.openLog')({}, panelContext)
    assert.equal(answer.ok, true)
    assert.equal(answer.terminalId, 't-log')
    assert.match(answer.path, /magic-context\.log$/)
    assert.match(answer.command, /tail -n 200 -f/)
    const call = orca.calls.find((entry) => entry.method === 'terminal.create')
    assert.deepEqual(call.params, {
      workspaceId: workspace.id,
      title: 'Magic Context log',
      command: answer.command
    })
    assert.match(orca.logs.join('\n'), /mc: opened the Magic Context log in terminal t-log/)
  } finally {
    await deactivate()
  }
})

test('mc.openLog opens the log terminal on the remote workspace it is showing', async () => {
  const local = tempDir()
  const remoteDb = tempDir()
  try {
    fixtureDb(local.dbPath)
    fixtureDb(remoteDb.dbPath, { project: 'git:remote-project' })
    addSession(remoteDb.dbPath, { sessionId: SESSION, project: 'git:remote-project', at: Date.now() - 1000 })
    const remote = {
      readRemote: async () => remoteAnswer(remoteDb.dbPath, 'git:remote-project'),
      closeAll: async () => {}
    }
    const orca = remoteOrca({ dbPath: local.dbPath, remote })
    await activate(orca, { remote, remoteTitles: quietRemoteTitles })
    await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:media', terminalIds: ['t-remote'], sessionId: null },
      panelContext
    )
    const answer = await orca.handlers.get('mc.openLog')({}, panelContext)
    assert.equal(answer.ok, true)
    assert.equal(answer.terminalId, 't-log')
    assert.match(answer.command, /magic-context\.log/)
    const call = orca.calls.find((entry) => entry.method === 'terminal.create')
    assert.equal(call.params.workspaceId, 'folder:media')
    assert.equal(call.params.title, 'Magic Context log')
    assert.equal(call.params.command, answer.command)
  } finally {
    await deactivate()
    local.cleanup()
    remoteDb.cleanup()
  }
})

test('mc.openLog reports the command when Orca cannot open a terminal', async (t) => {
  const { dir, dbPath, cleanup } = tempDir()
  t.after(cleanup)
  fixtureDb(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { workspace, project } = workspaceProject(dir, 'w1')
  addSession(dbPath, { sessionId: SESSION, project, at: Date.now() - 1000 })
  const orca = fakeOrca({
    settings: { dbPath },
    workspaces: [workspace],
    agents: [defaultAgent],
    terminalCreate: null
  })
  try {
    await activate(orca)
    await orca.handlers.get('mc.refresh')(
      { workspaceId: workspace.id, terminalIds: ['t1'] },
      panelContext
    )
    const answer = await orca.handlers.get('mc.openLog')({}, panelContext)
    assert.equal(answer.ok, false)
    assert.equal(answer.terminalId, null)
    assert.match(answer.error, /Could not open a terminal; run this command: tail -n 200 -f/)
    assert.match(answer.command, /tail -n 200 -f/)
  } finally {
    await deactivate()
  }
})

test('mc.openLog returns the command when the workspace has no id to open a terminal in', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const orca = fakeOrca({ settings: { dbPath }, workspaces: [], agents: [] })
  try {
    await activate(orca)
    const answer = await orca.handlers.get('mc.openLog')({}, panelContext)
    assert.equal(answer.ok, false)
    assert.equal(answer.terminalId, null)
    assert.match(answer.error, /Run this command to read the log: tail -n 200 -f/)
    assert.equal(orca.calls.filter((entry) => entry.method === 'terminal.create').length, 0)
  } finally {
    await deactivate()
    cleanup()
  }
})
