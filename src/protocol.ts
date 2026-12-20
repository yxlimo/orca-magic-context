// The panel ↔ worker contract: one snapshot shape, declared once, so both sides type-check against
// the same thing. orca-plugin.json declares the panel and the status bar item; this file only names
// the messages between them.

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

/**
 * A tone of Magic Context's status view. Its own hosts resolve these against their theme, so the
 * view carries the role rather than a colour.
 */
export type StatusTone = 'accent' | 'text' | 'muted' | 'warning' | 'error'

/** One label/value line of a section, as Magic Context's own status view draws it. */
export type StatusRow = {
  label: string
  value: string
  tone: StatusTone
}

export type Section = {
  title: string
  /** Columns Magic Context reserves for this section's labels. */
  labelWidth: number
  rows: StatusRow[]
}

/** One category of the token bar, with its share of the context. */
export type BarSegment = {
  label: string
  tokens: number
  /** Magic Context's fixed category colour; Orca's tones cannot carry it, so it is informational. */
  color: string
  /** The same share the breakdown row prints, e.g. `18.1%`. */
  percent: string
}

export type BreakdownRow = {
  label: string
  value: string
  color: string
}

export type Warning = {
  text: string
  /** A one-line summary of what failed, when the warning has a concrete cause to show. */
  detail?: string
  tone: 'warning' | 'error'
}

/** Magic Context's own status view: title, headline, token bar, sections, warnings. */
export type View = {
  title: string
  /** The Magic Context build the data came from, e.g. `v0.49.131`; empty when unknown. */
  version: string
  headline: {
    left: { text: string; tone: StatusTone }
    right: { text: string; tone: StatusTone }
  }
  /** `160.1k / 750k usable · window 1m · 250k output reserve`, or null without window geometry. */
  windowLine: string | null
  bar: BarSegment[]
  breakdown: BreakdownRow[]
  hygiene: { label: string; value: string; tone: StatusTone } | null
  sections: Section[]
  warnings: Warning[]
}
export type ProjectView = {
  projectPath: string | null
  rows: StatusRow[]
  warnings: Warning[]
}

/** Global / user Magic Context information, outside both session folds and the project card. */
export type GlobalView = {
  title: string
  rows: StatusRow[]
  warnings: Warning[]
}
/** Where the data came from: the local host, a remote environment, or an unresolved workspace. */
export type Provenance = {
  host: string
  /** Human-readable host label, e.g. `Local host` or `Remote host nas-1`. */
  label: string
  hostShort: string
  workspaceName: string | null
  branch: string | null
  path: string | null
  project: string | null
}
/** How to open Magic Context's own log for the workspace on screen. */
export type LogEntry = {
  path: string
  command: string
  host: string
  workspaceId: string | null
}


export type Snapshot = {
  /** False when the database could not be read; the panel then shows `error`. */
  ok: boolean
  generatedAt: number
  dbPath: string
  error: string | null
  /** Reads that failed inside an otherwise readable database: a table missing, a column gone. */
  errors: { field: string; message: string }[]
  /** The status bar text, `mc: 90.1K (12%) · idle`, the same string the status bar item gets. */
  statusLine: string
  tone: Tone
  tooltip: string
  session: {
    shortId: string
    harness: string
    lastResponseAge: string
    contextPercent: number
    contextLabel: string
    /** `idle`, `historian`, or `⚠ historian failed`. */
    historian: string
    historianFailures: number
    historianLastError: string | null
    lastTransformError: string | null
  } | null
  /**
   * Why there is nothing to show, when `session` is null: `no-session-signal` (Orca named no agent
   * for this pane) or `not-written-yet` (it did, and Magic Context has no row for that session).
   */
  notice: { code: string; message: string } | null
  /** The status view the panel draws; null when there is no session to describe. */
  view: View | null
  /** Global/user Magic Context rows drawn outside both the session folds and the project card. */
  global: GlobalView | null
  /** Project-wide Magic Context rows drawn once at the bottom, outside every session fold. */
  project: ProjectView | null
  /** Why the project card is absent when a project path was expected (unknown project or failed read). */
  projectNotice: { code: string; message: string } | null
  /** Which host and workspace this snapshot describes. */
  provenance: Provenance | null
  /** Magic Context's log file for this workspace, with the command that follows it. */
  log: LogEntry | null
  /**
   * The sessions Magic Context holds for this workspace's project (from the database's
   * `session_projects` binding to the workspace's directory), with the one on screen marked. Null
   * when the project key is unknown — no list, rather than an empty one.
   */
  sessions: SessionList | null
  /**
   * How the session id was obtained — `picked`, `event`, `context` (this panel's workspace) or
   * `focused` (the focused workspace, used when Orca does not know this panel's). Shown next to the
   * id so a session the host never named does not pass for one it did.
   */
  sessionSource: SessionSource | null
  /**
   * Orca's own id for the same conversation (what Orca's tab reference shows), when the event that
   * named the session carried a `paneKey`. `null` means Orca did not say — not that there is none.
   */
  orcaSessionId: string | null
  /**
   * Set only when the worker followed a focus move the panel was never told about; the panel clears
   * its own workspace hint to match. Null otherwise.
   */
  workspaceReset: {
    /** Terminal ids of the workspace the worker now follows. */
    terminalIds: string[]
    /** The workspace id the panel last reported; a panel that already moved on ignores this reset. */
    fromWorkspaceId: string | null
  } | null
}

