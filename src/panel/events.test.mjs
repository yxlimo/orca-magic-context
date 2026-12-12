// The panel follows the conversation and the project it sits in.
//
// These drive the shipping `panel.tsx` through the `orca` stand-in: a test emits the events Orca
// delivers and reads the requests the panel made. The bug this pins is that the panel used to read
// once when it mounted and then never again, so every number on it froze.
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

test('the panel subscribes to the workspace and the agent it is showing', async () => {
  const panel = await mount([])
  const events = panel.subscriptions.length
  assert.equal(events, 3, 'one plugin.on for pushes plus one per event')
})

test('moving to another project asks the worker for that project`s session', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  requests.length = 0

  await panel.emit('workspace.changed', {
    workspaceId: 'ws-b',
    branch: 'main',
    displayName: 'project-b',
    terminals: []
  })
  await panel.settle()

  assert.deepEqual(requests, [{ name: 'mc.refresh', input: { workspaceId: 'ws-b' } }])
})

test('the same workspace twice does not read twice', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  await panel.emit('workspace.changed', { workspaceId: 'ws-a', branch: 'main', displayName: 'a', terminals: [] })
  await panel.settle()
  requests.length = 0

  await panel.emit('workspace.changed', { workspaceId: 'ws-a', branch: 'main', displayName: 'a', terminals: [] })
  await panel.settle()

  assert.deepEqual(requests, [])
})

test('an agent changing state makes the panel read again', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  await panel.emit('workspace.changed', { workspaceId: 'ws-a', branch: 'main', displayName: 'a', terminals: [] })
  await panel.settle()
  requests.length = 0

  await panel.emit('agent.status.changed', { workspaceId: 'ws-a', paneKey: 'p', state: 'working', receivedAt: 1 })
  await panel.settle()

  assert.deepEqual(requests, [{ name: 'mc.refresh', input: { workspaceId: 'ws-a' } }])
})

test('a burst of agent events collapses into one read, and keeps the workspace', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  requests.length = 0

  // No workspace event yet: the agent event is the first thing that names one.
  for (const state of ['working', 'working', 'done']) {
    await panel.emit('agent.status.changed', { workspaceId: 'ws-c', paneKey: 'p', state, receivedAt: 1 })
  }
  await panel.settle()

  assert.equal(requests.length, 1, 'three events must not mean three reads')
  assert.deepEqual(requests[0], { name: 'mc.refresh', input: { workspaceId: 'ws-c' } })
})

test('the first read names no workspace, so the worker answers for the focused one', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()

  assert.deepEqual(requests[0], { name: 'mc.snapshot', input: {} })
})
