// The plugin's own worker. It is the only part that touches Magic Context's database: it polls,
// turns each read into a snapshot, pushes that to every open panel and keeps the status bar item
// current. It stops polling entirely when the status bar item is off and no panel is open.
//
// This process runs on whichever machine runs Orca's plugin host — the Orca *server*, not the client
// window that draws the panel. So `dbPath`, the agent list it asks about and the database it reads
// are all that host's. With a remote environment (`orca --environment`), the panel is remote and
// this worker is not: nothing here should assume it shares a filesystem with the panel.
//
// Everything it decides is logged through `orca.log` (readable with `orca plugin logs <key>`),
// because a panel that fails to load shows one sentence and nothing else.

import { tmpdir } from 'node:os'
import { posix, win32 } from 'node:path'
import { focusedAgent } from '../src/host.mjs'
import { sessionIdsFor } from '../src/host-session.mjs'
import { projectIdentityForDirectory } from '../src/mc/identity.mjs'
import {
  PROJECT_SESSION_LIMIT,
  PROJECT_WINDOW_DAYS,
  projectPathForSession,
  readGlobalStatus,
  readProject,
  readProjectStatus,
  readStatus,
  resolveDbPath
} from '../src/mc/read.mjs'
import { assembleRemotePanel, queryParams } from '../src/mc/query.mjs'
import { createRemoteReader } from '../src/remote/session.mjs'
import { createRemoteSessionTitleLookup } from '../src/remote/session-titles.mjs'
import { createRemoteWorkspaceLookup } from '../src/remote/workspace-lookup.mjs'
import { readSettings, SETTING_DEFAULTS } from '../src/settings.mjs'
import { buildSessionDetail, buildSessions, buildSnapshot } from '../src/mc/snapshot.mjs'
import { readMcVersion } from '../src/mc/source.mjs'
import { resolveSessionTitles, titleCounts } from '../src/session-titles.mjs'

/** The status bar item this worker updates; it matches `contributes.statusBarItems[0].id`. */
const STATUS_BAR_ID = 'context'
/** Orca's own limits for the fields `statusBar.update` carries; a longer patch is rejected whole. */
const STATUS_BAR_TEXT_MAX = 64
const STATUS_BAR_TOOLTIP_MAX = 256

