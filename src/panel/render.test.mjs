// The panel, rendered for real: the shipping `panel.mjs` is executed against a
// stand-in for Orca's `orca` module (see render.mjs), fed by the shipping read layer reading an
// actual SQLite database. What the assertions read is the text a person would see in the panel.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { readGlobalStatus, readProjectStatus, readStatus } from '../mc/read.mjs'
import { buildSnapshot } from '../mc/snapshot.mjs'
import { PROJECT, SESSION, fixtureDb, tempDir } from '../mc/test-fixture.mjs'
import { renderPanel, renderToText } from './render.mjs'

const NOW = 1_700_000_180_000

const render = async (snapshot) => renderPanel({ initial: { snapshot } })

/** A fixture with the catalog Magic Context keeps next to its database. */
function withFixture(options = {}) {
  const temp = tempDir()
  fixtureDb(temp.dbPath, options)
  writeFileSync(
    join(temp.dir, 'model-context-limits-pi.json'),
    JSON.stringify({ 'buddy/coder-b': { contextLimit: 1_000_000, outputLimit: 250_000 } })
  )
  return temp
}

function snapshotOf(
  dbPath,
  config = { execute_threshold_percentage: 30 },
  sessionSource = null,
  orcaSessionId = null,
  extras = {}
) {
  // A host names the session; the panel never picks one itself.
  const status = readStatus(dbPath, { sessionId: SESSION, now: NOW, config })
  const project = readProjectStatus(dbPath, PROJECT, { config })
  const globalStatus = readGlobalStatus(dbPath, { config })
  return buildSnapshot(status, NOW, {
    version: '0.49.132',
    project,
    globalStatus,
    projectNotice: project?.ok === false ? { code: 'project-read-failed', message: project.error } : null,
    sessionSource,
    orcaSessionId,
    ...extras
  })
}

test('the panel says which session it is showing, in both id vocabularies', async (t) => {
  const { dbPath, cleanup } = withFixture()
  t.after(cleanup)

  // Two ids, two vocabularies: Magic Context's own key and Orca's conversation id look alike, so each
  // is labelled. Without this line "empty" and "someone else's conversation" look identical too.
  const plain = await render(snapshotOf(dbPath))
  assert.match(plain, new RegExp(`MC ${SESSION.slice(0, 8)} · pi · Orca —`))
  assert.doesNotMatch(plain, /from the focused agent/)

  // An agent event carries Orca's id (`paneKey`); it is shown, short, beside Magic Context's.
  const withOrca = await render(
    snapshotOf(dbPath, { execute_threshold_percentage: 30 }, 'event', '2d3f7393-7385-4ed4-978d-493e18681605')
  )
  assert.match(withOrca, new RegExp(`MC ${SESSION.slice(0, 8)} · pi · Orca 2d3f7393`))

  // When the panel's own workspace is unknown to this Orca and the answer came from the focused
  // agent, that has to be visible too — an id the host never named must not pass for one it did.
  const focused = await render(snapshotOf(dbPath, { execute_threshold_percentage: 30 }, 'focused'))
  assert.match(focused, new RegExp(`MC ${SESSION.slice(0, 8)} · pi · Orca — · from the focused agent`))
})

