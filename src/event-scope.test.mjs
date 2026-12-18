// Which agent events belong to this panel. The event is broadcast to every panel whatever workspace
// it came from, and it names a session id — so accepting one blindly means showing whichever agent
// spoke last, which is the "newest conversation on the machine" bug wearing a different hat.
//
// The payloads here are copied from a real Orca 1.4.295 session: a folder workspace event, a git
// (identity:) workspace event, and one Orca could not tie to a workspace at all.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { agentEventScope } from './event-scope.mjs'

/** A folder workspace: the raw id IS the `folder:` form, so both fields agree. */
const folderEvent = {
  workspaceId: 'folder:c65ca09c-1111-2222-3333-444455556666',
  workspaceListId: 'folder:c65ca09c-1111-2222-3333-444455556666',
  paneKey: 'tab-1:leaf-1',
  terminalId: 'term-a',
  sessionId: '01a26a64-a373-7000-8000-000000000000'
}
const folderPanel = { workspaceId: 'folder:c65ca09c-1111-2222-3333-444455556666' }

/** A git workspace: the raw id embeds the path, the list id does not. */
const gitEvent = {
  workspaceId: '/home/shay/extensions/orca',
  workspaceListId: 'identity:repo-abc',
  paneKey: 'tab-2:leaf-3',
  terminalId: 'term-b',
  sessionId: '01a26a57-3e4b-7000-8000-000000000000'
}
const gitPanel = { workspaceId: 'identity:repo-abc' }

test('an event from another workspace is not mine', () => {
  assert.equal(agentEventScope(folderEvent, { workspaceId: 'folder:other-workspace' }), 'other')
  assert.equal(agentEventScope(gitEvent, { workspaceId: 'identity:repo-other' }), 'other')
})

test('`workspaceListId` is what the panel`s own id compares to, not the raw one', () => {
  // The bug this pins: a git workspace's raw id is a path, and a panel's id is `identity:<key>`.
  // Comparing the raw id would never match and would read as "not mine" on every event.
  assert.equal(agentEventScope(gitEvent, gitPanel), 'mine')
  // And the raw id alone is not evidence of a *different* workspace either.
  assert.notEqual(agentEventScope(gitEvent, gitPanel), 'other')
})

test('a folder workspace matches on either id, because they are the same string', () => {
  assert.equal(agentEventScope(folderEvent, folderPanel), 'mine')
  // Without the list id, the raw comparison still settles it for a folder workspace.
  const older = { ...folderEvent, workspaceListId: undefined }
  assert.equal(agentEventScope(older, folderPanel), 'mine')
  assert.equal(agentEventScope(older, { workspaceId: 'folder:elsewhere' }), 'other')
})

test('an identity-form panel with only a raw event id cannot be decided', () => {
  // An older host sends no `workspaceListId`; a path-bearing id can never equal `identity:<key>`.
  // Reading that as "not mine" would drop every event from a git workspace.
  const older = { ...gitEvent, workspaceListId: undefined }
  assert.equal(agentEventScope(older, gitPanel), 'unknown')
})

test('with no workspace on the event, the pane decides — and an empty pane list decides nothing', () => {
  const homeless = { ...folderEvent, workspaceId: null, workspaceListId: undefined }
  assert.equal(agentEventScope(homeless, { terminalIds: new Set(['term-a']) }), 'mine')
  assert.equal(agentEventScope(homeless, { terminalIds: new Set(['term-z']) }), 'other')
  // Empty terminals is not evidence: it is the state the borrowed-event bug came from.
  assert.equal(agentEventScope(homeless, { terminalIds: new Set() }), 'unknown')
  assert.equal(agentEventScope(homeless, {}), 'unknown')
})

test('nothing the panel knows means unknown, never "mine"', () => {
  assert.equal(agentEventScope({}, {}), 'unknown')
  assert.equal(agentEventScope({ sessionId: 'a-session' }, {}), 'unknown')
})
