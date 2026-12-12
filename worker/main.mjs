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

import { focusedAgent } from '../src/host.mjs'
import { sessionIdsFor } from '../src/host-session.mjs'
import { readStatus, resolveDbPath } from '../src/mc/read.mjs'
import { readSettings, SETTING_DEFAULTS } from '../src/settings.mjs'
import { buildSnapshot } from '../src/mc/snapshot.mjs'
import { readMcVersion } from '../src/mc/source.mjs'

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
export default async function activate(orca) {
  /** Open panel ids, each removed when Orca aborts its request signal (the panel closed). */
  const panels = new Set()
  let snapshot = null
  let timer = null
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
  let hint = { workspaceId: null, sessionId: null, terminalIds: null }
  /** What the last `agents.list` answer looked like, logged once so a wrong session is traceable. */
  let agentLine = null
  /** `undefined` until the first read, so the startup read reports whether the database is there. */
  let lastErrorLine = undefined
  let disposed = false
  /** Read failures already logged, so a poll every 5 s does not repeat the same line. */
  const loggedFailures = new Set()

  const log = (message) => {
    try {
      orca.log?.(message)
    } catch {
      // A missing logger never changes what the panel shows.
    }
  }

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
  const logHostTrouble = (method, message) => {
    if (hostTrouble.get(method) === message) {
      return
    }
    hostTrouble.set(method, message)
    log(message)
  }
  const logHostRecovered = (method) => {
    if (!hostTrouble.delete(method)) {
      return
    }
    log(`mc: ${method} answers again`)
  }

  const hostCall = async (method, params) => {
    if (typeof orca.host?.call !== 'function') {
      logHostTrouble(method, `mc: this Orca gives workers no orca.host.call, so ${method} is unavailable`)
      return undefined
    }
    if (orca.host.has?.(method) === false) {
      logHostTrouble(method, `mc: this Orca's worker host does not implement ${method}`)
      return undefined
    }
    try {
      const answer = await orca.host.call(method, params)
      logHostRecovered(method)
      return answer
    } catch (error) {
      logHostTrouble(method, `mc: ${method} failed — ${error?.message ?? String(error)}`)
      return undefined
    }
  }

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
   * One read, never throwing: a missing or unreadable database becomes a snapshot with `ok: false`.
   * The connection is opened and closed per read, so a database Magic Context renames or replaces
   * shows up as a failed read on the next poll instead of a handle onto the old file.
   *
   * The session comes from the agent Orca has focused when it can name one, so a panel opened on an
   * opencode or omp agent shows that agent's own row rather than the newest pi session.
   */
  async function read(why) {
    const dbPath = resolveDbPath(settings.dbPath)
    // The panel's own agent event is the exact answer; `agents.list` is the fallback, and the
    // diagnostics say why it had nothing — an untracked pane and a denied call look the same there.
    const listed = hint.sessionId === null ? await focusedAgent(hostCall, hint) : null
    const agent = hint.sessionId === null ? listed?.agent ?? null : { sessionId: hint.sessionId }
    const found = listed?.diagnostics ?? null
    // What Orca calls a session id is not always what Magic Context keys on (pi reports the transcript
    // file's path), so the lookup gets every form of the one id the host named.
    const ids = sessionIdsFor(agent?.sessionId)
    const rawId = typeof agent?.sessionId === 'string' ? agent.sessionId.trim() : ''
    // The log has to show both forms: an id that is really a path is exactly the case where "no row
    // for this session" is a lie, and eight characters of a path tell nobody anything.
    const agentLabel =
      ids.length === 0
        ? 'none'
        : ids[0] === rawId
          ? ids[0].slice(0, 8)
          : `${ids[0].slice(0, 8)} raw=…${rawId.slice(-40)}`
    const agentLineNow =
      `${hint.workspaceId === '-' ? '-' : (hint.workspaceId ?? '-')}` +
      ` term=${hint.terminalIds === null ? '-' : hint.terminalIds.size}` +
      ` => ${agentLabel}` +
      (found === null ? ' (event)' : ` agents=${found.rows}/${found.withSession}/${found.matched}`) +
      (found?.error === undefined ? '' : ` ${found.error}`)
    if (agentLineNow !== agentLine) {
      agentLine = agentLineNow
      log(`mc: workspace ${agentLineNow}`)
    }
    const status = readStatus(dbPath, { sessionId: ids[0] ?? null, aliases: ids.slice(1) })
    snapshot = buildSnapshot(status, Date.now(), {
      version: readMcVersion(status.ok ? (status.session?.harness ?? 'pi') : 'pi')
    })

    const line = snapshot.ok ? null : snapshot.error
    if (line !== lastErrorLine) {
      log(
        line === null
          ? `mc: context.db readable (${dbPath})`
          : `mc: context.db unavailable (${dbPath}): ${line}`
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
      await read('poll')
      await publishStatusBar()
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
    const askedWorkspace = typeof input?.workspaceId === 'string' ? input.workspaceId : null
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
    const workspaceMoved = askedWorkspace !== null && askedWorkspace !== hint.workspaceId
    // A session named for the old workspace cannot be this one's. When the same request names both,
    // the panel has already checked that they belong together, so the session stands.
    const sessionId = sessionGiven
      ? (typeof input.sessionId === 'string' ? input.sessionId : null)
      : sessionCleared || workspaceMoved
        ? null
        : hint.sessionId
    const changed =
      workspaceMoved ||
      (sessionGiven && input.sessionId !== hint.sessionId) ||
      (sessionCleared && hint.sessionId !== null) ||
      terminalsChanged
    hint = {
      workspaceId: askedWorkspace ?? hint.workspaceId,
      sessionId,
      terminalIds: askedTerminals ?? hint.terminalIds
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
    await publishStatusBar()
    if (panels.size > 0) {
      orca.panels.post('mc.snapshot', snapshot)
    }
    schedule()
    log(`mc: mc.refresh answered panel=${panelLabel(context)}`)
    return snapshot
  })

  // The manifest's status bar item is what starts this worker: read once so the item is right
  // immediately, then let the poll keep it current.
  teardown = () => {
    disposed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  // Where this worker lives is the first thing to know when a panel shows nothing: the plugin host
  // machine, which is not necessarily the machine showing the panel.
  log(
    `mc: worker started on ${process.platform} (node ${process.versions.node}, pid ${process.pid}),` +
      ` capabilities=${JSON.stringify(orca.grantedCapabilities ?? [])}`
  )

  await refreshSettings()
  await read('startup')
  await publishStatusBar()
  schedule()
}

/** Runs when Orca stops the worker: no more polling, no database handle left open. */
export async function deactivate() {
  teardown?.()
  teardown = null
}
