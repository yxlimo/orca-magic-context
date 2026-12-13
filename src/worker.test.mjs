// The worker end to end: it reads the database, keeps the status bar item current, pushes to open
// panels, stops polling when nothing is watching, and follows the database being renamed away and
// put back. Node's mock timers stand in for the clock, so no test waits.
import assert from 'node:assert/strict'
import { renameSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import activate, { deactivate } from '../worker/main.mjs'
import { fixtureDb, SESSION, tempDir } from './mc/test-fixture.mjs'

/** The agent the fixture's session belongs to, as `agents.list` reports it. */
const defaultAgent = {
  terminalId: 't1',
  title: 'pi',
  agent: 'pi',
  state: 'working',
  stateStartedAt: 10,
  sessionId: SESSION
}

/**
 * The host, with the fixture's own session named as the agent running in it — the state the plugin
 * needs to show anything at all now that it only reports the session a host identifies.
 */
function fakeOrca({
  settings = {},
  statusBarMethod = true,
  agents = [defaultAgent],
  failing = null,
  stored = null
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
      ? ['agents.list', 'storage.get', 'storage.set']
      : ['statusBar.update', 'agents.list', 'storage.get', 'storage.set']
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
    grantedCapabilities: ['settings:own', 'agent:read', 'storage:own'],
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
    assert.match(logs, /capabilities=\["settings:own","agent:read","storage:own"\]/)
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
    // The panel's own workspace is asked about, and the focused one as the answer that survives a
    // workspace this Orca does not know. Same pair on every read.
    assert.deepEqual(orca.agentCalls.slice(-2), [{ workspaceId: 'ws-project-b' }, {}])
    assert.equal(snapshot.session.shortId, '01a25f8c')
    // The hint is remembered, so the poll keeps following the same project.
    t.mock.timers.tick(2000)
    await settle()
    assert.deepEqual(orca.agentCalls.slice(-2), [{ workspaceId: 'ws-project-b' }, {}])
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
  const orca = fakeOrca({ settings: { dbPath }, agents: [], failing })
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

/**
 * A workspace holding two sessions, one of them not written to Magic Context yet. `agents.list` is a
 * mutable array, so a test can make a session leave the workspace the way closing its pane does.
 */
function twoSessionWorkspace(dbPath) {
  const db = new DatabaseSync(dbPath)
  // A row for a session another harness wrote, so one candidate is in the database and one is not.
  db.prepare(
    'insert into session_meta (session_id, harness, last_response_time, is_subagent) values (?,?,?,?)'
  ).run('other-session', 'opencode', 1_900_000_000_000, 0)
  db.close()
  return [
    { terminalId: 't1', title: 'pi pane', agent: 'pi', state: 'done', stateStartedAt: 5, sessionId: SESSION },
    {
      terminalId: 't2',
      title: 'opencode pane',
      agent: 'opencode',
      state: 'done',
      stateStartedAt: 9,
      sessionId: 'other-session'
    }
  ]
}

test('more than one session in the workspace turns the list on, and a pick beats the automatic answer', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const agents = twoSessionWorkspace(dbPath)
  const orca = fakeOrca({ settings: { dbPath }, agents })
  try {
    await activate(orca)
    const first = await orca.handlers.get('mc.snapshot')(undefined, panelContext)

    // Two sessions, so which one the panel describes is not something Orca can answer: it says so by
    // offering the list, with the automatic answer marked as the one it is showing.
    assert.equal(first.choices.rows.length, 2)
    assert.equal(first.choices.selected, null)
    assert.equal(first.choices.current, 'other-session', 'the automatic rule picks the newest agent')
    assert.equal(first.session.shortId, 'other-se')
    // The database answer is per row: one session is there, the other has not been written yet.
    const marks = Object.fromEntries(first.choices.rows.map((row) => [row.id, row.written]))
    assert.deepEqual(marks, { [SESSION]: true, 'other-session': true })

    const picked = await orca.handlers.get('mc.select')(
      { workspaceId: 'folder:w1', sessionId: SESSION },
      panelContext
    )
    assert.equal(picked.session.shortId, SESSION.slice(0, 8))
    assert.equal(picked.choices.selected, SESSION)
    assert.equal(picked.choices.current, SESSION)

    // An event naming the other session must not steal the panel back: a pick is not a hint.
    const afterEvent = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:w1', sessionId: 'other-session', terminalIds: ['t1', 't2'] },
      panelContext
    )
    assert.equal(afterEvent.session.shortId, SESSION.slice(0, 8))

    // Remembered by the id Orca lists the workspace by, not by the raw path-bearing one.
    assert.deepEqual(orca.store.get('session-choice/folder:w1'), { sessionId: SESSION })
    assert.match(orca.logs.join('\n'), /session choice = 01a25f8c for folder:w1 \(picked in the panel\)/)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a remembered choice is read back when the worker starts again', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const agents = twoSessionWorkspace(dbPath)
  const first = fakeOrca({ settings: { dbPath }, agents })
  let carried = null
  try {
    await activate(first)
    await first.handlers.get('mc.select')({ workspaceId: 'folder:w1', sessionId: SESSION }, panelContext)
    carried = Object.fromEntries(first.store)
  } finally {
    await deactivate()
  }
  const second = fakeOrca({ settings: { dbPath }, agents, stored: carried })
  try {
    await activate(second)
    const snapshot = await second.handlers.get('mc.snapshot')(
      { workspaceId: 'folder:w1', terminalIds: ['t1', 't2'] },
      panelContext
    )
    assert.equal(snapshot.choices.selected, SESSION)
    assert.equal(snapshot.session.shortId, SESSION.slice(0, 8))
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a choice ends when that session leaves the workspace, and only then', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const agents = twoSessionWorkspace(dbPath)
  const orca = fakeOrca({ settings: { dbPath }, agents })
  try {
    await activate(orca)
    await orca.handlers.get('mc.select')({ workspaceId: 'folder:w1', sessionId: SESSION }, panelContext)

    // The picked session's pane closes: the choice has nothing left to point at.
    agents.splice(0, 1)
    const after = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:w1', terminalIds: ['t2'] },
      panelContext
    )
    // One session left, so there is nothing to choose any more: the list goes away entirely and the
    // panel is back to describing the only one there is.
    assert.equal(after.choices, null)
    assert.equal(after.session.shortId, 'other-se', 'back to the automatic answer')
    assert.equal(orca.store.get('session-choice/folder:w1'), null)
    const clearLines = orca.logs.filter((line) => line.includes('session choice cleared'))
    assert.equal(clearLines.length, 1)
    assert.match(clearLines[0], /no longer in this workspace/)

    // A later poll must not clear it again: it is already gone.
    await orca.handlers.get('mc.refresh')({ workspaceId: 'folder:w1', terminalIds: ['t2'] }, panelContext)
    assert.equal(orca.logs.filter((line) => line.includes('session choice cleared')).length, 1)
  } finally {
    await deactivate()
    cleanup()
  }
})
test('a failed agent list neither ends a choice nor blanks the list', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const agents = twoSessionWorkspace(dbPath)
  const failing = { methods: ['agents.list'], message: 'no workspace has this id', now: false }
  const orca = fakeOrca({ settings: { dbPath }, agents, failing })
  try {
    await activate(orca)
    await orca.handlers.get('mc.select')({ workspaceId: 'folder:w1', sessionId: SESSION }, panelContext)
    const before = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:w1', terminalIds: ['t1', 't2'] },
      panelContext
    )
    assert.equal(before.choices.selected, SESSION)
    assert.equal(before.choices.rows.length, 2)
    assert.equal(before.choices.staleAt, null, 'a fresh answer is not labelled stale')

    // The agent list stops answering. It proves nothing about where that session went, so nothing
    // may be concluded from it — and the rows a person is about to press must not disappear.
    failing.now = true
    for (let poll = 0; poll < 3; poll += 1) {
      const during = await orca.handlers.get('mc.refresh')(
        { workspaceId: 'folder:w1', terminalIds: ['t1', 't2'] },
        panelContext
      )
      assert.equal(during.choices.selected, SESSION, 'a failed call is not evidence the session left')
      assert.equal(during.choices.rows.length, 2, 'the last answer it did give still stands')
      assert.equal(during.session.shortId, SESSION.slice(0, 8))
      // Stale rows must be labelled as stale: the time says how old this answer is.
      assert.equal(typeof during.choices.staleAt, 'number')
    }
    assert.equal(orca.store.get('session-choice/folder:w1').sessionId, SESSION)
    // Point 1 of the hand-over: always asking must not turn a lasting failure into log spam. Both
    // questions fail here, so each says so once — and neither line repeats on the polls that follow.
    // The `picked=` segment lives in the workspace line, change-detected as a whole, so it may say a
    // new thing once (the answer stopped coming) and then hold still.
    assert.equal(orca.logs.filter((line) => line.includes('agents.list failed')).length, 2)
    const workspaceLines = () => orca.logs.filter((line) => line.startsWith('mc: workspace')).length
    const settled = workspaceLines()
    for (let poll = 0; poll < 3; poll += 1) {
      await orca.handlers.get('mc.refresh')({ workspaceId: 'folder:w1', terminalIds: ['t1', 't2'] }, panelContext)
    }
    assert.equal(workspaceLines(), settled, 'a steady failure is not a new line every poll')

    // Once it answers again and the session really is gone, the choice ends.
    failing.now = false
    agents.splice(0, 1)
    const after = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:w1', terminalIds: ['t2'] },
      panelContext
    )
    assert.equal(after.choices, null)
    assert.equal(orca.store.get('session-choice/folder:w1'), null)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a choice made without a workspace is not ended by a list about some other workspace', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const agents = twoSessionWorkspace(dbPath)
  // A third pane, so that dropping the first still leaves a list to check the choice against.
  agents.push({ terminalId: 't3', title: 'third pane', agent: 'pi', state: 'done', sessionId: 'third-session' })
  const orca = fakeOrca({ settings: { dbPath }, agents })
  try {
    await activate(orca)
    // No workspace was ever named (the host never sent `workspace.changed`), so a choice can only be
    // kept in memory and cannot be checked against an answer whose workspace is equally unknown:
    // `agents.list` with no workspace answers about the focused one, which may be another project.
    await orca.handlers.get('mc.select')({ sessionId: SESSION }, panelContext)
    agents.splice(0, 1)
    const after = await orca.handlers.get('mc.refresh')({}, panelContext)
    assert.equal(after.choices.selected, SESSION, 'an unnamed list cannot prove the session left')
    assert.equal(orca.store.has('session-choice/'), false, 'nothing is remembered without a workspace')
  } finally {
    await deactivate()
    cleanup()
  }
})

