// The workspace's session list in the panel, driven the way a person uses it: the shipping
// `panel.mjs` runs against the `orca` stand-in, tests toggle folds, press buttons and read what is
// drawn.
//
// Each session is its own fold, titled by Orca's tab name (never by an id), with that session's
// Magic Context status inside. Project-wide information is drawn once at the bottom, outside all
// folds, and stays visible even when no session is identified.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { readGlobalStatus, readProjectStatus, readStatus } from '../mc/read.mjs'
import { buildSessions, buildSnapshot } from '../mc/snapshot.mjs'
import { PROJECT, SESSION, fixtureDb, tempDir } from '../mc/test-fixture.mjs'
import { mountPanel, renderToText } from './render.mjs'

const NOW = 1_700_000_180_000
const OTHER = 'b0b0b0b0-1111-2222-3333-444444444444'

/** Two sessions in the project: the one on screen, and one from two hours earlier. */
function projectSessions({ current = SESSION, from = 'workspace', more = 0, rows = null } = {}) {
  return buildSessions({
    project: 'git:abc123',
    from,
    now: NOW,
    current,
    total: 2 + more,
    sessions: rows ?? [
      {
        sessionId: SESSION,
        harness: 'pi',
        lastResponseTime: NOW,
        title: 'Fix login bug',
        titleSource: 'open'
      },
      {
        sessionId: OTHER,
        harness: 'opencode',
        lastResponseTime: NOW - 2 * 3600_000,
        title: 'Old investigation',
        titleSource: 'history'
      }
    ]
  })
}

function snapshotWith(sessions, sessionSource = null, sessionId = SESSION, projectPath = PROJECT, extras = {}) {
  const temp = tempDir()
  fixtureDb(temp.dbPath)
  const config = { execute_threshold_percentage: 30 }
  const project = projectPath === null ? null : readProjectStatus(temp.dbPath, projectPath, { config })
  const globalStatus = readGlobalStatus(temp.dbPath, { config })
  const projectNotice =
    projectPath === null
      ? {
          code: 'project-unknown',
          message: 'No local workspace directory or session binding named a Magic Context project.'
        }
      : project?.ok === false
        ? { code: 'project-read-failed', message: project.error }
        : null
  const snapshot = buildSnapshot(
    readStatus(temp.dbPath, { sessionId, now: NOW, config }),
    NOW,
    { version: '0.49.132', sessions, sessionSource, project, globalStatus, projectNotice, ...extras }
  )
  return { snapshot, cleanup: temp.cleanup }
}

function historicalDetail(baseView) {
  return {
    ok: true,
    sessionId: OTHER,
    harness: 'opencode',
    contextPercent: 12,
    error: null,
    view: {
      ...baseView,
      headline: {
        left: { text: 'HISTORICAL 12.0% / 30%', tone: 'accent' },
        right: { text: '20K / 200K tokens', tone: 'accent' }
      }
    }
  }
}

/** The panel, primed with `snapshot`; requests it makes are collected in `requests`. */
async function mount(snapshot, requests = []) {
  return mountPanel({
    initial: { snapshot },
    requestHandler: (name, input) => {
      requests.push({ name, input })
      if (name === 'mc.session') {
        return historicalDetail(snapshot.view)
      }
      return snapshot
    }
  })
}

