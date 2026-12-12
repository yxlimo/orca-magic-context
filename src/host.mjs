// What Orca knows about the agent running right now. Magic Context's database holds sessions from
// every harness (pi, opencode, omp), so the harness alone can never say which row belongs to the
// panel in front of you; Orca's focused agent can, through its session id.
//
// The host answers `agents.list()` only when the plugin was granted `agent:read`, and an older host
// may not have the call at all. Both cases return null and the caller falls back to a recent
// session, so a missing grant degrades the selection instead of breaking the panel.

/** A state that means the agent is doing something now, so it outranks an idle sibling. */
const LIVE_STATES = new Set(['working', 'blocked', 'waiting'])

/**
 * The agent of the focused workspace, preferring one that is working over one that is done, then
 * the one that started last. `null` when the host cannot say.
 */
export async function focusedAgent(orca, { workspaceId = null } = {}) {
  let agents = []
  try {
    // A named workspace is the one the panel sits in; without one the host answers for whichever
    // workspace has focus, which is the same thing whenever the person is looking at that panel.
    const answer = await orca.agents?.list?.(workspaceId === null ? {} : { workspaceId })
    agents = Array.isArray(answer?.agents) ? answer.agents : []
  } catch {
    // Not granted, or a host too old for the call: not an error the panel should show.
    return null
  }
  const usable = agents.filter(
    (agent) => typeof agent?.sessionId === 'string' && agent.sessionId.length > 0
  )
  if (usable.length === 0) {
    return null
  }
  const live = usable.filter((agent) => LIVE_STATES.has(agent.state))
  const pool = live.length > 0 ? live : usable
  const newest = pool.reduce((best, agent) =>
    (agent.stateStartedAt ?? 0) > (best.stateStartedAt ?? 0) ? agent : best
  )
  return {
    sessionId: newest.sessionId,
    agent: typeof newest.agent === 'string' ? newest.agent : null,
    state: typeof newest.state === 'string' ? newest.state : null,
    title: typeof newest.title === 'string' ? newest.title : null
  }
}