test('one session in the workspace is not a question, so there is no list', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const orca = fakeOrca({ settings: { dbPath } })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.snapshot')(undefined, panelContext)
    assert.equal(snapshot.choices, null)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a workspace with sessions but nothing identified still offers the list', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const agents = twoSessionWorkspace(dbPath)
  // The event named a session Magic Context has no row for, while the workspace holds two sessions:
  // nothing can be shown, which is exactly when the list is worth more than an empty panel.
  const orca = fakeOrca({ settings: { dbPath }, agents })
  try {
    await activate(orca)
    const snapshot = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:w1', sessionId: 'ghost-session', terminalIds: ['t1', 't2'] },
      panelContext
    )
    assert.equal(snapshot.session, null)
    assert.equal(snapshot.notice.code, 'not-written-yet')
    assert.equal(snapshot.choices.rows.length, 2)
    assert.equal(snapshot.choices.current, null)
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a choice belongs to the workspace it was made in, not to the panel', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const agents = twoSessionWorkspace(dbPath)
  const orca = fakeOrca({ settings: { dbPath }, agents })
  try {
    await activate(orca)
    // The same panel, sitting now on one workspace and now on another: each keeps its own answer.
    await orca.handlers.get('mc.select')({ workspaceId: 'folder:w1', sessionId: SESSION }, panelContext)
    await orca.handlers.get('mc.select')(
      { workspaceId: 'folder:w2', sessionId: 'other-session' },
      panelContext
    )
    assert.deepEqual([...orca.store.entries()].sort(), [
      ['session-choice/folder:w1', { sessionId: SESSION }],
      ['session-choice/folder:w2', { sessionId: 'other-session' }]
    ])

    const back = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:w1', terminalIds: ['t1', 't2'] },
      panelContext
    )
    assert.equal(back.choices.selected, SESSION)
    assert.equal(back.session.shortId, SESSION.slice(0, 8))
  } finally {
    await deactivate()
    cleanup()
  }
})