test('sessions are folds titled by Orca tab name, never by short id', async (t) => {
  const listed = snapshotWith(projectSessions({ more: 3 }))
  t.after(listed.cleanup)
  const panel = await mount(listed.snapshot)
  const text = renderToText(panel.tree())

  assert.match(text, /Sessions in this workspace · last 7 days/)
  assert.match(text, /\[fold\] Fix login bug — current · pi · just now/)
  assert.match(text, /\[fold:closed\] Old investigation — opencode · 2h ago/)
  // The list rows never fall back to short ids.
  const foldLines = text.split('\n').filter((line) => /\[fold/.test(line))
  assert.equal(foldLines.length, 2)
  assert.doesNotMatch(foldLines.join('\n'), /01a25f8c|b0b0b0b0/)
  // The current fold is open: its own status is inside it. The closed one shows no status.
  assert.match(text, /\[fold\] Fix login bug[\s\S]*42\.5% \/ 30%/)
  assert.doesNotMatch(text, /HISTORICAL/)
  assert.match(text, /and 3 more in this window/)
})

test('project-shared Magic Context rows are drawn once at the bottom, outside every fold', async (t) => {
  const listed = snapshotWith(projectSessions())
  t.after(listed.cleanup)
  const requests = []
  const panel = await mount(listed.snapshot, requests)

  // Open the historical fold; its detail must not duplicate the project-wide rows.
  await panel.pressFold('Old investigation')
  await panel.settle()
  const text = renderToText(panel.tree())
  assert.match(text, /HISTORICAL 12\.0% \/ 30%/)
  assert.equal(text.match(/Project shared \(all sessions\) · Magic Context/g)?.length, 1)
  assert.equal(text.match(/Memories active/g)?.length, 1)
  assert.equal(text.match(/Smart notes ready/g)?.length, 1)
  // Every fold sits above the project-shared block; the shared block is after all of them.
  assert.ok(text.indexOf('Project shared') > text.lastIndexOf('[fold'))
})

test('a historical fold reads and switches to its session, and its fold state is independent', async (t) => {
  const listed = snapshotWith(projectSessions())
  t.after(listed.cleanup)
  const requests = []
  const panel = await mount(listed.snapshot, requests)

  // Closed: no detail request and no historical status content.
  assert.equal(requests.filter((request) => request.name === 'mc.session').length, 0)
  assert.doesNotMatch(renderToText(panel.tree()), /HISTORICAL/)

  // Opening the historical fold reads that session and switches to it.
  await panel.pressFold('Old investigation')
  await panel.settle()
  const sessionRequests = requests.filter((request) => request.name === 'mc.session')
  assert.equal(sessionRequests.length, 1)
  assert.deepEqual(sessionRequests[0].input, { sessionId: OTHER })
  const selectRequests = requests.filter((request) => request.name === 'mc.select')
  assert.equal(selectRequests.length, 1)
  assert.deepEqual(selectRequests[0].input, { sessionId: OTHER })
  assert.match(renderToText(panel.tree()), /\[fold\] Old investigation/)
  assert.match(renderToText(panel.tree()), /HISTORICAL 12\.0% \/ 30%/)

  // Collapsing the current fold does not close the historical one, and hides current status.
  await panel.pressFold('Fix login bug')
  const both = renderToText(panel.tree())
  assert.match(both, /\[fold:closed\] Fix login bug/)
  assert.match(both, /\[fold\] Old investigation/)
  assert.match(both, /HISTORICAL 12\.0% \/ 30%/)
  assert.doesNotMatch(both, /42\.5% \/ 30%/)

  // Collapsing the historical fold hides its content; the request log is unchanged.
  await panel.pressFold('Old investigation')
  const closed = renderToText(panel.tree())
  assert.match(closed, /\[fold:closed\] Old investigation/)
  assert.doesNotMatch(closed, /HISTORICAL 12\.0% \/ 30%/)
  assert.equal(requests.filter((request) => request.name === 'mc.session').length, 1)
  assert.equal(requests.filter((request) => request.name === 'mc.select').length, 1)
})

test('opening another session fold switches to it; folding the current one selects nothing', async (t) => {
  const listed = snapshotWith(projectSessions())
  t.after(listed.cleanup)
  const requests = []
  const panel = await mount(listed.snapshot, requests)

  // The current fold is open automatically; collapsing the current fold is only a fold.
  await panel.pressFold('Fix login bug')
  assert.equal(requests.filter((request) => request.name === 'mc.select').length, 0)
  await panel.pressFold('Fix login bug')
  assert.equal(requests.filter((request) => request.name === 'mc.select').length, 0)

  // Opening another session is the click-to-switch gesture: select plus its own lazy read.
  await panel.pressFold('Old investigation')
  await panel.settle()
  const selects = requests.filter((request) => request.name === 'mc.select')
  assert.equal(selects.length, 1)
  assert.deepEqual(selects[0].input, { sessionId: OTHER })
  const details = requests.filter((request) => request.name === 'mc.session')
  assert.equal(details.length, 1)
  assert.deepEqual(details[0].input, { sessionId: OTHER })

  // Collapsing it does not re-select or re-read.
  await panel.pressFold('Old investigation')
  await panel.settle()
  assert.equal(requests.filter((request) => request.name === 'mc.select').length, 1)
  assert.equal(requests.filter((request) => request.name === 'mc.session').length, 1)
})

test('a session Orca cannot name is Untitled session, never a short id', async (t) => {
  const listed = snapshotWith(
    buildSessions({
      project: 'git:abc123',
      from: 'workspace',
      now: NOW,
      current: SESSION,
      total: 1,
      sessions: [
        { sessionId: SESSION, harness: 'pi', lastResponseTime: NOW, title: null, titleSource: 'none' }
      ]
    })
  )
  t.after(listed.cleanup)
  const text = renderToText((await mount(listed.snapshot)).tree())
  assert.match(text, /\[fold\] Untitled session — current · pi · just now · tab name unavailable/)
  const foldLines = text.split('\n').filter((line) => /\[fold/.test(line))
  assert.equal(foldLines.length, 1)
  assert.doesNotMatch(foldLines[0], /01a25f8c/)
})

test('a picked session offers Follow live conversation and still shows exactly one current row', async (t) => {
  const listed = snapshotWith(projectSessions(), 'picked')
  t.after(listed.cleanup)
  const requests = []
  const panel = await mount(listed.snapshot, requests)

  const text = renderToText(panel.tree())
  assert.match(text, /Live events will not switch a pinned session\./)
  assert.match(text, /\[button:\] Follow live conversation/)
  assert.match(text, /\[fold\] Fix login bug — current · pi · just now/)
  assert.match(text, /\[fold:closed\] Old investigation — opencode · 2h ago/)
  // No second current marker, and the current fold cannot "pin" something already pinned.
  assert.equal(text.match(/Pinned session/g)?.length, 1)
  assert.match(text, /Current session/)
  assert.doesNotMatch(text, /Pin this session|Show this session/)

  await panel.pressButton('Follow live conversation')
  await panel.settle()
  assert.deepEqual(requests.find((request) => request.name === 'mc.select')?.input, {
    sessionId: null
  })
})

test('an empty project list still shows the current session as its own fold and project rows', async (t) => {
  const listed = snapshotWith(
    buildSessions({ project: 'dir:abcdef123456', from: 'workspace', sessions: [], total: 0, now: NOW })
  )
  t.after(listed.cleanup)
  const text = renderToText((await mount(listed.snapshot)).tree())
  assert.match(text, /No sessions recorded for this project in that window/)
  assert.match(text, /\[fold\] Current session — pi · 3m ago/)
  assert.match(text, /42\.5% \/ 30%/)
  assert.match(text, /Project shared \(all sessions\) · Magic Context/)
  assert.match(text, /Memories active/)
})

test('an unknown project draws no session list and says why instead of faking project rows', async (t) => {
  const unknown = snapshotWith(null, null, SESSION, null)
  t.after(unknown.cleanup)
  const text = renderToText((await mount(unknown.snapshot)).tree())
  assert.doesNotMatch(text, /Sessions in this workspace/)
  assert.match(text, /\[fold\] Current session — pi · 3m ago/)
  assert.match(text, /42\.5% \/ 30%/)
  assert.match(text, /Project shared \(all sessions\) · Magic Context/)
  assert.match(text, /No local workspace directory or session binding named a Magic Context project\./)
  assert.doesNotMatch(text, /Memories active/)
})

test('with no session identified the list still draws and project/global information stays visible', async (t) => {
  const temp = tempDir()
  t.after(temp.cleanup)
  fixtureDb(temp.dbPath)
  const config = { execute_threshold_percentage: 30 }
  const snapshot = buildSnapshot(readStatus(temp.dbPath, { now: NOW, config }), NOW, {
    version: '0.49.132',
    sessions: projectSessions({ current: null }),
    project: readProjectStatus(temp.dbPath, PROJECT, { config }),
    globalStatus: readGlobalStatus(temp.dbPath, { config })
  })
  assert.equal(snapshot.session, null, 'the fixture must be the no-session state')
  const text = renderToText((await mount(snapshot)).tree())
  assert.match(text, /No session identified/)
  assert.match(text, /\[fold:closed\] Fix login bug — pi · just now/)
  assert.match(text, /\[fold:closed\] Old investigation — opencode · 2h ago/)
  assert.doesNotMatch(text, /\[current\]/)
  // No current session status, but the project-wide and global Magic Context rows are still there.
  assert.doesNotMatch(text, /42\.5% \/ 30%/)
  assert.match(text, /Project shared \(all sessions\) · Magic Context/)
  assert.match(text, /Memories active/)
  assert.match(text, /Smart notes ready/)
  assert.match(text, /Global \/ user · all projects/)
  assert.match(text, /User Profile active {2}2/)
  assert.match(text, /User Profile version {2}19/)
})

test('the maintenance warning offers Open log, shows the failing task and calls the worker', async (t) => {
  const listed = snapshotWith(projectSessions(), null, SESSION, PROJECT, {
    provenance: {
      host: 'ssh:nas-1',
      label: 'Remote host nas-1',
      hostShort: 'nas-1',
      workspaceName: 'MediaNexus',
      branch: 'feat/strm',
      path: '/home/shay/projects/media-nexus',
      project: PROJECT
    },
    log: {
      path: '/tmp/pi/magic-context/magic-context.log',
      command: 'tail -n 200 -f "/tmp/pi/magic-context/magic-context.log"',
      host: 'ssh:nas-1',
      workspaceId: 'folder:media'
    }
  })
  t.after(listed.cleanup)
  const requests = []
  const panel = await mountPanel({
    initial: { snapshot: listed.snapshot },
    requestHandler: (name, input) => {
      requests.push({ name, input })
      if (name === 'mc.openLog') {
        return { ok: true, terminalId: 't-log', error: null, path: '/tmp/pi/magic-context/magic-context.log', command: 'tail -n 200 -f "/tmp/pi/magic-context/magic-context.log"' }
      }
      if (name === 'mc.session') return historicalDetail(listed.snapshot.view)
      return listed.snapshot
    }
  })
  const text = renderToText(panel.tree())
  assert.match(text, /Host: Remote host nas-1/)
  assert.match(text, /\[card\] Sessions in this workspace · last 7 days — Host: Remote host nas-1/)
  assert.match(text, /\[card\] Project shared \(all sessions\) · Magic Context — Host: Remote host nas-1/)
  assert.match(text, /Workspace: MediaNexus/)
  assert.match(text, /Branch: feat\/strm/)
  assert.match(text, /Path: \/home\/shay\/projects\/media-nexus/)
  assert.match(text, /A background maintenance task keeps failing on its schedule\./)
  assert.match(text, /curate: provider 429/)
  assert.match(text, /\[button:\] Open log/)
  assert.match(text, /tail -n 200 -f/)

  await panel.pressButton('Open log')
  await panel.settle()
  assert.deepEqual(requests.find((request) => request.name === 'mc.openLog')?.input, {})
  assert.doesNotMatch(renderToText(panel.tree()), /Could not open the log/)
})

test('a failed Open log request reports the failure on the warning instead of doing nothing', async (t) => {
  const listed = snapshotWith(projectSessions(), null, SESSION, PROJECT, {
    log: {
      path: '/tmp/pi/magic-context/magic-context.log',
      command: 'tail -n 200 -f "/tmp/pi/magic-context/magic-context.log"',
      host: 'local',
      workspaceId: 'folder:w1'
    }
  })
  t.after(listed.cleanup)
  const panel = await mountPanel({
    initial: { snapshot: listed.snapshot },
    requestHandler: (name) => {
      if (name === 'mc.openLog') {
        return { ok: false, terminalId: null, error: 'Could not open a terminal; run this command: tail -n 200 -f', path: '/tmp/pi/magic-context/magic-context.log', command: 'tail -n 200 -f' }
      }
      return listed.snapshot
    }
  })
  await panel.pressButton('Open log')
  await panel.settle()
  assert.match(renderToText(panel.tree()), /Could not open a terminal; run this command/)
})
