// The workspace's session list in the panel, driven the way a person uses it: the shipping
// `panel.mjs` runs against the `orca` stand-in, a test presses a row and reads the request the
// panel made.
//
// The list is Magic Context's own record of this workspace's project (seven days, subagents
// excluded), so it is there even when Orca has no live agent for the pane. Pressing a row shows
// that session; while one is shown, "Live conversation" is the way back to the active agent.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { readStatus } from '../mc/read.mjs'
import { buildSessions, buildSnapshot } from '../mc/snapshot.mjs'
import { SESSION, fixtureDb, tempDir } from '../mc/test-fixture.mjs'
import { mountPanel, renderToText } from './render.mjs'

const NOW = 1_700_000_180_000
const OTHER = 'b0b0b0b0-1111-2222-3333-444444444444'

/** Two sessions in the project: the one on screen, and one from two hours earlier. */
function projectSessions({ current = SESSION, from = 'workspace', more = 0 } = {}) {
  return buildSessions({
    project: 'git:abc123',
    from,
    now: NOW,
    current,
    total: 2 + more,
    sessions: [
      { sessionId: SESSION, harness: 'pi', lastResponseTime: NOW },
      { sessionId: OTHER, harness: 'opencode', lastResponseTime: NOW - 2 * 3600_000 }
    ]
  })
}

function snapshotWith(sessions, sessionSource = null, sessionId = SESSION) {
  const temp = tempDir()
  fixtureDb(temp.dbPath)
  const snapshot = buildSnapshot(
    readStatus(temp.dbPath, { sessionId, now: NOW, config: { execute_threshold_percentage: 30 } }),
    NOW,
    { version: '0.49.132', sessions, sessionSource }
  )
  return { snapshot, cleanup: temp.cleanup }
}

/** The panel, primed with `snapshot`; requests it makes are collected in `requests`. */
async function mount(snapshot, requests = []) {
  return mountPanel({
    initial: { snapshot },
    requestHandler: (name, input) => {
      requests.push({ name, input })
      return snapshot
    }
  })
}

test('a project`s sessions are listed newest first, the one on screen marked, and the rest counted', async (t) => {
  const listed = snapshotWith(projectSessions({ more: 3 }))
  t.after(listed.cleanup)
  const panel = await mount(listed.snapshot)

  const text = renderToText(panel.tree())
  assert.match(text, /\[fold\] Sessions in this workspace · last 7 days/)
  // The row whose numbers the panel is showing is the marked one; the harness and age say whose it is.
  assert.match(text, /\[item\] \[current\] 01a25f8c — pi · just now/)
  assert.match(text, /\[item\] b0b0b0b0 — opencode · 2h ago/)
  assert.doesNotMatch(text, /\[current\] b0b0b0b0/)
  // Sessions beyond the cap are counted, not silently dropped.
  assert.match(text, /and 3 more in this window/)
  // Automatic mode: there is no pick to go back from, so the way back is not offered.
  assert.doesNotMatch(text, /Live conversation/)
})

test('pressing a session sends that session as the pick', async (t) => {
  const listed = snapshotWith(projectSessions())
  t.after(listed.cleanup)
  const requests = []
  const panel = await mount(listed.snapshot, requests)

  await panel.press('b0b0b0b0')
  await panel.settle()

  const select = requests.find((request) => request.name === 'mc.select')
  assert.ok(select, 'the panel asked the worker to switch')
  assert.deepEqual(select.input, { sessionId: OTHER })
})

test('a picked session offers the way back to the live conversation, and pressing it clears the pick', async (t) => {
  const listed = snapshotWith(projectSessions(), 'picked')
  t.after(listed.cleanup)
  const requests = []
  const panel = await mount(listed.snapshot, requests)

  const text = renderToText(panel.tree())
  assert.match(text, /\[item\] Live conversation — follow the active agent again/)
  // Still exactly one marked row: the live row is the way out, not a second current session.
  assert.equal(text.match(/\[current\]/g)?.length, 1)

  await panel.press('Live conversation')
  await panel.settle()
  const select = requests.find((request) => request.name === 'mc.select')
  assert.ok(select, 'the panel asked the worker to follow the agent again')
  assert.deepEqual(select.input, { sessionId: null })
})

test('an unknown project draws no list, and a known empty one says it is empty', async (t) => {
  const unknown = snapshotWith(null)
  t.after(unknown.cleanup)
  const unknownText = renderToText((await mount(unknown.snapshot)).tree())
  assert.doesNotMatch(unknownText, /Sessions in this workspace/)
  assert.doesNotMatch(unknownText, /\[item\]/)

  const empty = snapshotWith(buildSessions({ project: 'dir:abcdef123456', from: 'session', sessions: [], total: 0, now: NOW }))
  t.after(empty.cleanup)
  const emptyText = renderToText((await mount(empty.snapshot)).tree())
  assert.match(emptyText, /\[fold\] Sessions in this workspace · last 7 days/)
  assert.match(emptyText, /No sessions recorded for this project in that window/)
  assert.doesNotMatch(emptyText, /more in this window/)
})

test('the list still draws when no session is identified for the pane', async (t) => {
  const temp = tempDir()
  t.after(temp.cleanup)
  fixtureDb(temp.dbPath)
  const snapshot = buildSnapshot(readStatus(temp.dbPath, { now: NOW }), NOW, {
    version: '0.49.132',
    sessions: projectSessions({ current: null })
  })
  assert.equal(snapshot.session, null, 'the fixture must be the no-session state')
  const text = renderToText((await mount(snapshot)).tree())
  assert.match(text, /No session identified/)
  // The list is the workspace's, not the missing agent's: it still shows, with no row marked.
  assert.match(text, /\[item\] 01a25f8c — pi · just now/)
  assert.doesNotMatch(text, /\[current\]/)
})
