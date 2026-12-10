// Which session the panel is looking at: Orca's focused agent when the host can name one, and a
// recent session when it cannot. The host call is optional, so every failure has to degrade rather
// than throw.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { focusedAgent } from './host.mjs'

const agent = (overrides) => ({ terminalId: 't1', title: null, agent: 'pi', ...overrides })

test('the working agent wins over a finished sibling', async () => {
  const orca = {
    agents: {
      list: async () => ({
        agents: [
          agent({ sessionId: 'done-session', state: 'done', stateStartedAt: 300 }),
          agent({ sessionId: 'working-session', state: 'working', stateStartedAt: 100 })
        ]
      })
    }
  }
  assert.equal((await focusedAgent(orca)).sessionId, 'working-session')
})

test('among agents in the same state, the one that started last wins', async () => {
  const orca = {
    agents: {
      list: async () => ({
        agents: [
          agent({ sessionId: 'older', state: 'done', stateStartedAt: 100 }),
          agent({ sessionId: 'newer', state: 'done', stateStartedAt: 200 })
        ]
      })
    }
  }
  assert.equal((await focusedAgent(orca)).sessionId, 'newer')
})

test('the agent kind is reported so the panel can name it', async () => {
  const orca = {
    agents: {
      list: async () => ({
        agents: [
          agent({
            sessionId: 'oc-1',
            agent: 'opencode',
            state: 'waiting',
            title: 'magic-context'
          })
        ]
      })
    }
  }
  assert.deepEqual(await focusedAgent(orca), {
    sessionId: 'oc-1',
    agent: 'opencode',
    state: 'waiting',
    title: 'magic-context'
  })
})

test('agents without a session id are skipped: nothing to look up', async () => {
  const orca = {
    agents: {
      list: async () => ({
        agents: [
          agent({ sessionId: null, state: 'working', stateStartedAt: 500 }),
          agent({ sessionId: 'only-real', state: 'done', stateStartedAt: 100 })
        ]
      })
    }
  }
  assert.equal((await focusedAgent(orca)).sessionId, 'only-real')
})

test('a refused call, a missing call and an empty workspace all read as "no agent"', async () => {
  assert.equal(await focusedAgent({}), null)
  assert.equal(await focusedAgent({ agents: {} }), null)
  assert.equal(await focusedAgent({ agents: { list: async () => ({ agents: [] }) } }), null)
  assert.equal(
    await focusedAgent({
      agents: {
        list: async () => {
          throw new Error('capability agent:read was not granted')
        }
      }
    }),
    null
  )
  assert.equal(await focusedAgent(undefined), null)
})
