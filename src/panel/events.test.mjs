// The panel follows the conversation and the project it sits in.
//
// These drive the shipping `panel.mjs` through the `orca` stand-in: a test emits the events Orca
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

function mount(requests = [], answerFor = () => ANSWER) {
  return mountPanel({
    requestHandler: (name, input) => {
      requests.push({ name, input })
      return typeof answerFor === 'function' ? answerFor(name, input) : answerFor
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
    { name: 'mc.refresh', input: { workspaceId: null, terminalIds: ['t-1', 't-2'], sessionId: null, branch: 'main', displayName: 'project' } }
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
    { name: 'mc.refresh', input: { workspaceId: 'folder:work', terminalIds: ['t-1'], sessionId: null, branch: 'main', displayName: 'project' } }
  ])
})

test('a workspace report refreshes even when its rendered context looks the same', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  await panel.emit('workspace.changed', { context: workspace(['t-1']) })
  await panel.settle()
  requests.length = 0

  await panel.emit('workspace.changed', { context: workspace(['t-1']) })
  await panel.settle()

  // Two projects can both arrive as the same path-free-less shape; suppressing the second report
  // would leave the panel on the old project forever.
  assert.deepEqual(requests, [
    { name: 'mc.refresh', input: { workspaceId: null, terminalIds: ['t-1'], sessionId: null, branch: 'main', displayName: 'project' } }
  ])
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
    // `orcaSessionId: null` because `pane-1` is not a chat pane key, so Orca said no conversation id.
    { name: 'mc.refresh', input: { workspaceId: null, terminalIds: ['t-1'], sessionId: '01a11101-c', orcaSessionId: null, branch: 'main', displayName: 'project' } }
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

test('a remote workspace with no local terminals still knows itself and never forwards another workspace session', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  // MediaNexus on nas-1 arrives with its raw id stripped and no terminals this machine lists.
  await panel.emit('workspace.changed', { context: workspace([]) })
  await panel.settle()
  requests.length = 0

  await panel.emit(
    'agent.status.changed',
    agentEvent({
      workspaceListId: 'folder:research',
      workspaceId: 'folder:research',
      terminalId: 't-research',
      sessionId: 'active-research-session'
    })
  )
  await panel.settle()

  // The scope is unknown (the panel cannot name its own workspace), but the panel did report one,
  // so the event's session is not forwarded: the worker keeps the remote workspace unknown.
  assert.deepEqual(requests, [
    { name: 'mc.refresh', input: { workspaceId: null, terminalIds: [], sessionId: null, orcaSessionId: null, branch: 'main', displayName: 'project' } }
  ])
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
  assert.deepEqual(requests[0], {
    name: 'mc.refresh',
    input: { sessionId: '01a11101-c', orcaSessionId: null }
  })
})

test('an event whose `workspaceListId` is another workspace is dropped, whatever the pane says', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  // The panel is in `folder:c65c…` and knows its own id — this is the observed case: another
  // workspace's agent answered ten seconds later and the panel showed that session's numbers.
  await panel.emit('workspace.changed', { context: workspace(['t-1'], 'folder:c65ca09c-mine') })
  await panel.settle()
  requests.length = 0

  await panel.emit(
    'agent.status.changed',
    agentEvent({
      workspaceId: 'folder:c7167772-theirs',
      workspaceListId: 'folder:c7167772-theirs',
      // A pane id this panel has never heard of, and empty terminals is exactly how the bug looked.
      terminalId: undefined,
      sessionId: '01a26a57-3e4b-727c-805b-cac56780cf2c'
    })
  )
  await panel.settle()

  assert.deepEqual(requests, [], 'another workspace`s event must not reach the worker at all')
})

test('an identified workspace that cannot be compared drops the session, not the refresh', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  // A git workspace: Orca gives the panel `identity:<key>`, and this event carries no
  // `workspaceListId`, so the raw id (a path) cannot be compared with it.
  await panel.emit('workspace.changed', { context: workspace([], 'identity:repo-abc') })
  await panel.settle()
  requests.length = 0

  await panel.emit(
    'agent.status.changed',
    agentEvent({
      workspaceId: '/home/shay/other',
      workspaceListId: undefined,
      terminalId: undefined,
      sessionId: 'someone-elses-session'
    })
  )
  await panel.settle()

  assert.deepEqual(requests, [
    {
      name: 'mc.refresh',
      input: { workspaceId: 'identity:repo-abc', terminalIds: [], sessionId: null, orcaSessionId: null, branch: 'main', displayName: 'project' }
    }
  ])
})