test('the panel draws Magic Context`s status view, section by section', async (t) => {
  const { dbPath, cleanup } = withFixture()
  t.after(cleanup)

  const text = await render(snapshotOf(dbPath))
  // The headline, the window derivation and the token attribution.
  assert.match(text, /⚡ Magic Context Status/)
  assert.match(text, /v0\.49\.132/)
  assert.match(text, /42\.5% \/ 30% {2}90K \/ 746K tokens/)
  assert.match(text, /90\.1k \/ 745\.9k usable · window 1m · 250k output reserve/)
  assert.match(text, /System 13\.3% · Docs 0\.4% · Compartments \(2\) 1\.6%/)
  assert.match(text, /Conversation {2}70K \(77\.3%\)/)
  assert.match(text, /Tool Defs {2}4K \(4\.4%\)/)

  // Every section Magic Context's own view draws, in its order.
  const order = [
    'Tags',
    'Reductions',
    'Pending Queue',
    'Context Details',
    'Cache TTL',
    'History Compression',
    'Memory'
  ]
  let cursor = -1
  for (const title of order) {
    const at = text.search(new RegExp(`^\\s*${title}\\s*$`, 'm'))
    assert.ok(at > cursor, `the ${title} section must be present and after the previous one`)
    cursor = at
  }
  // Values, not just headings: the numbers are the whole point of the panel.
  assert.match(text, /Active {2}2 \(~5 KB\)/)
  assert.match(text, /Execute threshold {2}30%/)
  assert.match(text, /Last reduce anchor {2}175K tok/)
  assert.match(text, /Denominator {2}745904 tokens/)
  assert.match(text, /Memory injected \(this session\) {2}3/)
  assert.match(text, /Memories active {2}2/)
  assert.match(text, /session 01a25f8c \(pi\)/)
})

test('a background failure is named in the panel, as Magic Context names it', async (t) => {
  const { dbPath, cleanup } = withFixture()
  t.after(cleanup)

  const text = await render(snapshotOf(dbPath))
  assert.match(text, /A background maintenance task keeps failing on its schedule\./)
  assert.match(text, /Dreamer failing {2}curate/)
})

test('a field that cannot be read costs its own row only: the rest of the panel still draws', async (t) => {
  // An older Magic Context schema: no tags, no pending_ops.
  const { dbPath, cleanup } = withFixture({
    tables: ['compartments', 'memories', 'notes', 'historian_runs', 'dream_runs', 'session_facts']
  })
  t.after(cleanup)

  const snapshot = snapshotOf(dbPath)
  assert.ok(snapshot.errors.length > 0, 'the fixture must actually lose some reads')
  const text = await render(snapshot)
  // The section is still there, with a dash where the value is unknown.
  assert.match(text, /Total {2}—/)
  assert.match(text, /Drops {2}—/)
  assert.match(text, /Memory\n  Memory injected \(this session\) {2}3/)
  assert.match(text, /Memories active {2}2/)
  // ... and the panel does not become an error report: the log carries that.
  assert.equal(
    /read failed|no such table/i.test(text),
    false,
    `the panel must not print read errors:\n${text}`
  )
})

test('an unreadable database says so instead of rendering an empty panel', async (t) => {
  const { dbPath, cleanup } = tempDir()
  t.after(cleanup)

  // Nothing was ever created at this path.
  const snapshot = buildSnapshot(readStatus(dbPath, { now: NOW }), NOW)
  assert.equal(snapshot.ok, false)
  const text = await render(snapshot)
  assert.match(text, /\[card\] context\.db could not be read/)
  assert.doesNotMatch(text, /Context Details/, 'there is nothing to describe, so no sections are drawn')
})

test('no identified session draws the reason, never another session`s numbers', async (t) => {
  const { dbPath, cleanup } = withFixture()
  t.after(cleanup)

  // The database has a session; nothing named one. The panel must not show that session.
  const unnamed = await render(buildSnapshot(readStatus(dbPath, { now: NOW }), NOW))
  assert.match(unnamed, /No session identified/)
  assert.match(unnamed, /Orca did not name the agent in this pane/)
  assert.doesNotMatch(unnamed, /Context used/, 'another conversation`s numbers must not appear')
  assert.doesNotMatch(unnamed, /01a25f8c/)

  // Identified but not written yet: the opposite case, with its own words.
  const unwritten = await render(
    buildSnapshot(readStatus(dbPath, { sessionId: 'never-written-at-all', now: NOW }), NOW)
  )
  assert.match(unwritten, /Magic Context has no row for this session/)
  assert.match(unwritten, /never-wr/)
})

