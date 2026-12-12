// Whether an `agent.status.changed` event is about the agent this panel is showing.
//
// The event is broadcast to every panel, whichever workspace it came from, and it names the agent's
// own session — a panel that accepted any of them would display whichever agent spoke last, which is
// exactly the "newest conversation on the machine" mistake in another costume. The payload carries
// two comparable ids, and they are not interchangeable:
//
// - `workspaceListId` is what `workspace.list` gives that workspace, and it is the *same* string a
//   frame gets as `context.workspaceId` on `workspace.changed`: both come from
//   `pluginListedWorkspaceId`, so comparing them is exact, for git workspaces (`identity:…`) and
//   folder workspaces (`folder:…`) alike. Orca added it in host API 1.7.
// - `workspaceId` is the raw workspace id, which embeds the workspace's path, and frames don't get it
//   in `workspace.changed` at all. For a folder workspace the raw id happens to be `folder:…` too, so
//   comparing this one *looks* right there and is wrong for git workspaces.
// - `terminalId` names the pane, when Orca lists that terminal. It is a check on the same claim, and
//   the only one left on hosts too old for `workspaceListId`.
//
// The answer is three-valued on purpose. "Not mine" is a verdict and the event is dropped; "unknown"
// means the host did not say, and the caller must not treat it as "mine" either — it asks for a
// refresh without a session hint, so the worker answers from `agents.list` for this workspace.

/** @typedef {'mine' | 'other' | 'unknown'} ScopeVerdict */

const text = (value) => (typeof value === 'string' && value !== '' ? value : null)

/**
 * Which workspace an `agent.status.changed` event came from, as far as the panel can tell.
 *
 * `terminalIds` is this panel's own workspace's pane list (from `workspace.changed`); `workspaceId`
 * is that workspace, in the path-free form frames are given.
 */
export function agentEventScope(event, { workspaceId = null, terminalIds = null } = {}) {
  const mine = text(workspaceId)
  const listed = text(event?.workspaceListId)
  const raw = text(event?.workspaceId)

  // 1. The id both sides agree on. This is the only comparison that is exact for every workspace kind.
  if (mine !== null && listed !== null) {
    return mine === listed ? 'mine' : 'other'
  }

  // 2. Without it, the raw id is comparable only when the panel's own id is not the `identity:` form:
  //    a path-bearing id can never equal `identity:<key>`, and treating that as "not mine" would drop
  //    every event from a git workspace on an older host.
  if (mine !== null && raw !== null) {
    if (mine === raw) {
      return 'mine'
    }
    return mine.startsWith('identity:') ? 'unknown' : 'other'
  }

  // 3. The pane. `terminalIds` empty is not evidence of anything: that is the state this bug came from.
  const terminal = text(event?.terminalId)
  const panes = terminalIds instanceof Set ? terminalIds : new Set(Array.isArray(terminalIds) ? terminalIds : [])
  if (panes.size > 0 && terminal !== null) {
    return panes.has(terminal) ? 'mine' : 'other'
  }

  // 4. An event Orca could not tie to a workspace at all (`workspaceId: null`) says nothing.
  return 'unknown'
}
