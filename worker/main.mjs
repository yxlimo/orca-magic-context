// The plugin's own worker. It is the only part that touches Magic Context's database: it polls,
// turns each read into a snapshot, pushes that to every open panel and keeps the status bar item
// current. It stops polling entirely when the status bar item is off and no panel is open.

import { focusedAgent } from '../src/host.mjs'
import { readStatus, resolveDbPath } from '../src/read.mjs'
import { readSettings, SETTING_DEFAULTS } from '../src/settings.mjs'
import { buildSnapshot } from '../src/snapshot.mjs'

/** The status bar item this worker updates; it matches `contributes.statusBarItems[0].id`. */
const STATUS_BAR_ID = 'context'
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
  let lastErrorLine = null
  let disposed = false

  const log = (message) => {
    try {
      orca.log?.(message)
    } catch {
      // A missing logger never changes what the panel shows.
    }
  }

  /**
   * One read, never throwing: a missing or unreadable database becomes a snapshot with `ok: false`.
   * The connection is opened and closed per read, so a database Magic Context renames or replaces
   * shows up as a failed read on the next poll instead of a handle onto the old file.
   *
   * The session comes from the agent Orca has focused when it can name one, so a panel opened on an
   * opencode or omp agent shows that agent's own row rather than the newest pi session.
   */
  async function read() {
    const agent = await focusedAgent(orca)
    snapshot = buildSnapshot(
      readStatus(resolveDbPath(settings.dbPath), { sessionId: agent?.sessionId })
    )
    const line = snapshot.ok ? null : snapshot.error
    if (line !== lastErrorLine) {
      log(line === null ? 'context.db readable' : `context.db unavailable: ${line}`)
      lastErrorLine = line
    }
    return snapshot
  }

  async function publishStatusBar() {
    if (typeof orca.statusBar?.update !== 'function') {
      return
    }
    if (settings.statusBar === false) {
      if (statusBarVisible !== false) {
        await orca.statusBar.update({ id: STATUS_BAR_ID, visible: false })
        statusBarVisible = false
      }
      return
    }
    await orca.statusBar.update({
      id: STATUS_BAR_ID,
      text: snapshot.statusLine,
      tone: snapshot.tone,
      tooltip: snapshot.tooltip,
      visible: true
    })
    statusBarVisible = true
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
      settings = await readSettings(orca)
      await read()
      await publishStatusBar()
      if (panels.size > 0) {
        orca.panels.post('mc.snapshot', snapshot)
      }
    } catch (error) {
      log(`poll failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      schedule()
    }
  }

  /** A panel is watching: remember it until its request signal aborts. */
  function subscribe(context) {
    const panel = typeof context?.panel === 'string' ? context.panel : null
    if (panel === null || panels.has(panel)) {
      return
    }
    panels.add(panel)
    context.signal?.addEventListener('abort', () => {
      panels.delete(panel)
      schedule()
    })
  }

  /** Answers a panel with a snapshot, reading again when the last one is older than STALE_MS. */
  async function snapshotFor(context) {
    subscribe(context)
    settings = await readSettings(orca)
    if (snapshot === null || Date.now() - snapshot.generatedAt > STALE_MS) {
      await read()
    }
    await publishStatusBar()
    schedule()
    return snapshot
  }

  orca.panels.handle('mc.snapshot', async (_input, context) => snapshotFor(context))

  orca.panels.handle('mc.refresh', async (_input, context) => {
    subscribe(context)
    settings = await readSettings(orca)
    await read()
    await publishStatusBar()
    if (panels.size > 0) {
      orca.panels.post('mc.snapshot', snapshot)
    }
    schedule()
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

  settings = await readSettings(orca)
  await read()
  await publishStatusBar()
  schedule()
}

/** Runs when Orca stops the worker: no more polling, no database handle left open. */
export async function deactivate() {
  teardown?.()
  teardown = null
}