/** A value that fits Orca's limit, with the tail marked as cut rather than dropped in silence. */
const clip = (value, max) => {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
/** A snapshot older than this is re-read when a panel asks, so opening a panel never shows stale data. */
const STALE_MS = 2000

/** State lives here so `deactivate`, a named export Orca calls, can reach it. */
let teardown = null

/** @type {import('orca/worker').Activate} */
export default async function activate(orca, options = {}) {
  /** Open panel ids, each removed when Orca aborts its request signal (the panel closed). */
  const panels = new Set()
  let snapshot = null
  let timer = null
  let readQueue = Promise.resolve()
  let statusBarVisible = null
  let settings = { ...SETTING_DEFAULTS }
  let settingsLine = null
  /**
   * What the panel knows about itself, sent with each of its requests. The panel is the only side
   * that hears `agent.status.changed`, and that event carries the agent's own session id, so the
   * panel is where an exact answer comes from. `workspaceId` is usually absent — Orca strips the raw
   * workspace id from what frames see — so the terminal list is the usable half: it names the panes
   * of the panel's own workspace and lets `agents.list` answers be checked against them.
   */
  let hint = {
    workspaceId: null,
    sessionId: null,
    terminalIds: null,
    orcaSessionId: null,
    branch: null,
    displayName: null
  }
  /**
   * The focused workspace id `workspace.readContext` reported on the last read. Comparing it with the
   * next answer is what lets this worker notice a project switch even when `workspace.changed` never
   * reached the panel or arrived with the raw workspace id stripped.
   */
  let followedWorkspaceId = null
  /** What the last `agents.list` answer looked like, logged once so a wrong session is traceable. */
  let agentLine = null
  /** `undefined` until the first read, so the startup read reports whether the database is there. */
  let lastErrorLine = undefined
  let disposed = false
  /** The remote host the last read used, so opening a session fold reads that host too. */
  let lastRemote = null
  /** The Magic Context log path and command for the workspace on screen, for `mc.openLog`. */
  let lastLog = null
  /** Read failures already logged, so a poll every 5 s does not repeat the same line. */
  const loggedFailures = new Set()

  const log = (message) => {
    try {
      orca.log?.(message)
    } catch {
      // A missing logger never changes what the panel shows.
    }
  }

  /** The remote reader: one terminal per remote host, speaking the read plan in `mc/query.mjs`. */
  const remote = options.remote ?? createRemoteReader({ log })
  /** Resolves a workspace the plugin host's local `workspace.list` does not carry (a paired environment). */
  const workspaceLookup = options.workspaceLookup ?? createRemoteWorkspaceLookup({ log })
  /** Titles for a remote workspace's sessions come from the remote Orca CLI, never this computer's history. */
  const remoteTitles = options.remoteTitles ?? createRemoteSessionTitleLookup({ log })
  let lookupTrouble = null
  let remoteTitlesTrouble = null
  /**
   * One host method call. The worker's `orca` has no `statusBar` or `agents` member — the whole host
   * surface is reached through `orca.host.call(name, params)`, and `has` says whether this Orca
   * implements a method for workers. Calling a member that does not exist is silent (optional
   * chaining short-circuits, a missing method throws into a `catch`), which is how the status bar
   * stayed on its manifest text and `agents.list` never ran at all.
   */
  /**
   * Host-call trouble, one line per method per state.
   *
   * A failing host method is retried on every poll, and each retry would otherwise write the same
   * line: a panel pointed at a workspace this Orca cannot resolve (`agents.list` answers
   * `selector_not_found`) produced 12 identical lines a minute, which buries everything else. The
   * line is written when the trouble starts and again only when it changes or clears.
   */
  const hostTrouble = new Map()
  const logHostTrouble = (key, message) => {
    if (hostTrouble.get(key) === message) {
      return
    }
    hostTrouble.set(key, message)
    log(message)
  }
  const logHostRecovered = (key, method) => {
    if (!hostTrouble.delete(key)) {
      return
    }
    // The scope belongs in the line: when one question about a method fails and the other answers, an
    // unqualified "answers again" would contradict the "failed" line right above it.
    log(`mc: ${method} answers again${key === method ? '' : ` (${key.slice(method.length + 1)})`}`)
  }

  /**
   * One host method call, scoped by `scope` when the same method is asked more than once per read.
   *
   * `agents.list` is asked twice — about this panel's workspace and about the focused one — and one of
   * those can fail while the other answers. With a per-method state that pair would log `failed` and
   * `answers again` on every single read, which is the log spam the dedupe exists to prevent. So the
   * state, and the remembered error, are keyed by method *and* scope.
   */
  const hostErrors = new Map()
  const hostKey = (method, scope) => (scope === '' ? method : `${method}:${scope}`)
  const hostCall = async (method, params, scope = '') => {
    const key = hostKey(method, scope)
    if (typeof orca.host?.call !== 'function') {
      logHostTrouble(key, `mc: this Orca gives workers no orca.host.call, so ${method} is unavailable`)
      hostErrors.set(key, 'no orca.host.call')
      return undefined
    }
    if (orca.host.has?.(method) === false) {
      logHostTrouble(key, `mc: this Orca's worker host does not implement ${method}`)
      hostErrors.set(key, 'not implemented')
      return undefined
    }
    const where = scope === '' ? '' : ` (${scope})`
    try {
      const answer = await orca.host.call(method, params)
      logHostRecovered(key, method)
      hostErrors.delete(key)
      return answer
    } catch (error) {
      const reason = error?.message ?? String(error)
      logHostTrouble(key, `mc: ${method} failed — ${reason}${where}`)
      hostErrors.set(key, reason)
      return undefined
    }
  }
  /** Why a method did not answer in this read, for the one diagnostic line that carries both answers. */
  const hostReason = (method, scope) => hostErrors.get(hostKey(method, scope)) ?? 'did not answer'

  const jsonBytes = (value) => {
    try {
      return Buffer.byteLength(JSON.stringify(value) ?? '')
    } catch {
      return -1
    }
  }

  /**
   * What the database holds in total, and whether the session on screen holds anything.
   *
   * Every zero on the panel is either "Magic Context has not written this yet" or "this is not the
   * database Magic Context is writing to", and the panel cannot tell those apart — the totals can.
   * Logged once per database, and again whenever the answer changes (Magic Context filling in).
   */
  let footprintLine = null
  let titlesLine = null
  function logFootprint(status) {
    const footprint = status?.footprint
    if (!footprint) {
      return
    }
    // Age decides whether the live conversation is even in this database: a "newest" session that is
    // hours old means Magic Context is writing somewhere else, and no selection rule can help.
    const now = Date.now()
    const age = (at) => {
      if (!Number.isFinite(at) || at <= 0) {
        return '?'
      }
      const minutes = Math.round((now - at) / 60000)
      return minutes < 1 ? 'now' : minutes < 90 ? `${minutes}m` : `${Math.round(minutes / 60)}h`
    }
    const newest = (footprint.newest ?? [])
      .map(
        (row) =>
          `${row.sessionId.slice(0, 8)}(${row.harness}, ${row.compartments}c, ${age(row.lastResponseTime)})`
      )
      .join(' ')
    const line =
      `sessions=${num(footprint.sessions)} memories=${num(footprint.memories)}` +
      ` compartments=${num(footprint.compartments)} notes=${num(footprint.notes)}` +
      ` projects=${num(footprint.projects)} historianRuns=${num(footprint.historianRuns)}` +
      ` | newest: ${newest || '-'} | this session: compartments=${num(footprint.session?.compartments)}` +
      ` tags=${num(footprint.session?.tags)} projects=${num(footprint.session?.projects)}`
    if (line === footprintLine) {
      return
    }
    footprintLine = line
    log(`mc: db footprint — ${line}`)

    // The panel reads as zeros here; say which of the two causes the totals point at.
    if (status.ok && footprint.session?.compartments === 0 && footprint.session?.tags === 0) {
      if ((footprint.compartments ?? 0) > 0) {
        log(
          'mc: this session is empty in a database that is not — the session on screen has no' +
            ' compartments yet, which is normal before the first compaction'
        )
      } else if ((footprint.memories ?? 0) === 0 && (footprint.compartments ?? 0) === 0) {
        log(
          'mc: this database is empty for every session — either Magic Context has not written yet,' +
            ' or dbPath points at a database it is not writing to'
        )
      }
    }
  }

  const num = (value) => (value === null || value === undefined ? '?' : String(value))

  /** The panel's own id, however this host names it: an object today, a string on an older one. */
  const panelId = (context) => {
    const panel = context?.panel
    if (typeof panel === 'string') {
      return panel === '' ? null : panel
    }
    return typeof panel?.id === 'string' && panel.id !== '' ? panel.id : null
  }

  /** `context.panel` is `{ id, surface, contributionId }`; logging the object prints [object Object]. */
  const panelLabel = (context) => {
    const panel = context?.panel
    if (panel === null || panel === undefined) {
      return '-'
    }
    if (typeof panel === 'string') {
      return panel
    }
    return typeof panel.id === 'string' ? `${panel.id}${panel.surface ? `/${panel.surface}` : ''}` : '-'
  }


  /**
   * The session a person picked in the panel's list, or null while the automatic answer stands.
   *
   * The panel lists the sessions Magic Context holds for the workspace's project, so a pick is
   * navigation: show these sessions's numbers instead of the live conversation's. It is kept per
   * workspace, keyed by the id Orca lists the workspace by (`folder:…`/`identity:…`, never the raw
   * path-bearing id), outranks an incoming agent event until it is cleared, and ends on its own
   * when that session is no longer among the project's listed sessions.
   *
   * Kept in memory as well as in the store, so a missing `storage:own` grant costs persistence but
   * not the feature, and a database read never waits on a store round-trip.
   */
  const selections = new Map()
  const selectionsLoaded = new Set()
  const selectionKey = (workspaceId) => `session-choice/${workspaceId}`

  async function selectionFor(workspaceId) {
    const key = workspaceId ?? ''
    if (!selectionsLoaded.has(key)) {
      selectionsLoaded.add(key)
      const answer = workspaceId === null ? undefined : await hostCall('storage.get', { key: selectionKey(workspaceId) })
      const stored = answer?.value?.sessionId
      selections.set(key, typeof stored === 'string' && stored !== '' ? stored : null)
    }
    return selections.get(key) ?? null
  }

  /** Records a choice (or clears it) and persists it when the workspace has an id to persist under. */
  async function choose(workspaceId, sessionId, why) {
    const key = workspaceId ?? ''
    selections.set(key, sessionId)
    selectionsLoaded.add(key)
    if (workspaceId === null) {
      // Nothing to key the choice by: it holds for this process, and the log says so rather than
      // pretending the choice will survive a restart.
      log(
        `mc: session choice ${sessionId === null ? 'cleared' : `= ${sessionId.slice(0, 8)}`} for no` +
          ` named workspace (${why}); Orca did not name one, so it is not remembered`
      )
      return sessionId
    }
    await hostCall('storage.set', {
      key: selectionKey(workspaceId),
      value: sessionId === null ? null : { sessionId }
    })
    log(
      `mc: session choice ${sessionId === null ? 'cleared' : `= ${sessionId.slice(0, 8)}`}` +
        ` for ${workspaceId} (${why})`
    )
    return sessionId
  }


  /**
   * One read, never throwing: a missing or unreadable database becomes a snapshot with `ok: false`.
   * The connection is opened and closed per read, so a database Magic Context renames or replaces
   * shows up as a failed read on the next poll instead of a handle onto the old file.
   *
   * Three things are resolved here, and each keeps where it came from visible:
   *  - the project: Magic Context files every conversation under a project identity derived from
   *    the directory it ran in. `workspace.list` names each Orca workspace's directory under the
   *    same id form the panel receives, so this panel's workspace directory is turned into that
   *    identity with Magic Context's own algorithm (`src/mc/identity.mjs`).
   *  - the session on screen: a pick outranks an agent event, which outranks the agent Orca lists
   *    for this workspace (the focused one only when this Orca does not know this workspace).
   *  - the session list: every session Magic Context holds for the project, subagent sessions
   *    excluded and only the last seven days, with the session on screen marked.
   */
  function read(why) {
    const task = readQueue.then(() => (disposed ? snapshot : performRead(why)))
    readQueue = task.then(() => undefined, () => undefined)
    return task
  }

  async function performRead(why) {
    const dbPath = resolveDbPath(settings.dbPath)
    const now = Date.now()
    // Two questions about the agent list, because either one can be the one that works:
    //  - `hint` asks about the workspace this panel sits in. It is authoritative whenever Orca knows
    //    that workspace — a panel must not describe another workspace's agent.
    //  - `{ workspaceId: null }` asks about the **focused** workspace, which is what the person is
    //    looking at. It is the answer that survives a panel whose workspace id does not resolve here
    //    (a chat tab pinned to a workspace this machine never had: `selector_not_found`, every read).
    // With no workspace to name yet (before `workspace.changed` arrives) those are the same question,
    // so it is asked once and reported as `focused` — calling it `context` would claim a source that
    // does not exist, and two identical numbers would look like two answers that agreed.
    // `workspace.list` answers the directory behind the same workspace id.
    const namesWorkspaceBefore = hint.workspaceId !== null
    // `workspace.readContext` is asked on every read, not only when this panel has no workspace id:
    // it is how a focus move is noticed when `workspace.changed` was missed or had its raw id stripped,
    // and it is still the project fallback for a panel that cannot name its workspace. It never
    // replaces a panel's own known workspace unless the *focused* workspace moved away from the one
    // this panel was following (a project switch). A panel explicitly pinned elsewhere (two open
    // workspaces side by side) stays on its own workspace.
    let [focusedContext, contextList] = await Promise.all([
      hostCall('workspace.readContext', {}),
      namesWorkspaceBefore
        ? focusedAgent((method, params) => hostCall(method, params, 'context'), hint)
        : Promise.resolve(null)
    ])
    // Only the workspace the host itself names is used: a failed `readContext`, or an id shape this
    // host did not return, means no guess (and so no borrowing another workspace).
    const focusedWorkspaceId =
      typeof focusedContext?.workspaceId === 'string' && focusedContext.workspaceId !== ''
        ? focusedContext.workspaceId
        : null
    const focusedTerminals =
      focusedContext !== undefined && focusedContext !== null
        ? new Set(
            (Array.isArray(focusedContext.terminals) ? focusedContext.terminals : [])
              .map((terminal) => terminal?.id)
              .filter((id) => typeof id === 'string' && id !== '')
          )
        : null
    const focusedMoved =
      focusedWorkspaceId !== null &&
      followedWorkspaceId !== null &&
      focusedWorkspaceId !== followedWorkspaceId
    const panelReportedWorkspace = hint.terminalIds !== null
    const panelKnowsOwnWorkspaceBefore = hint.workspaceId !== null || panelReportedWorkspace
    const panelUnresolvedBefore = hint.workspaceId === null && panelReportedWorkspace
    const focusedMatchesPanelBefore =
      panelUnresolvedBefore
        ? hint.terminalIds.size > 0 &&
          focusedTerminals !== null &&
          [...hint.terminalIds].every((id) => focusedTerminals.has(id))
        : hint.workspaceId !== null &&
          focusedWorkspaceId !== null &&
          hint.workspaceId === focusedWorkspaceId
    // A workspace whose raw id Orca stripped (`workspaceId: null`, still with a terminal list) is not
    // "following focus": the panel has told us its own workspace, we simply cannot name it. Treating
    // it as unfollowed stops a focus move on the local machine from adopting the focused workspace's
    // project — that is how a remote workspace's panel got hijacked by the active research session.
    const panelFollowsFocus =
      !panelUnresolvedBefore &&
      (hint.workspaceId === null ||
        (followedWorkspaceId !== null && hint.workspaceId === followedWorkspaceId))
    const adoptedFocused = focusedMoved && panelFollowsFocus
    let workspaceReset = null
    if (adoptedFocused) {
      const forgottenWorkspaceId = hint.workspaceId
      workspaceReset = {
        terminalIds: focusedTerminals ? [...focusedTerminals] : [],
        fromWorkspaceId: forgottenWorkspaceId
      }
      // The old workspace's event session, Orca id, terminals and id-less in-memory pick all belong to
      // the old project. A persisted pick under a named old workspace stays with that workspace; the
      // id-less key is cleared because a raw focused id is not a stable workspace identity to keep a
      // pick under, and the terminal list becomes the newly focused workspace's panes.
      hint = {
        ...hint,
        workspaceId: null,
        sessionId: null,
        orcaSessionId: null,
        terminalIds: focusedTerminals ?? hint.terminalIds
      }
      selections.set('', null)
      selectionsLoaded.add('')
      contextList = null
    }
    if (focusedWorkspaceId !== null) {
      followedWorkspaceId = focusedWorkspaceId
    }
    const namesWorkspace = hint.workspaceId !== null
    const panelKnowsOwnWorkspace = hint.workspaceId !== null || hint.terminalIds !== null
    const panelUnresolved = hint.workspaceId === null && hint.terminalIds !== null
    const focusedMatchesPanel = adoptedFocused || focusedMatchesPanelBefore
    const allowFocusedList =
      !panelKnowsOwnWorkspace ||
      focusedMatchesPanel ||
      (panelUnresolved && hint.terminalIds !== null && hint.terminalIds.size > 0)
    const focusedList = allowFocusedList
      ? await focusedAgent(
          (method, params) => hostCall(method, params, 'focused'),
          { ...hint, workspaceId: null }
        )
      : null
    const focusedBranch =
      typeof focusedContext?.branch === 'string' && focusedContext.branch !== ''
        ? focusedContext.branch
        : null
    const focusedDisplayName =
      typeof focusedContext?.displayName === 'string' && focusedContext.displayName !== ''
        ? focusedContext.displayName
        : null
    // A remote worktree's raw id is path-bearing, so Orca strips it from the frame: the panel reports
    // `workspaceId: null` but keeps the path-free branch and display name. `workspace.readContext`
    // returns the focused workspace with its raw id; when those labels match the panel's report, that
    // focused workspace is the same one, not a neighbour being borrowed. Matching only labels keeps the
    // "remote panel stays unknown while focus is elsewhere" guard intact.
    const sameReportedWorkspace =
      panelUnresolved &&
      hint.workspaceId === null &&
      focusedWorkspaceId !== null &&
      (hint.branch !== null || hint.displayName !== null) &&
      hint.branch === focusedBranch &&
      hint.displayName === focusedDisplayName
    const projectWorkspaceId =
      hint.workspaceId !== null
        ? hint.workspaceId
        : focusedMatchesPanel || !panelKnowsOwnWorkspace || sameReportedWorkspace
          ? focusedWorkspaceId
          : null
    const workspaceList =
      projectWorkspaceId === null ? undefined : await hostCall('workspace.list', {}, 'context')
    const found = contextList?.diagnostics ?? null
    const focusedFound = focusedList?.diagnostics ?? null
    // The panel's own workspace wins when Orca can name an agent in it: that is the workspace-correct
    // answer. The focused one is only used when the panel's workspace is unknown to this Orca (or has
    // no agent), because with two workspaces open side by side the focused agent may belong to the
    // other panel's workspace — and showing that one is the lie this plugin keeps having to delete.
    const fromContext = contextList?.agent != null
    const listed = fromContext ? contextList : (focusedList ?? contextList)
    // An event can be trusted only when the panel could tie it to its own panes (`terminalIds`), which
    // is what makes it this panel's event rather than any workspace's. Without that, the panel accepts
    // events by the concession "both sides unknown" — and then an event from a *different* workspace
    // can arrive four seconds after the right one and steal the panel, which is exactly what happened
    // to the owner's chat tab. In that state the focused answer is the better evidence.
    const trustEvent = hint.terminalIds !== null && hint.terminalIds.size > 0
    // A panel that reported its workspace (`workspace.changed` with a named id, or the stripped-id
    // form with an empty terminal list) knows it is not any other workspace. An `unknown`-scope event
    // must not name its session, and even a session hint already recorded cannot speak for an
    // unresolved remote workspace. Only a panel that has never reported a workspace at all may use
    // the event's session.
    const panelCanVouchEvent =
      !panelKnowsOwnWorkspace ||
      hint.workspaceId !== null ||
      (hint.terminalIds !== null && hint.terminalIds.size > 0)
    const eventSession = panelCanVouchEvent ? hint.sessionId : null

    // The workspace's directory as Magic Context keys a project: `workspace.list` rows carry the
    // same id form as `workspace.changed`. A row that is missing (a stale tab, or a workspace this
    // machine does not list) leaves the project unknown for now.
    // A row on another host (`ssh:…` / `runtime:…`) has a path this machine cannot turn into an
    // identity: only a local row (`hostId` `local` or null, the older hostless form) is used.
    let projectRow =
      projectWorkspaceId === null
        ? undefined
        : (Array.isArray(workspaceList?.workspaces) ? workspaceList.workspaces : []).find(
            (row) => typeof row?.id === 'string' && row.id === projectWorkspaceId
          )
    // This plugin host's `workspace.list` only carries its own local catalog, so a workspace on a
    // paired environment is missing from it even when `workspace.readContext` names it. The Orca CLI
    // asks each saved environment for its worktree list; those rows carry the `runtime:<environment>`
    // host id and remote directory the remote reader needs. A local row always wins when present.
    if (projectRow === undefined && projectWorkspaceId !== null) {
      try {
        const remoteRow = await workspaceLookup.find({
          workspaceId: projectWorkspaceId,
          branch: hint.branch ?? focusedBranch,
          displayName: hint.displayName ?? focusedDisplayName
        })
        if (remoteRow) {
          projectRow = remoteRow
        }
      } catch (error) {
        const line = `mc: remote workspace lookup failed — ${error instanceof Error ? error.message : String(error)}`
        if (lookupTrouble !== line) {
          lookupTrouble = line
          log(line)
        }
      }
    }
    const projectHostId =
      typeof projectRow?.hostId === 'string' && projectRow.hostId !== '' ? projectRow.hostId : null
    const localRow = projectHostId === null || projectHostId === 'local'
    const remoteHostId = localRow ? null : projectHostId
    // A workspace id the local list does not carry and the remote lookup could not resolve: never
    // pretend it is a local directory, and never borrow the focused workspace's data.
    const unresolvedWorkspace = projectWorkspaceId !== null && projectRow === undefined
    let projectPath =
      typeof projectRow?.path === 'string' && projectRow.path !== '' && localRow
        ? projectIdentityForDirectory(projectRow.path)
        : null
    let projectFrom = projectPath === null ? null : 'workspace'
    const remoteWorkspace = {
      id: projectRow?.id ?? projectWorkspaceId ?? null,
      rawId: projectRow?.rawId ?? null,
      path: typeof projectRow?.path === 'string' ? projectRow.path : '',
      displayName:
        projectRow?.displayName ??
        projectRow?.name ??
        hint.displayName ??
        focusedDisplayName ??
        null,
      branch: projectRow?.branch ?? hint.branch ?? focusedBranch ?? null
    }
    // A remote workspace's focused agent is the one Orca lists for that workspace on the remote
    // host. Ask the remote CLI before choosing a session, so a live remote tab is picked even when
    // this computer's `agents.list` knows nothing about it. Never borrow another workspace's row.
    let remoteFocused = null
    let remoteLookupRows = null
    if (remoteHostId !== null) {
      try {
        const remoteRows = await remoteTitles.get({
          hostId: remoteHostId,
          workspace: remoteWorkspace,
          currentSessionId: null,
          currentOrcaSessionId: null
        })
        remoteLookupRows = remoteRows ?? null
        remoteFocused = remoteRows?.focused ?? null
        remoteTitlesTrouble = null
      } catch (error) {
        const line = `mc: remote session titles lookup failed — ${
          error instanceof Error ? error.message : String(error)
        }`
        if (remoteTitlesTrouble !== line) {
          remoteTitlesTrouble = line
          log(line)
        }
      }
    }
    let selection = await selectionFor(hint.workspaceId)
    // Which answer is being described, so the panel can say where the session came from rather than
    // presenting a guess as a fact.
    const anyListAnswered = contextList?.answered === true || focusedList?.answered === true
    const sourceFor = (picked) =>
      picked !== null
        ? 'picked'
        : eventSession !== null && (trustEvent || !anyListAnswered)
          ? 'event'
          : fromContext
            ? 'context'
            : listed?.agent != null
              ? 'focused'
              : remoteFocused !== null
                ? 'remote'
                : eventSession !== null
                  ? 'event'
                  : null
    // What Orca calls a session id is not always what Magic Context keys on (pi reports the transcript
    // file's path), so the lookup gets every form of the one id the host named.
    const agentFor = (picked) => {
      const source = sourceFor(picked)
      if (picked !== null) {
        return { sessionId: picked, source }
      }
      if (eventSession !== null && source === 'event') {
        return { sessionId: eventSession, source }
      }
      if (source === 'remote' && remoteFocused !== null) {
        return { ...remoteFocused, source }
      }
      return { ...(listed?.agent ?? null), source }
    }
    let agent = agentFor(selection)
    let ids = sessionIdsFor(agent?.sessionId)
    // Without a workspace directory — before `workspace.changed` arrives, or a workspace this Orca
    // does not list — the session's own project binding answers the same question.
    // A remote workspace keeps its Magic Context database on its own host: the same query plan runs
    // there through a helper in a terminal, and this worker assembles the returned rows exactly as
    // it does the local ones.
    const remoteParams = (agentIds) =>
      queryParams({
        sessionId: agentIds[0] ?? null,
        aliases: agentIds.slice(1),
        now,
        windowMs: PROJECT_WINDOW_DAYS * 86_400_000,
        limit: PROJECT_SESSION_LIMIT
      })
    const readRemotePanel = async (agentIds) => {
      const raw = await remote.readRemote({
        hostId: remoteHostId,
        workspaceId: projectWorkspaceId ?? projectRow?.id ?? null,
        workspacePath: typeof projectRow?.path === 'string' ? projectRow.path : '',
        params: remoteParams(agentIds)
      })
      return assembleRemotePanel(raw, {
        sessionId: agentIds[0] ?? null,
        aliases: agentIds.slice(1),
        now,
        windowMs: PROJECT_WINDOW_DAYS * 86_400_000,
        limit: PROJECT_SESSION_LIMIT
      })
    }
    let remotePanel = null
    let projectRead
    if (remoteHostId !== null) {
      lastRemote = {
        hostId: remoteHostId,
        workspaceId: projectWorkspaceId ?? projectRow?.id ?? null,
        workspacePath: typeof projectRow?.path === 'string' ? projectRow.path : ''
      }
      remotePanel = await readRemotePanel(ids)
      projectPath = remotePanel.projectPath ?? null
      projectFrom = remotePanel.projectFrom ?? (projectPath === null ? null : 'workspace')
      projectRead = remotePanel.projectRead
    } else {
      lastRemote = null
      // Without a workspace directory — before `workspace.changed` arrives, or a workspace this Orca
      // does not list — the session's own project binding answers the same question.
      if (projectPath === null && ids.length > 0) {
        projectPath = projectPathForSession(dbPath, ids)
        projectFrom = projectPath === null ? null : 'session'
      }
      projectRead = projectPath === null ? null : readProject(dbPath, projectPath, { now })
    }

    // A pick only means something while it is one of the sessions this project lists. When the list
    // was read cleanly and the pick is not in it (it aged out of the window, or the workspace now
    // holds a different project), the pick ends and the automatic answer stands again. A failed read
    // proves nothing and must not end it.
    if (
      selection !== null &&
      projectRead !== null &&
      projectRead.ok &&
      projectRead.errors.length === 0 &&
      !projectRead.sessions.some((row) => row.sessionId.toLowerCase() === selection.toLowerCase())
    ) {
      selection = await choose(hint.workspaceId, null, 'no longer among this project`s sessions')
      agent = agentFor(selection)
      ids = sessionIdsFor(agent?.sessionId)
      if (remoteHostId !== null) {
        remotePanel = await readRemotePanel(ids)
        projectPath = remotePanel.projectPath ?? null
        projectFrom = remotePanel.projectFrom ?? (projectPath === null ? null : 'workspace')
        projectRead = remotePanel.projectRead
      } else if (projectFrom === 'session') {
        projectPath = projectPathForSession(dbPath, ids)
        projectFrom = projectPath === null ? null : 'session'
        projectRead = projectPath === null ? null : readProject(dbPath, projectPath, { now })
      }
    }
    const sessionSource = sourceFor(selection)
    const rawId = typeof agent?.sessionId === 'string' ? agent.sessionId.trim() : ''
    const agentLabel =
      ids.length === 0
        ? 'none'
        : ids[0] === rawId
          ? ids[0].slice(0, 8)
          : `${ids[0].slice(0, 8)} raw=…${rawId.slice(-40)}`
    // Both answers are in the line, each with its own rows/withSession/matched, plus which one was
    // used: "no session" and "I asked the wrong workspace" must not look the same in a log.
    const metrics = (answer, diag, scope) =>
      answer?.answered === true
        ? `${diag?.rows}/${diag?.withSession}/${diag?.matched}`
        : hostReason('agents.list', scope)
    // Orca's id belongs to the event that carried it, so it is reported only when the session on
    // screen IS that session (`event` is the only source that names the same one). `noteHint` does
    // not know the persistent choice, and live events keep arriving while a picked session is
    // shown: storing their id is fine, but lending it to the pick would print another
    // conversation's Orca id beside the picked session. Picks and `agents.list` have no Orca id —
    // dash instead.
    const orcaShown =
      sessionSource === 'event' && typeof hint.orcaSessionId === 'string' && hint.orcaSessionId !== ''
        ? hint.orcaSessionId
        : sessionSource === 'remote' &&
            typeof remoteFocused?.orcaSessionId === 'string' &&
            remoteFocused.orcaSessionId !== ''
          ? remoteFocused.orcaSessionId
          : null
    const projectLabel = projectPath === null ? '-' : `${projectPath.slice(0, 24)}(${projectFrom})`
    const sessionCount =
      projectRead === null ? '-' : projectRead.ok ? `${projectRead.sessions.length}/${projectRead.total}` : 'error'
    const agentLineNow =
      `${hint.workspaceId === '-' ? '-' : (hint.workspaceId ?? '-')}` +
      ` term=${hint.terminalIds === null ? '-' : hint.terminalIds.size}` +
      ` => ${agentLabel} orca=${orcaShown === null ? '-' : orcaShown.slice(0, 8)}` +
      ` from=${sessionSource ?? 'none'}` +
      ` context=${namesWorkspace ? metrics(contextList, found, 'context') : '-'}` +
      ` focused=${metrics(focusedList, focusedFound, 'focused')}` +
      (selection === null ? '' : ` picked=${selection.slice(0, 8)}`) +
      ` project=${projectLabel} sessions=${sessionCount}`
    if (agentLineNow !== agentLine) {
      agentLine = agentLineNow
      log(`mc: workspace ${agentLineNow}`)
    }
    const asked = ids[0] ?? null
    const status =
      remoteHostId !== null
        ? remotePanel.status
        : readStatus(dbPath, { sessionId: asked, aliases: ids.slice(1) })
    // Project and global/user data are separate reads: neither depends on the session row above.
    const projectStatus =
      remoteHostId !== null
        ? remotePanel.projectStatus
        : projectPath === null
          ? null
          : readProjectStatus(dbPath, projectPath)
    const globalStatus = remoteHostId !== null ? remotePanel.globalStatus : readGlobalStatus(dbPath)
    const mcVersion =
      remoteHostId !== null
        ? (remotePanel.version ?? '')
        : readMcVersion(status.ok ? (status.session?.harness ?? 'pi') : 'pi')
    const remoteFailed = remoteHostId !== null && remotePanel !== null && remotePanel.ok !== true
    const projectNotice = remoteFailed
      ? {
          code: 'project-read-failed',
          message:
            `Remote Magic Context data on ${remoteHostId} could not be read: ` +
            `${remotePanel.error ?? 'unknown error'}.`
        }
      : projectPath === null
        ? {
            code: 'project-unknown',
            message: unresolvedWorkspace
              ? 'This workspace is not in this host`s workspace list and no remote environment resolved it; no other workspace`s data is used.'
              : remoteHostId !== null
                ? 'No remote workspace directory or session binding named a Magic Context project.'
                : 'No local workspace directory or session binding named a Magic Context project.'
          }
        : projectStatus === null || !projectStatus.ok
          ? {
              code: 'project-read-failed',
              message:
                `Project-shared Magic Context data for ${projectPath} could not be read` +
                (projectStatus?.error ? `: ${projectStatus.error}.` : '.')
            }
          : null
    // A project read that failed proves nothing about its sessions, so the panel gets no list rather
    // than an empty one it would read as "no sessions recorded" — the failure goes to the log.
    const sessionsFailed = projectRead !== null && (!projectRead.ok || projectRead.errors.length > 0)
    const listReadable = projectPath !== null && !sessionsFailed
    const rawSessions = listReadable && projectRead?.ok ? projectRead.sessions : []
    const logHarness =
      status.ok && typeof status.session?.harness === 'string' && status.session.harness !== ''
        ? status.session.harness
        : (rawSessions.find((row) => typeof row.harness === 'string' && row.harness !== '')?.harness ??
          'pi')
    const logTmpdir = remoteHostId !== null ? (remotePanel?.tmpdir ?? '/tmp') : tmpdir()
    const joinLog =
      logTmpdir.includes('\\') || /^[A-Za-z]:/.test(logTmpdir) ? win32.join : posix.join
    const logPath = joinLog(logTmpdir, logHarness, 'magic-context', 'magic-context.log')
    const windowsLog = logPath.includes('\\') || /^[A-Za-z]:/.test(logPath)
    const logCommand = windowsLog
      ? `powershell -NoExit -Command "Get-Content -Tail 200 -Wait -LiteralPath '${logPath.replace(/'/g, "''")}'"`
      : `tail -n 200 -f "${logPath.replace(/"/g, '\\"')}"`
    const logInfo = {
      path: logPath,
      command: logCommand,
      host: remoteHostId ?? (unresolvedWorkspace ? 'unresolved' : 'local'),
      workspaceId: projectRow?.id ?? projectWorkspaceId ?? null
    }
    lastLog = logInfo
    // Labels come from Orca. A local workspace uses this host's `agents.list` (open tabs) and
    // `agent.listSessions` (history); a remote workspace must not borrow either — those describe
    // this computer's sessions — so it asks the remote Orca CLI for that workspace's open tabs and
    // indexed history instead.
    let titledSessions
    if (remoteHostId !== null) {
      let remoteTitleRows = remoteLookupRows ?? { openAgents: [], historySessions: [] }
      if (listReadable && rawSessions.length > 0) {
        const currentSessionId =
          ids[0] ?? (status.ok ? (status.session?.sessionId ?? null) : null)
        const currentOrcaSessionId =
          sessionSource === 'event'
            ? hint.orcaSessionId
            : sessionSource === 'remote'
              ? (remoteFocused?.orcaSessionId ?? null)
              : null
        const alreadyTitled =
          remoteLookupRows !== null &&
          resolveSessionTitles(rawSessions, remoteTitleRows).some(
            (row) => row.sessionId === currentSessionId && row.title !== null
          )
        if (!alreadyTitled) {
          try {
            remoteTitleRows = await remoteTitles.get({
              hostId: remoteHostId,
              workspace: remoteWorkspace,
              currentSessionId,
              currentOrcaSessionId
            })
            remoteTitlesTrouble = null
          } catch (error) {
            const line = `mc: remote session titles lookup failed — ${
              error instanceof Error ? error.message : String(error)
            }`
            if (remoteTitlesTrouble !== line) {
              remoteTitlesTrouble = line
              log(line)
            }
          }
        }
      }
      titledSessions = resolveSessionTitles(rawSessions, remoteTitleRows)
    } else {
      const openTitleRows = [...(contextList?.all ?? []), ...(focusedList?.all ?? [])]
      titledSessions = resolveSessionTitles(rawSessions, { openAgents: openTitleRows })
      if (listReadable && titledSessions.some((row) => row.title === null)) {
        const historyAnswer = await hostCall('agent.listSessions', { limit: 200 }, 'titles')
        titledSessions = resolveSessionTitles(rawSessions, {
          openAgents: openTitleRows,
          historySessions: Array.isArray(historyAnswer?.sessions) ? historyAnswer.sessions : []
        })
      }
    }
    if (listReadable) {
      const named = titleCounts(titledSessions)
      const lineNow = `${named.open}/${named.history}/${named.missing}`
      if (lineNow !== titlesLine) {
        titlesLine = lineNow
        log(`mc: session titles open=${named.open} history=${named.history} missing=${named.missing}`)
      }
    }
    const sessions =
      projectPath === null || sessionsFailed
        ? null
        : buildSessions({
            project: projectPath,
            from: projectFrom,
            sessions: titledSessions,
            total: projectRead?.ok ? projectRead.total : 0,
            // The row actually on screen — not the id that was asked for, which may have no row yet
            // (`not-written-yet`); then no row carries the marker.
            current: status.ok ? (status.session?.sessionId ?? null) : null,
            now,
            windowDays: PROJECT_WINDOW_DAYS
          })
    const environmentName = (() => {
      const fromRow =
        typeof projectRow?.environmentName === 'string' && projectRow.environmentName !== ''
          ? projectRow.environmentName
          : null
      if (fromRow !== null) return fromRow
      if (remoteHostId === null) return null
      const encoded = remoteHostId.startsWith('runtime:')
        ? remoteHostId.slice('runtime:'.length)
        : remoteHostId.startsWith('ssh:')
          ? remoteHostId.slice('ssh:'.length)
          : remoteHostId
      try {
        return decodeURIComponent(encoded)
      } catch {
        return encoded
      }
    })()
    const provenance = {
      host: remoteHostId ?? (unresolvedWorkspace ? 'unresolved' : 'local'),
      label:
        remoteHostId === null
          ? unresolvedWorkspace
            ? 'Unresolved workspace (not on this host)'
            : 'Local host'
          : `Remote host ${environmentName}${remoteHostId.startsWith('ssh:') ? ' (SSH)' : ''}`,
      hostShort: environmentName ?? (unresolvedWorkspace ? 'unresolved' : 'local'),
      workspaceName: remoteWorkspace.displayName ?? projectRow?.name ?? null,
      branch: remoteWorkspace.branch ?? null,
      path: typeof projectRow?.path === 'string' && projectRow.path !== '' ? projectRow.path : null,
      project: projectPath
    }
    snapshot = buildSnapshot(status, now, {
      version: mcVersion,
      sessions,
      // Where the session id came from: a panel should be able to say "this is the focused agent's
      // session because Orca does not know my workspace" rather than implying Orca named it.
      sessionSource,
      // Orca's own id for that same conversation, when the event that named the session carried it.
      // Null otherwise — `agents.list` rows do not carry a `paneKey`, and guessing is not an option.
      orcaSessionId: orcaShown,
      workspaceReset,
      // A project read that fails (no `session_projects` table yet, a locked database) is reported
      // like any other failed field: those rows show as absent and the log says why, once.
      errors: projectRead?.errors ?? [],
      project: projectStatus,
      projectNotice,
      globalStatus,
      provenance,
      log: logInfo
    })

    const shownDbPath =
      remoteHostId !== null ? remotePanel?.dbPath || `${remoteHostId}:context.db` : dbPath
    const line = snapshot.ok ? null : snapshot.error
    if (line !== lastErrorLine) {
      log(
        line === null
          ? `mc: context.db readable (${shownDbPath})`
          : `mc: context.db unavailable (${shownDbPath}): ${line}`
      )
      lastErrorLine = line
    }

    // A field that could not be read is why the panel shows a dash: say which one, once.
    for (const error of snapshot.errors) {
      const key = `${error.field}: ${error.message}`
      if (!loggedFailures.has(key)) {
        loggedFailures.add(key)
        log(`mc: read failed — ${key}`)
      }
    }

    logFootprint(status)

    if (snapshot.ok) {
      log(
        `mc: read ${why} — session=${snapshot.session?.shortId ?? 'none'}` +
          ` notice=${snapshot.notice?.code ?? '-'} agent=${agentLabel}` +
          ` errors=${snapshot.errors.length} sections=${snapshot.view?.sections.length ?? 0}` +
          ` bytes=${jsonBytes(snapshot)}`
      )
    }
    return snapshot
  }

  async function publishStatusBar() {
    if (disposed) return
    if (settings.statusBar === false) {
      if (statusBarVisible !== false) {
        const hidden = await hostCall('statusBar.update', { id: STATUS_BAR_ID, visible: false })
        statusBarVisible = hidden === undefined ? null : false
        if (statusBarVisible === false) {
          log('mc: status bar item hidden')
        }
      }
      return
    }
    // The patch replaces the fields given and leaves the rest, so text/tone/tooltip ride together.
    // Orca caps these (`pluginStatusBarItemDisplayFields`: text 64, tooltip 256) and rejects a longer
    // patch as invalid, which would freeze the item; clipping shows what fits instead.
    const shown = await hostCall('statusBar.update', {
      id: STATUS_BAR_ID,
      text: clip(snapshot.statusLine, STATUS_BAR_TEXT_MAX),
      tone: snapshot.tone,
      tooltip: clip(snapshot.tooltip, STATUS_BAR_TOOLTIP_MAX),
      visible: true
    })
    if (shown === undefined) {
      statusBarVisible = null
      return
    }
    if (statusBarVisible !== true) {
      statusBarVisible = true
      log(`mc: status bar item shown — "${snapshot.statusLine}"`)
    }
  }

  /** Settings are re-read on every poll; only a change is worth a line. */
  async function refreshSettings() {
    settings = await readSettings(orca)
    const line = JSON.stringify(settings)
    if (line !== settingsLine) {
      settingsLine = line
      log(`mc: settings ${line}`)
    }
  }

  /** Polls only while something is watching: the status bar item, or an open panel. */
  function schedule() {
    if (disposed || timer !== null) {
      return
    }
    if (settings.statusBar === false && panels.size === 0) {
      return
    }
    const delay = Math.max(1000, (settings.pollSeconds ?? SETTING_DEFAULTS.pollSeconds) * 1000)
    timer = setTimeout(() => {
      timer = null
      void tick()
    }, delay)
    timer.unref?.()
  }

  async function tick() {
    if (disposed) {
      return
    }
    try {
      await refreshSettings()
      if (disposed) return
      await read('poll')
      if (disposed) return
      await publishStatusBar()
      if (disposed) return
      if (panels.size > 0) {
        orca.panels.post('mc.snapshot', snapshot)
      }
    } catch (error) {
      log(`mc: poll failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    } finally {
      schedule()
    }
  }

  /**
   * A panel is watching: remember it until its request signal aborts.
   *
   * `context.panel` is the caller object `{ id, surface, contributionId }`, not a string — reading it
   * as a string left the set empty, so a poll never pushed anything and the panel only ever showed
   * the one read it made when it mounted.
   */
  function subscribe(context) {
    const panel = panelId(context)
    if (panel === null || panels.has(panel)) {
      return
    }
    panels.add(panel)
    log(`mc: panel ${panel} attached (${panels.size} open)`)
    context.signal?.addEventListener('abort', () => {
      panels.delete(panel)
      log(`mc: panel ${panel} closed (${panels.size} open)`)
      schedule()
    })
  }

  /**
   * A request carries what its panel knows: the workspace (or only its terminals, when Orca stripped
   * the id), and the agent's session id when an event named one. Any of them changing means the
   * session may now be a different one, so the answer must be read again instead of cached.
   */
  function noteHint(input) {
    const hasWorkspaceKey =
      typeof input === 'object' && input !== null && 'workspaceId' in input
    const askedWorkspace =
      hasWorkspaceKey && typeof input.workspaceId === 'string' && input.workspaceId !== ''
        ? input.workspaceId
        : null
    const sessionGiven = typeof input?.sessionId === 'string' && input.sessionId !== ''
    // An explicit `null` is the panel saying "this event named no session I can vouch for", which is
    // different from an absent key ("no news"): only the former unpins the session.
    const sessionCleared =
      typeof input === 'object' && input !== null && 'sessionId' in input && input.sessionId === null
    const askedTerminals = Array.isArray(input?.terminalIds)
      ? new Set(input.terminalIds.filter((id) => typeof id === 'string' && id !== ''))
      : null
    const terminalsChanged =
      (askedTerminals === null) !== (hint.terminalIds === null) ||
      (askedTerminals !== null &&
        hint.terminalIds !== null &&
        (askedTerminals.size !== hint.terminalIds.size ||
          [...askedTerminals].some((id) => !hint.terminalIds.has(id))))
    // `workspaceId: null` is the panel reporting a workspace whose raw id Orca strips from the frame:
    // that is authoritative news too, so the old workspace (and any event session tied to it) ends.
    // An absent key alone is "no news", which keeps what this worker already knew.
    const hasBranchKey = typeof input === 'object' && input !== null && 'branch' in input
    const hasDisplayNameKey =
      typeof input === 'object' && input !== null && 'displayName' in input
    const askedBranch = hasBranchKey
      ? typeof input.branch === 'string' && input.branch !== ''
        ? input.branch
        : null
      : hint.branch
    const askedDisplayName = hasDisplayNameKey
      ? typeof input.displayName === 'string' && input.displayName !== ''
        ? input.displayName
        : null
      : hint.displayName
    const contextChanged = askedBranch !== hint.branch || askedDisplayName !== hint.displayName
    const workspaceMoved = hasWorkspaceKey && askedWorkspace !== hint.workspaceId
    // Two workspaces whose raw ids Orca strips both arrive as `workspaceId: null`; a change in the
    // terminal list or in the path-free branch/display name is then the sign the panel moved. Drop
    // the id-less in-memory pick with it.
    const rawWorkspaceMoved = hint.workspaceId === null && (terminalsChanged || contextChanged)
    // A session named for the old workspace cannot be this one's. When the same request names both,
    // the panel has already checked that they belong together, so the session stands.
    const sessionId = sessionGiven
      ? (typeof input.sessionId === 'string' ? input.sessionId : null)
      : sessionCleared || workspaceMoved
        ? null
        : hint.sessionId
    // Orca's own id rides on the event that named the session, so it is dropped as soon as an
    // event stops naming one and on a workspace move. A pick is persistent state this function does
    // not read: events keep arriving while a pick is shown, so `read` reports the stored id only
    // when the event's session is actually the one on screen (`sessionSource === 'event'`).
    const orcaSessionId = sessionGiven && typeof input?.orcaSessionId === 'string' ? input.orcaSessionId : null
    // It is explained by the same answer as the session id, so a change in it means the displayed
    // explanation is out of date even when the session itself did not move.
    const changed =
      workspaceMoved ||
      contextChanged ||
      (sessionGiven && input.sessionId !== hint.sessionId) ||
      (sessionCleared && hint.sessionId !== null) ||
      terminalsChanged ||
      orcaSessionId !== hint.orcaSessionId
    if (workspaceMoved || rawWorkspaceMoved) {
      // The id-less in-memory choice belongs to whichever workspace was focused before; it is not a
      // safe place to keep a pick across a workspace move.
      selections.set('', null)
      selectionsLoaded.add('')
    }
    hint = {
      workspaceId: hasWorkspaceKey ? askedWorkspace : hint.workspaceId,
      sessionId,
      terminalIds: askedTerminals ?? hint.terminalIds,
      orcaSessionId,
      branch: hasBranchKey ? askedBranch : hint.branch,
      displayName: hasDisplayNameKey ? askedDisplayName : hint.displayName
    }
    return changed
  }

  /** Answers a panel with a snapshot, reading again when the last one is stale or another project. */
  async function snapshotFor(input, context) {
    subscribe(context)
    await refreshSettings()
    const moved = noteHint(input)
    const fresh = moved || snapshot === null || Date.now() - snapshot.generatedAt > STALE_MS
    if (fresh) {
      await read('mc.snapshot')
    }
    await publishStatusBar()
    schedule()
    log(
      `mc: mc.snapshot answered (${fresh ? (moved ? 'workspace changed' : 'fresh read') : 'cached'})` +
        ` panel=${panelLabel(context)}`
    )
    return snapshot
  }

  orca.panels.handle('mc.snapshot', async (input, context) => snapshotFor(input, context))

  orca.panels.handle('mc.refresh', async (input, context) => {
    subscribe(context)
    await refreshSettings()
    noteHint(input)
    await read('mc.refresh')
    if (disposed) return snapshot
    await publishStatusBar()
    if (disposed) return snapshot
    if (!disposed && panels.size > 0) {
      orca.panels.post('mc.snapshot', snapshot)
    }
    schedule()
    log(`mc: mc.refresh answered panel=${panelLabel(context)}`)
    return snapshot
  })

  /**
   * The person picked a session in the panel (or asked for the automatic answer again, with null).
   *
   * A pick is not a hint: it outranks both the automatic rule and any event, and it outlives the
   * request. Reading again here is what makes the panel switch immediately instead of on the next
   * poll.
   */
  orca.panels.handle('mc.select', async (input, context) => {
    subscribe(context)
    await refreshSettings()
    const workspaceId =
      typeof input?.workspaceId === 'string' && input.workspaceId !== ''
        ? input.workspaceId
        : hint.workspaceId
    const asked = typeof input?.sessionId === 'string' ? input.sessionId.trim() : ''
    // The panel sends the id this database uses; normalising again costs nothing and keeps a
    // hand-sent path-shaped id from becoming a choice that never matches.
    const sessionId = asked === '' ? null : (sessionIdsFor(asked)[0] ?? asked)
    // A pick also says which workspace this panel is in, and that it is no longer following the
    // session an event named: without the first, the choice would be stored under one workspace and
    // looked up under another; without the second, going back to automatic would stay pinned.
    hint = {
      ...hint,
      workspaceId: workspaceId ?? hint.workspaceId,
      sessionId: null,
      orcaSessionId: null
    }
    await choose(workspaceId, sessionId, 'picked in the panel')
    await read('mc.select')
    if (disposed) return snapshot
    await publishStatusBar()
    if (disposed) return snapshot
    if (!disposed && panels.size > 0) {
      orca.panels.post('mc.snapshot', snapshot)
    }
    schedule()
    log(`mc: mc.select answered panel=${panelLabel(context)} choice=${sessionId ?? 'automatic'}`)
    return snapshot
  })


  /**
   * One listed session's own status, read when its fold opens. This is a display read, not a pick:
   * it changes neither the shown session nor any choice.
   */
  orca.panels.handle('mc.session', async (input, context) => {
    subscribe(context)
    await refreshSettings()
    const asked = typeof input?.sessionId === 'string' ? input.sessionId.trim() : ''
    if (asked === '') {
      return { ok: false, sessionId: null, contextPercent: null, view: null, error: 'no session id' }
    }
    const ids = sessionIdsFor(asked)
    let status
    let version = ''
    if (lastRemote !== null) {
      const now = Date.now()
      const raw = await remote.readRemote({
        hostId: lastRemote.hostId,
        workspaceId: lastRemote.workspaceId,
        workspacePath: lastRemote.workspacePath,
        params: queryParams({
          sessionId: ids[0] ?? asked,
          aliases: ids.slice(1),
          now,
          windowMs: PROJECT_WINDOW_DAYS * 86_400_000,
          limit: PROJECT_SESSION_LIMIT
        })
      })
      const panel = assembleRemotePanel(raw, {
        sessionId: ids[0] ?? asked,
        aliases: ids.slice(1),
        now,
        windowMs: PROJECT_WINDOW_DAYS * 86_400_000,
        limit: PROJECT_SESSION_LIMIT
      })
      status = panel.status
      version = panel.version ?? ''
    } else {
      const dbPath = resolveDbPath(settings.dbPath)
      status = readStatus(dbPath, { sessionId: ids[0] ?? asked, aliases: ids.slice(1) })
      version = readMcVersion(status.ok ? (status.session?.harness ?? 'pi') : 'pi')
    }
    const detail = buildSessionDetail(status, Date.now(), { version })
    if (detail.ok) {
      log(`mc: mc.session answered session=${detail.sessionId.slice(0, 8)}`)
    } else {
      log(`mc: mc.session failed session=${asked.slice(0, 8)} — ${detail.error}`)
    }
    schedule()
    return detail
  })

  /** Opens the Magic Context log in a background terminal of the workspace on screen. */
  orca.panels.handle('mc.openLog', async (input, context) => {
    subscribe(context)
    const info = lastLog
    if (info === null) {
      return { ok: false, terminalId: null, error: 'no log path is known yet', path: null, command: null }
    }
    if (typeof info.workspaceId !== 'string' || info.workspaceId === '') {
      return {
        ok: false,
        terminalId: null,
        error: `Run this command to read the log: ${info.command}`,
        path: info.path,
        command: info.command
      }
    }
    const answer = await hostCall(
      'terminal.create',
      { workspaceId: info.workspaceId, title: 'Magic Context log', command: info.command },
      'log'
    )
    const terminalId = typeof answer?.terminalId === 'string' ? answer.terminalId : null
    if (terminalId !== null) {
      log(`mc: opened the Magic Context log in terminal ${terminalId}`)
      return { ok: true, terminalId, error: null, path: info.path, command: info.command }
    }
    return {
      ok: false,
      terminalId: null,
      error: `Could not open a terminal; run this command: ${info.command}`,
      path: info.path,
      command: info.command
    }
  })
  // The manifest's status bar item is what starts this worker: read once so the item is right
  // immediately, then let the poll keep it current.
  teardown = async () => {
    disposed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    await remote.closeAll()
  }

  // Where this worker lives is the first thing to know when a panel shows nothing: the plugin host
  // machine, which is not necessarily the machine showing the panel.
  log(
    `mc: worker started on ${process.platform} (node ${process.versions.node}, pid ${process.pid}),` +
      ` capabilities=${JSON.stringify(orca.grantedCapabilities ?? [])}`
  )

  await refreshSettings()
  // The first read can be remote: resolving a paired workspace, opening a terminal and uploading
  // the helper can take well over Orca's 10 s worker-ready limit. Handlers are already registered,
  // so start the first read in the background and let Orca mark the worker ready now; the status
  // bar and the poll start when that read finishes (or never fire if the worker is deactivated).
  void (async () => {
    try {
      await read('startup')
      if (disposed) return
      await publishStatusBar()
      if (disposed) return
      schedule()
      log('mc: startup read complete')
    } catch (error) {
      if (!disposed) {
        log(
          `mc: startup read failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        )
      }
    }
  })()
}

/** Runs when Orca stops the worker: no more polling, no database handle left open. */
export async function deactivate() {
  await teardown?.()
  teardown = null
}
