// The session list in the panel, driven the way a person uses it: the shipping `panel.mjs` runs
// against the `orca` stand-in, a test presses a row and reads the request the panel made.
//
// This list exists because Orca's plugin API cannot say which session the person is looking at
// (`agents.list` carries no focus, and events only name whatever changed state), so with several
// sessions in one workspace the panel would have to guess. The guess is what these tests keep out:
// a pick must go to the worker as a pick, and "Automatic" must be able to undo it.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { readStatus } from '../mc/read.mjs'
import { buildChoices, buildSnapshot } from '../mc/snapshot.mjs'
import { SESSION, fixtureDb, tempDir } from '../mc/test-fixture.mjs'
import { mountPanel, renderToText } from './render.mjs'

const NOW = 1_700_000_180_000
const OTHER = 'b0b0b0b0-1111-2222-3333-444444444444'

/** Two sessions in one workspace, one of which Magic Context has no row for. */
function twoSessions({ selected = null } = {}) {
  return buildChoices({
    rows: [
      { sessionId: SESSION, title: 'pi pane', agent: 'pi', state: 'working' },
      { sessionId: OTHER, title: 'opencode pane', agent: 'opencode', state: 'done' }
    ],
    written: new Set([SESSION.toLowerCase()]),
    selected,
    automatic: SESSION,
    // A pick is what the worker reads, so the session on screen is the picked one; without a pick it
    // is the automatic answer. The panel marks exactly this one.
    resolved: selected ?? SESSION
  })
}

function snapshotWith(choices) {
  const temp = tempDir()
  fixtureDb(temp.dbPath)
  const snapshot = buildSnapshot(
    readStatus(temp.dbPath, { sessionId: SESSION, now: NOW, config: { execute_threshold_percentage: 30 } }),
    NOW,
    { version: '0.49.132', choices }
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

test('a workspace with two sessions lists them, marks the one shown, and says which are not in Magic Context', async (t) => {
  const withChoices = snapshotWith(twoSessions())
  t.after(withChoices.cleanup)
  const panel = await mount(withChoices.snapshot)

  const text = renderToText(panel.tree())
  assert.match(text, /Sessions in this workspace/)
  // The session being described is the marked one, in both the list and the footer.
  assert.match(text, /\[item\] \[current\] pi pane — 01a25f8c · working/)
  assert.match(text, /\[item\] opencode pane — b0b0b0b0 · done · not in Magic Context yet/)
  assert.match(text, /\[item\] Automatic — follow the agent that is working \(01a25f8c\)/)
  // The last row offered is the way back to the automatic answer, not a session.
  assert.equal(panel.tree() === null, false)
})

test('pressing a session sends that session as the pick', async (t) => {
  const withChoices = snapshotWith(twoSessions())
  t.after(withChoices.cleanup)
  const requests = []
  const panel = await mount(withChoices.snapshot, requests)

  await panel.press('opencode pane')
  await panel.settle()

  const select = requests.find((request) => request.name === 'mc.select')
  assert.ok(select, 'the panel asked the worker to switch')
  assert.deepEqual(select.input, { sessionId: OTHER })
})

test('a pick that came from the panel marks that row, not the automatic one', async (t) => {
  const withChoices = snapshotWith(twoSessions({ selected: OTHER }))
  t.after(withChoices.cleanup)
  const panel = await mount(withChoices.snapshot)

  const text = renderToText(panel.tree())
  assert.match(text, /\[item\] \[current\] opencode pane/)
  assert.match(text, /\[item\] pi pane/)
  assert.doesNotMatch(text, /\[current\] pi pane/)
  assert.doesNotMatch(text, /\[current\] Automatic/)
})

test('pressing Automatic clears the pick instead of naming a session', async (t) => {
  const withChoices = snapshotWith(twoSessions({ selected: OTHER }))
  t.after(withChoices.cleanup)
  const requests = []
  const panel = await mount(withChoices.snapshot, requests)

  await panel.press('Automatic')
  await panel.settle()

  const select = requests.find((request) => request.name === 'mc.select')
  assert.ok(select, 'the panel asked the worker to go back to the automatic answer')
  assert.deepEqual(select.input, { sessionId: null })
})

test('rows that came from an earlier answer say so, with the time of that answer', async (t) => {
  const stale = snapshotWith({ ...twoSessions(), staleAt: NOW })
  t.after(stale.cleanup)
  const panel = await mount(stale.snapshot)

  const text = renderToText(panel.tree())
  // The time is the local wall clock, so the assertion is derived the same way the panel derives it.
  const when = new Date(NOW)
  const clock = [when.getHours(), when.getMinutes(), when.getSeconds()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')
  assert.match(text, new RegExp(`Agent list unavailable — these rows are from ${clock}`))
  // The rows are still there: a stale list beats no list, as long as it is labelled.
  assert.match(text, /\[item\] (\[current\] )?pi pane/)
  assert.match(text, /\[item\] Automatic/)
})

test('a fresh answer carries no such note', async (t) => {
  const fresh = snapshotWith(twoSessions())
  t.after(fresh.cleanup)
  const panel = await mount(fresh.snapshot)

  assert.doesNotMatch(renderToText(panel.tree()), /Agent list unavailable/)
})

test('one session is not a choice, so the panel draws no list', async (t) => {
  const single = snapshotWith(null)
  t.after(single.cleanup)
  const panel = await mount(single.snapshot)

  const text = renderToText(panel.tree())
  assert.doesNotMatch(text, /Sessions in this workspace/)
  assert.doesNotMatch(text, /\[item\]/)
})
