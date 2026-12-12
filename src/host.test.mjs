// Which session the panel is looking at: Orca's agent when the host can name one, and a recent
// session when it cannot. The host call is optional, so every failure has to degrade rather than
// throw — and an answer about another workspace's panes must not be shown as this panel's.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { focusedAgent } from './host.mjs'

const agent = (overrides) => ({ terminalId: 't1', title: null, agent: 'pi', ...overrides })

const listing = (agents) => ({ agents: { list: async () => ({ agents }) } })

test('the working agent wins over a finished sibling', async () => {
  const orca = listing([
    agent({ sessionId: 'done-session', state: 'done', stateStartedAt: 300 }),
    agent({ sessionId: 'working-session', state: 'working', stateStartedAt: 100 })
  ])
  assert.equal((await focusedAgent(orca)).agent.sessionId, 'working-session')
})

test('among agents in the same state, the one that started last wins', async () => {
  const orca = listing([
    agent({ sessionId: 'older', state: 'done', stateStartedAt: 100 }),
    agent({ sessionId: 'newer', state: 'done', stateStartedAt: 200 })
  ])
  assert.equal((await focusedAgent(orca)).agent.sessionId, 'newer')
})

test('the agent kind is reported so the panel can name it', async () => {
  const orca = listing([
    agent({ sessionId: 'oc-1', agent: 'opencode', state: 'waiting', title: 'magic-context' })
  ])
  assert.deepEqual((await focusedAgent(orca)).agent, {
    sessionId: 'oc-1',
    agent: 'opencode',
    state: 'waiting',
    title: 'magic-context'
  })
})

test('agents without a session id are skipped: nothing to look up', async () => {
  const orca = listing([
    agent({ sessionId: null, state: 'working', stateStartedAt: 500 }),
    agent({ sessionId: 'only-real', state: 'done', stateStartedAt: 100 })
  ])
  assert.equal((await focusedAgent(orca)).agent.sessionId, 'only-real')
})

test('a denied call is reported, so a silent panel has a cause in the log', async () => {
  const orca = {
    agents: {
      list: async () => {
        throw new Error('plugin does not have the "agent:read" capability')
      }
    }
  }
  assert.deepEqual(await focusedAgent(orca), {
    agent: null,
    diagnostics: { rows: 0, withSession: 0, matched: 0, error: 'agents.list refused' }
  })
})

test('no host, no call and an empty workspace all read as "no agent"', async () => {
  for (const orca of [undefined, {}, { agents: {} }, listing([])]) {
    assert.equal((await focusedAgent(orca)).agent, null)
  }
})

test('the answer is refused when none of its panes is one of the panel`s terminals', async () => {
  // Orca answers for the focused workspace. A panel in another workspace must not borrow it.
  const orca = listing([agent({ sessionId: 'other-workspace', terminalId: 't-elsewhere' })])
  const answer = await focusedAgent(orca, { terminalIds: new Set(['t-mine']) })
  assert.equal(answer.agent, null)
  assert.deepEqual(answer.diagnostics, { rows: 1, withSession: 1, matched: 0 })
})

test('a pane of the panel`s own workspace is the answer', async () => {
  const orca = listing([
    agent({ sessionId: 'theirs', terminalId: 't-elsewhere' }),
    agent({ sessionId: 'mine', terminalId: 't-mine' })
  ])
  const answer = await focusedAgent(orca, { terminalIds: new Set(['t-mine']) })
  assert.equal(answer.agent.sessionId, 'mine')
  assert.deepEqual(answer.diagnostics, { rows: 2, withSession: 2, matched: 1 })
})

test('a workspace id is passed through to the host when the panel names one', async () => {
  const asked = []
  const orca = {
    agents: {
      list: async (params) => {
        asked.push(params)
        return { agents: [] }
      }
    }
  }
  await focusedAgent(orca, { workspaceId: 'ws-1' })
  await focusedAgent(orca)
  assert.deepEqual(asked, [{ workspaceId: 'ws-1' }, {}])
})
