// Which session the panel is looking at: Orca's agent when the host can name one, and nothing when it
// cannot. `agents.list` is a host *method* — the worker reaches it through `orca.host.call` — so the
// caller passes its `call`, and every failure has to degrade instead of throwing. An answer about
// another workspace's panes must not be shown as this panel's.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { focusedAgent } from './host.mjs'

const agent = (overrides) => ({ terminalId: 't1', title: null, agent: 'pi', ...overrides })

/** A host that answers `agents.list` with these agents, recording what it was asked. */
const listing = (agents, asked = []) => async (method, params) => {
  asked.push({ method, params })
  return { agents }
}

test('the working agent wins over a finished sibling', async () => {
  const call = listing([
    agent({ sessionId: 'done-session', state: 'done', stateStartedAt: 300 }),
    agent({ sessionId: 'working-session', state: 'working', stateStartedAt: 100 })
  ])
  assert.equal((await focusedAgent(call)).agent.sessionId, 'working-session')
})

test('among agents in the same state, the one that started last wins', async () => {
  const call = listing([
    agent({ sessionId: 'older', state: 'done', stateStartedAt: 100 }),
    agent({ sessionId: 'newer', state: 'done', stateStartedAt: 200 })
  ])
  assert.equal((await focusedAgent(call)).agent.sessionId, 'newer')
})

test('the agent kind is reported so the panel can name it', async () => {
  const call = listing([
    agent({ sessionId: 'oc-1', agent: 'opencode', state: 'waiting', title: 'magic-context' })
  ])
  assert.deepEqual((await focusedAgent(call)).agent, {
    sessionId: 'oc-1',
    agent: 'opencode',
    state: 'waiting',
    title: 'magic-context'
  })
})

test('agents without a session id are skipped: nothing to look up', async () => {
  const call = listing([
    agent({ sessionId: null, state: 'working', stateStartedAt: 500 }),
    agent({ sessionId: 'only-real', state: 'done', stateStartedAt: 100 })
  ])
  assert.equal((await focusedAgent(call)).agent.sessionId, 'only-real')
})

test('a method this Orca cannot answer is "no agent", with the reason on the diagnostics', async () => {
  // The shape the worker has: the host answered nothing (it logged why itself).
  const answer = await focusedAgent(async () => undefined)
  assert.equal(answer.agent, null)
  assert.deepEqual(answer.diagnostics, {
    rows: 0,
    withSession: 0,
    matched: 0,
    error: 'agents.list did not answer'
  })
})

test('an empty answer and an empty workspace both read as "no agent"', async () => {
  assert.equal((await focusedAgent(listing([]))).agent, null)
  const missing = await focusedAgent(async () => ({ agents: null }))
  assert.equal(missing.agent, null)
  assert.deepEqual(missing.diagnostics, { rows: 0, withSession: 0, matched: 0 })
})

test('`agents.list` is asked by name, never read off the orca object', async () => {
  // The bug this pins: the real worker `orca` has no `agents` member at all, so `orca.agents?.list?.()`
  // was undefined and the fallback never ran. The method name has to travel through `call`.
  const asked = []
  await focusedAgent(listing([], asked), { workspaceId: 'ws-1' })
  assert.deepEqual(asked, [{ method: 'agents.list', params: { workspaceId: 'ws-1' } }])
})

test('the answer is refused when none of its panes is one of the panel`s terminals', async () => {
  // Orca answers for the focused workspace. A panel in another workspace must not borrow it.
  const call = listing([agent({ sessionId: 'other-workspace', terminalId: 't-elsewhere' })])
  const answer = await focusedAgent(call, { terminalIds: new Set(['t-mine']) })
  assert.equal(answer.agent, null)
  assert.deepEqual(answer.diagnostics, { rows: 1, withSession: 1, matched: 0 })
})

test('a pane of the panel`s own workspace is the answer', async () => {
  const call = listing([
    agent({ sessionId: 'theirs', terminalId: 't-elsewhere' }),
    agent({ sessionId: 'mine', terminalId: 't-mine' })
  ])
  const answer = await focusedAgent(call, { terminalIds: new Set(['t-mine']) })
  assert.equal(answer.agent.sessionId, 'mine')
  assert.deepEqual(answer.diagnostics, { rows: 2, withSession: 2, matched: 1 })
})

test('a workspace id is passed through to the host when the panel names one', async () => {
  const asked = []
  const call = listing([], asked)
  await focusedAgent(call, { workspaceId: 'ws-1' })
  await focusedAgent(call)
  assert.deepEqual(
    asked.map((entry) => entry.params),
    [{ workspaceId: 'ws-1' }, {}]
  )
})