test('a workspace move forgets the session that belonged to the old one', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  await panel.emit('workspace.changed', { context: workspace([], 'folder:one') })
  await panel.settle()
  await panel.emit(
    'agent.status.changed',
    agentEvent({ workspaceListId: 'folder:one', workspaceId: 'folder:one', sessionId: 'session-one' })
  )
  await panel.settle()
  requests.length = 0

  await panel.emit('workspace.changed', { context: workspace([], 'folder:two') })
  await panel.settle()

  assert.deepEqual(requests, [
    { name: 'mc.refresh', input: { workspaceId: 'folder:two', terminalIds: [], sessionId: null, branch: 'main', displayName: 'project' } }
  ])
})

test('the first read names nothing, so the worker answers for the focused workspace', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()

  assert.deepEqual(requests[0], { name: 'mc.snapshot', input: {} })
})

// Orca's own conversation id exists in one place only: the `paneKey` of an agent event, shaped
// `structured-agent-session-<sessionId>:<leaf>`. The panel passes it down so it can be shown beside
// Magic Context's id — the two look alike and a person cannot tell which is which without labels.
const CHAT_SESSION = '2d3f7393-7385-4ed4-978d-493e18681605'
const CHAT_PANE_KEY = `structured-agent-session-${CHAT_SESSION}:1257a0f8-a9f6-440a-a731-db3e9f84ddd5`

test('a chat pane carries Orca`s own session id down with the agent event', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  await panel.emit('workspace.changed', { context: workspace(['t-1']) })
  await panel.settle()
  requests.length = 0

  await panel.emit(
    'agent.status.changed',
    agentEvent({ terminalId: 't-1', sessionId: '01a11101-c', paneKey: CHAT_PANE_KEY })
  )
  await panel.settle()

  assert.deepEqual(requests, [
    {
      name: 'mc.refresh',
      input: { workspaceId: null, terminalIds: ['t-1'], sessionId: '01a11101-c', orcaSessionId: CHAT_SESSION, branch: 'main', displayName: 'project' }
    }
  ])
})

test('another workspace`s chat pane does not donate its Orca id to this panel', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  await panel.emit('workspace.changed', { context: workspace(['t-1'], 'folder:mine') })
  await panel.settle()
  requests.length = 0

  // Same shape as an event this panel would accept, but addressed to a different workspace.
  await panel.emit(
    'agent.status.changed',
    agentEvent({
      workspaceListId: 'folder:theirs',
      workspaceId: 'folder:theirs',
      terminalId: 't-1',
      sessionId: '01a11101-c',
      paneKey: CHAT_PANE_KEY
    })
  )
  await panel.settle()

  assert.deepEqual(requests, [], 'no refresh, so certainly no Orca id from another workspace')
})

test('a snapshot saying the worker followed focus resets the panel workspace hint', async () => {
  const requests = []
  const panel = await mount(requests)
  await panel.settle()
  await panel.emit('workspace.changed', { context: workspace(['t-old'], 'folder:old') })
  await panel.settle()
  requests.length = 0

  // The worker noticed on its own that focus moved while this panel still held `folder:old`.
  await panel.emit('mc.snapshot', {
    ...ANSWER,
    workspaceReset: { fromWorkspaceId: 'folder:old', terminalIds: ['t-new'] }
  })
  await panel.settle()
  await panel.emit(
    'agent.status.changed',
    agentEvent({
      workspaceListId: 'folder:new',
      workspaceId: 'folder:new',
      terminalId: 't-new',
      sessionId: 'new-session'
    })
  )
  await panel.settle()

  assert.deepEqual(requests, [
    {
      name: 'mc.refresh',
      input: { workspaceId: null, terminalIds: ['t-new'], sessionId: 'new-session', orcaSessionId: null, branch: null, displayName: null }
    }
  ])
})
