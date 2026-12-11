// The panel ↔ worker contract: one snapshot shape, declared once, so both sides type-check against
// the same thing. orca-plugin.json declares the panel and the status bar item; this file only names
// the messages between them.

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

/** One label/value line, as Magic Context's own sidebar draws them. */
export type Row = {
  label: string
  value: string
  /** A second, dimmer line: where the number came from, or why it is missing. */
  note?: string
}

export type Section = {
  title: string
  rows: Row[]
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
    /** `agent`: the agent Orca has focused. `recent`: no agent to ask, so the newest session. */
    source: 'agent' | 'recent'
    harness: string
    projectPath: string | null
    lastResponseAge: string
    contextPercent: number
    contextLabel: string
    /** `idle`, `historian`, or `⚠ historian failed`. */
    historian: string
    historianFailures: number
    historianLastError: string | null
    lastTransformError: string | null
  } | null
  sections: Section[]
}

export type SnapshotRequest = Record<string, never>

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginRequests {
    /** The current snapshot; asks the worker to start if it is not running. */
    'mc.snapshot': { input: SnapshotRequest; output: Snapshot }
    /** Reads the database again now, answers with the new snapshot and pushes it to every panel. */
    'mc.refresh': { input: SnapshotRequest; output: Snapshot }
  }
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginPanelEvents {
    /** Pushed by the worker on every poll. */
    'mc.snapshot': Snapshot
  }
}
