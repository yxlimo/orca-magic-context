// The panel follows the conversation and the project it sits in.
//
// These drive the shipping `panel.tsx` through the `orca` stand-in: a test emits the events Orca
// delivers and reads the requests the panel made, using Orca's real payload shapes. Both shapes
// matter — `workspace.changed` is `{ context }` with the raw workspace id stripped (it encodes the
// path), and `agent.status.changed` carries the agent's own `sessionId`. A panel written against
// guessed shapes reads nothing, shows one session forever, and looks like it is "not following".
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { mountPanel } from './render.mjs'

/** A worker answer good enough to render, so `load` does not throw. */
const ANSWER = {
  ok: true,
  dbPath: '/tmp/context.db',
  errors: [],
  generatedAt: 1,
  statusLine: 'mc: 1K (1%) · idle',
  tone: 'neutral',
  tooltip: 'Magic Context',
  session: null,
  view: null
}

function mount(requests = []) {
  return mountPanel({
    requestHandler: (name, input) => {
      requests.push({ name, input })
      return ANSWER
    }
  })
}

const workspace = (terminals, workspaceId) => ({
  workspaceId,
  branch: 'main',
  displayName: 'project',
  terminals: terminals.map((id) => ({ id }))
})

const agentEvent = (overrides) => ({
  workspaceId: null,
  workspaceListId: null,
  paneKey: 'pane-1',
  state: 'working',
  receivedAt: 1,
  ...overrides
})

test('the panel subscribes to the workspace it is in, the agents in it, and the worker`s pushes', async () => {
  const panel = await mount([])
  assert.equal(panel.subscriptions.length, 3)
})

test('the workspace it is in arrives at once, as `{ context }` with terminals but no raw id', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  requests.length = 0

  await panel.emit('workspace.changed', { context: workspace(['t-1', 't-2']) })
  await panel.settle()

  assert.deepEqual(requests, [
    { name: 'mc.refresh', input: { terminalIds: ['t-1', 't-2'] } }
  ])
})

test('a workspace that does keep its id passes it on', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  requests.length = 0

  // `identity:` and `folder:` workspaces are path-free, so Orca does not strip their id.
  await panel.emit('workspace.changed', { context: workspace(['t-1'], 'folder:work') })
  await panel.settle()

  assert.deepEqual(requests, [
    { name: 'mc.refresh', input: { workspaceId: 'folder:work', terminalIds: ['t-1'] } }
  ])
})

test('the same workspace twice does not read twice', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  await panel.emit('workspace.changed', { context: workspace(['t-1']) })
  await panel.settle()
  requests.length = 0

  await panel.emit('workspace.changed', { context: workspace(['t-1']) })
  await panel.settle()

  assert.deepEqual(requests, [])
})

test('an agent step in this workspace sends its session id down', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  await panel.emit('workspace.changed', { context: workspace(['t-1']) })
  await panel.settle()
  requests.length = 0

  await panel.emit('agent.status.changed', agentEvent({ terminalId: 't-1', sessionId: '01a11101-c' }))
  await panel.settle()

  assert.deepEqual(requests, [
    { name: 'mc.refresh', input: { terminalIds: ['t-1'], sessionId: '01a11101-c' } }
  ])
})

test('an agent step in another workspace is ignored, not borrowed', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  await panel.emit('workspace.changed', { context: workspace(['t-1']) })
  await panel.settle()
  requests.length = 0

  // Orca delivers agent events for every workspace's panes to a subscribed panel.
  await panel.emit('agent.status.changed', agentEvent({ terminalId: 't-elsewhere', sessionId: 'theirs' }))
  await panel.settle()

  assert.deepEqual(requests, [])
})

test('a burst of agent events collapses into one read that still carries the session id', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  requests.length = 0

  for (const state of ['working', 'working', 'done']) {
    await panel.emit('agent.status.changed', agentEvent({ state, sessionId: '01a11101-c' }))
  }
  await panel.settle()

  assert.equal(requests.length, 1, 'three events must not mean three reads')
  assert.deepEqual(requests[0], { name: 'mc.refresh', input: { sessionId: '01a11101-c' } })
})

test('the first read names nothing, so the worker answers for the focused workspace', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()

  assert.deepEqual(requests[0], { name: 'mc.snapshot', input: {} })
})
