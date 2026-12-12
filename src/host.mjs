// What Orca knows about the agent running right now. Magic Context's database holds sessions from
// every harness (pi, opencode, omp), so the harness alone can never say which row belongs to the
// panel in front of you; Orca's agent can, through its own session id.
//
// Two ways in, because neither is available everywhere:
//
// 1. `agent.status.changed` events carry the agent's `sessionId` directly. The panel hears them and
//    hands the id down, which is both exact and per-workspace: the event names the pane it happened in.
// 2. `agents.list()` (needs `agent:read`) answers for one workspace, with a `sessionId` per agent —
//    but only when Orca itself tracks that pane's provider session, which it learns from its agent
//    hooks. A pane started by hand may be listed with no session id at all.
//
// Both return null when the host cannot say. There is no fallback to "the newest session": a missing
// grant or an untracked pane means the panel has no session to describe, and it says so.
//
// `agents.list` is a host *method*, not a member of the worker's `orca` object — the worker reaches
// every host call through `orca.host.call(name, params)`. So this takes the caller's `call` rather
// than the `orca` object: reaching for `orca.agents` finds nothing and never worked.

/** A state that means the agent is doing something now, so it outranks an idle sibling. */
const LIVE_STATES = new Set(['working', 'blocked', 'waiting'])

/**
 * The agent of one workspace, preferring one that is working over one that is done, then the one
 * that started last. `null` when the host cannot say.
 *
 * `terminalIds` is what the panel's own workspace lists: when it is known, an answer about some other
 * workspace's agents is refused rather than shown, because a panel may hear agent events from any
 * workspace. The diagnostics come back with the answer so the worker can log why it chose nothing.
 */
export async function focusedAgent(call, { workspaceId = null, terminalIds = null } = {}) {
  // A named workspace is the one the panel sits in; without one the host answers for whichever
  // workspace has focus, which is the same thing whenever the person is looking at that panel.
  const answer = await call('agents.list', workspaceId === null ? {} : { workspaceId })
  const agents = Array.isArray(answer?.agents) ? answer.agents : []
  if (answer === undefined) {
    // The caller's `call` already logged why (no such method, not granted, or it threw): the panel
    // still works from the agent events, so this only changes the diagnostic line.
    return { agent: null, diagnostics: { rows: 0, withSession: 0, matched: 0, error: 'agents.list did not answer' } }
  }
  const usable = agents.filter(
    (agent) => typeof agent?.sessionId === 'string' && agent.sessionId.length > 0
  )
  const own =
    terminalIds === null || terminalIds.size === 0
      ? usable
      : usable.filter((agent) => terminalIds.has(agent.terminalId))
  const diagnostics = {
    rows: agents.length,
    withSession: usable.length,
    matched: own.length
  }
  if (own.length === 0) {
    return { agent: null, diagnostics }
  }
  const live = own.filter((agent) => LIVE_STATES.has(agent.state))
  const pool = live.length > 0 ? live : own
  const newest = pool.reduce((best, agent) =>
    (agent.stateStartedAt ?? 0) > (best.stateStartedAt ?? 0) ? agent : best
  )
  return {
    agent: {
      sessionId: newest.sessionId,
      agent: typeof newest.agent === 'string' ? newest.agent : null,
      state: typeof newest.state === 'string' ? newest.state : null,
      title: typeof newest.title === 'string' ? newest.title : null
    },
    diagnostics
  }
}