test('a workspace this Orca does not know falls back to the focused agent, and no event can steal it', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  // The reported case: the panel is pinned to a chat tab whose workspace id belongs to another machine
  // (`selector_not_found` on every read), while `agents.list()` — the focused workspace — answers.
  const failing = {
    methods: ['agents.list'],
    workspaces: ['folder:a74526bd'],
    message: 'selector_not_found',
    now: true
  }
  const orca = fakeOrca({
    settings: { dbPath },
    failing,
    agents: (params) =>
      params.workspaceId === undefined
        ? [{ terminalId: 't-chat', agent: 'pi', state: 'working', stateStartedAt: 7, sessionId: SESSION }]
        : []
  })
  try {
    await activate(orca)
    const first = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:a74526bd', terminalIds: [] },
      panelContext
    )
    assert.equal(first.session.shortId, SESSION.slice(0, 8), 'the focused agent is the answer')
    assert.equal(first.sessionSource, 'focused')
    assert.match(
      orca.logs.join('\n'),
      /from=focused context=selector_not_found focused=1\/1\//,
      'the log says which answer was used and why the other one was not'
    )

    // Four seconds later an agent from *another* workspace moves. With no terminals of its own the
    // panel cannot vouch for an event, so the focused answer stands instead of being replaced — the
    // flap the owner saw. (Before this, `mine` was true for every event and whoever spoke last won.)
    const afterEvent = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:a74526bd', terminalIds: [], sessionId: 'another-workspace-session' },
      panelContext
    )
    assert.equal(afterEvent.session.shortId, SESSION.slice(0, 8))
    assert.equal(afterEvent.sessionSource, 'focused')

    // Once the panel knows its own panes, an event it can tie to them is trusted again.
    const scoped = await orca.handlers.get('mc.refresh')(
      { workspaceId: 'folder:a74526bd', terminalIds: ['t-chat'], sessionId: 'another-workspace-session' },
      panelContext
    )
    assert.equal(scoped.sessionSource, 'event')
  } finally {
    await deactivate()
    cleanup()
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

const ORCA_SESSION = '2d3f7393-7385-4ed4-978d-493e18681605'

test('Orca`s own session id is reported for the session an event named, and only then', async (t) => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  const agents = twoSessionWorkspace(dbPath)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const orca = fakeOrca({ settings: { dbPath }, agents })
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
  } finally {
    await deactivate()
    cleanup()
  }
})