test('before the first answer the panel is a spinner, and a worker that never answers says so', async () => {
  const loading = await renderPanel({ initial: { snapshot: null } })
  assert.match(loading, /\[spinner\] Reading Magic Context/)

  const failed = await renderPanel({
    initial: { snapshot: null, requestError: 'the plugin worker did not answer' }
  })
  assert.match(failed, /\[card\] The plugin's worker did not answer — the plugin worker did not answer/)
})

test('the panel names the host and workspace it read, locally and remotely', async (t) => {
  const { dbPath, cleanup } = withFixture()
  t.after(cleanup)

  const local = await render(
    snapshotOf(dbPath, { execute_threshold_percentage: 30 }, null, null, {
      provenance: {
        host: 'local',
        label: 'Local host',
        hostShort: 'local',
        workspaceName: 'extensions',
        branch: 'main',
        path: '/home/shay/extensions/orca-magic-context',
        project: PROJECT
      }
    })
  )
  assert.match(local, /Host: Local host · Workspace: extensions · Branch: main · Path: \/home\/shay\/extensions\/orca-magic-context/)
  assert.match(local, /\[card\] Project shared \(all sessions\) · Magic Context — Host: Local host/)

  const remote = await render(
    snapshotOf(dbPath, { execute_threshold_percentage: 30 }, 'remote', null, {
      provenance: {
        host: 'ssh:nas-1',
        label: 'Remote host nas-1 (SSH)',
        hostShort: 'nas-1',
        workspaceName: 'MediaNexus',
        branch: 'feat/strm',
        path: '/home/shay/projects/media-nexus',
        project: PROJECT
      }
    })
  )
  assert.match(remote, /Host: Remote host nas-1 \(SSH\) · Workspace: MediaNexus · Branch: feat\/strm · Path: \/home\/shay\/projects\/media-nexus/)
  assert.match(remote, new RegExp(`MC ${SESSION.slice(0, 8)} · pi · Orca — · from the remote agent`))
  assert.match(remote, /\[card\] Global \/ user · all projects — Host: Remote host nas-1/)
  assert.match(remote, /\[card\] Project shared \(all sessions\) · Magic Context — Host: Remote host nas-1/)
})

test('a remote read failure names the remote host and the error instead of drawing local data', async () => {
  const failed = await renderPanel({
    initial: {
      snapshot: {
        ok: false,
        error: 'Remote Magic Context data on ssh:nas-1 could not be read: remote terminal is gone',
        dbPath: '/home/shay/.local/share/cortexkit/magic-context/context.db',
        provenance: {
          host: 'ssh:nas-1',
          label: 'Remote host nas-1 (SSH)',
          hostShort: 'nas-1',
          workspaceName: 'MediaNexus',
          branch: 'feat/strm',
          path: '/home/shay/projects/media-nexus',
          project: null
        }
      }
    }
  })
  assert.match(failed, /context\.db could not be read — Remote Magic Context data on ssh:nas-1/)
  assert.match(failed, /Host: Remote host nas-1 \(SSH\) · Workspace: MediaNexus/)
  assert.doesNotMatch(failed, /Memories active/)
})

test('the renderer keeps Text inline and gives each machine-readable value its own line', () => {
  // A guard on the harness itself: if Text stopped being inline, the panel assertions above would
  // pass on text nobody would ever see in a real window.
  const tree = {
    type: 'Stack',
    props: {},
    children: [
      { type: 'Text', props: {}, children: ['session ', '01a25f8c', ' (', 'pi', ')'] },
      {
        type: 'Row',
        props: {},
        children: [
          { type: 'Text', props: {}, children: ['Label'] },
          { type: 'Text', props: {}, children: ['value'] }
        ]
      }
    ]
  }
  assert.equal(renderToText(tree), 'session 01a25f8c (pi)\nLabel  value')
})