/** Where a session id came from. `focused` is the one that is not the host naming this panel's agent. */
export type SessionSource = 'picked' | 'event' | 'context' | 'focused' | 'remote'

/** One session Magic Context holds in this project. */
export type SessionRow = {
  /** Magic Context's id for the session, the one the database is keyed by. */
  id: string
  shortId: string
  harness: string | null
  /** How long ago the session's last response was: `just now`, `3m ago`, `2d ago`. */
  age: string
  /** The Orca tab name / session history title. Null when Orca could not name it. */
  title: string | null
  /** Where the title came from: an open Orca tab, Agent Session History, or nowhere. */
  titleSource: 'open' | 'history' | 'none'
  /** Whether the numbers on screen describe this session. */
  current: boolean
}

export type SessionList = {
  /** Magic Context's project identity for the workspace's directory, e.g. `git:<sha>` or `dir:<hash>`. */
  project: string
  /** How the key was obtained: the workspace's directory, or the on-screen session's own binding. */
  from: 'workspace' | 'session' | null
  /** The window the list covers, in days: sessions older than this are not listed. */
  windowDays: number
  rows: SessionRow[]
  /** How many sessions in the window the list left out (newest are shown). */
  more: number
}
/**
 * What a panel knows about itself when it asks. All optional: a panel with none of it still gets an
 * answer (and, with no `sessionId`, the notice saying why there is nothing to show).
 */
export type SnapshotRequest = {
  /** The workspace's id, when Orca keeps one for it (path-free `identity:`/`folder:` forms only). */
  /**
   * The workspace's id when Orca keeps one for it (path-free `identity:`/`folder:` forms only), or
   * `null` when a workspace report reached the panel but its raw id was stripped from the frame (a
   * project switch to/from a path-bearing workspace). `null` is authoritative: forget the old
   * workspace. Absent means "no news" and keeps what the worker already knows.
   */
  workspaceId?: string | null
  /**
   * The agent's own session id, from `agent.status.changed`: the exact session to describe. `null`
   * means the event named no session this panel can vouch for and the old event session is dropped;
   * absent means "no news".
   */
  sessionId?: string | null
  /** The panes of the panel's workspace, used to check an `agents.list` answer against them. */
  terminalIds?: string[]
  /** The path-free branch and display name of the workspace report, used to match a stripped remote id. */
  branch?: string | null
  displayName?: string | null
  /**
   * Orca's own id for the same conversation, parsed out of the event's `paneKey`. `agents.list` rows
   * carry no `paneKey`, so this is absent whenever the session did not come from an event — the panel
   * then says `Orca —` instead of guessing.
   */
  orcaSessionId?: string | null
}

/** The person picking a session in the panel. `sessionId: null` goes back to the automatic answer. */
export type SelectRequest = {
  /**
   * The workspace the choice belongs to; the worker falls back to the one it already knows. `null`
   * explicitly pins the choice to the focused workspace when the panel has no path-free id.
   */
  workspaceId?: string | null
  sessionId: string | null
}
/** Asks for one listed session's own Magic Context status (lazy, when its fold opens). */
export type SessionRequest = {
  sessionId: string
}

/** One session's status for its fold; project-wide rows are not repeated here. */
export type SessionDetail = {
  ok: boolean
  sessionId: string | null
  harness?: string
  contextPercent: number | null
  view: View | null
  error: string | null
}
/** Result of asking the worker to open the log in a background terminal. */
export type OpenLogResult = {
  ok: boolean
  terminalId: string | null
  error: string | null
  path: string | null
  command: string | null
}
declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginRequests {
    /** The current snapshot; asks the worker to start if it is not running. */
    'mc.snapshot': { input: SnapshotRequest; output: Snapshot }
    /** Reads the database again now, answers with the new snapshot and pushes it to every panel. */
    'mc.refresh': { input: SnapshotRequest; output: Snapshot }
    /**
     * Picks the session to show (`sessionId: null` goes back to the automatic answer). Outranks both
     * the automatic rule and incoming events, and is remembered per workspace.
     */
    'mc.select': { input: SelectRequest; output: Snapshot }
    /** Reads one listed session's own status for its unfolded panel item. */
    'mc.session': { input: SessionRequest; output: SessionDetail }
    /** Opens Magic Context's log for the workspace on screen in a background terminal. */
    'mc.openLog': { input: Record<string, never>; output: OpenLogResult }
  }
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginPanelEvents {
    /** Pushed by the worker on every poll. */
    'mc.snapshot': Snapshot
  }
}
