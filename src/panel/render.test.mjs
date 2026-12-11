// The panel, rendered for real: the shipping `panel.tsx` is transpiled and executed against a
// stand-in for Orca's `orca` module (see render.mjs), fed by the shipping read layer reading an
// actual SQLite database. What the assertions read is the text a person would see in the panel.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { readStatus } from '../mc/read.mjs'
import { buildSnapshot } from '../mc/snapshot.mjs'
import { fixtureDb, tempDir } from '../mc/test-fixture.mjs'
import { renderPanel, renderToText } from './render.mjs'

const render = async (snapshot) => renderPanel({ initial: { snapshot } })

test('the panel renders every section of a healthy database', async () => {
  const { dbPath, cleanup } = tempDir()
  fixtureDb(dbPath)
  try {
    const snapshot = buildSnapshot(readStatus(dbPath), 0)
    const text = await render(snapshot)
    for (const title of [
      'SYSTEM',
      'CONTEXT',
      'COMPARTMENTS',
      'MEMORIES',
      'USER PROFILE',
      'CONVERSATION',
      'TOOL DEFS',
      'TAGS',
      'REDUCTIONS',
      'HISTORIAN',
      'DREAMER'
    ]) {
      assert.match(text, new RegExp(title), `the panel must show the ${title} section`)
    }
    // Values, not just headings: the numbers are the whole point of the panel.
    assert.match(text, /Magic Context/)
    assert.match(text, /Context used 42\.5%/)
    assert.match(text, /COMPARTMENTS\s+Count {2}2/)
    assert.match(text, /Smart notes {2}1/)
    assert.match(text, /Read-only/)
    // The thread the worker and the panel share: one snapshot in, the same labels out.
    assert.match(text, /session 01a25f8c \(pi\)/)
  } finally {
    cleanup()
  }
})

test('a field that cannot be read costs its own row only: the rest of the panel still draws', async () => {
  const { dbPath, cleanup } = tempDir()
  // An older Magic Context schema: no tags, no pending_ops, no tool measurements, no project state.
  fixtureDb(dbPath, {
    tables: ['compartments', 'memories', 'notes', 'historian_runs', 'dream_runs', 'session_facts']
  })
  try {
    const snapshot = buildSnapshot(readStatus(dbPath), 0)
    assert.ok(snapshot.errors.length > 0, 'the fixture must actually lose some reads')

    const text = await render(snapshot)
    // The sections are all still there, with a dash where the value is unknown.
    for (const title of ['SYSTEM', 'CONTEXT', 'COMPARTMENTS', 'MEMORIES', 'TAGS', 'REDUCTIONS']) {
      assert.match(text, new RegExp(title), `a failed read must not remove the ${title} section`)
    }
    assert.match(text, /Total {2}—/, 'an unreadable tag count shows as a dash')
    // ... and the panel does not become an error report: the log carries that.
    assert.equal(/read failed|no such table/i.test(text), false, `the panel must not print read errors:\n${text}`)
  } finally {
    cleanup()
  }
})

test('an unreadable database says so instead of rendering an empty panel', async () => {
  const { dbPath, cleanup } = tempDir()
  try {
    // Nothing was ever created at this path.
    const snapshot = buildSnapshot(readStatus(dbPath), 0)
    assert.equal(snapshot.ok, false)
    const text = await render(snapshot)
    assert.match(text, /\[card\] context\.db could not be read/)
    assert.match(text, /unavailable \[badge:danger\]/)
    assert.doesNotMatch(text, /COMPARTMENTS/, 'there is nothing to count, so no sections are drawn')
  } finally {
    cleanup()
  }
})

test('before the first answer the panel is a spinner, and a worker that never answers says so', async () => {
  const loading = await renderPanel({ initial: { snapshot: null } })
  assert.match(loading, /\[spinner\] Reading Magic Context/)

  const failed = await renderPanel({
    initial: { snapshot: null, requestError: 'the plugin worker did not answer' }
  })
  assert.match(failed, /\[card\] The plugin's worker did not answer — the plugin worker did not answer/)
})

test('the renderer keeps Text inline and gives each machine-readable value its own line', () => {
  // A guard on the harness itself: if Text stopped being inline, the panel assertions above would
  // pass on text nobody would ever see in a real window.
  const tree = {
    type: 'Stack',
    props: {},
    children: [
      { type: 'Text', props: {}, children: ['session ', '01a25f8c', ' (', 'pi', ')'] },
      { type: 'Row', props: {}, children: [{ type: 'Text', props: {}, children: ['Label'] }, { type: 'Text', props: {}, children: ['value'] }] }
    ]
  }
  assert.equal(renderToText(tree), 'session 01a25f8c (pi)\nLabel  value')
})
