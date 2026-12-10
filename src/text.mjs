// Text for the status bar item and the panel, using Magic Context's own formats so the two agree:
// the status line is `mc: <input tokens> (<percentage>%) · <historian state>`, exactly what
// packages/pi-plugin/src/status-line.ts renders into Pi's footer.

/** A recent historian failure outranks the idle state, the way Magic Context's own status line counts it. */
const RECENT_FAILURE_MS = 60_000

/** One decimal, with a trailing `.0` dropped: Magic Context's own trim1. */
function trim1(n) {
  const rounded = n.toFixed(1)
  return rounded.endsWith('.0') ? rounded.slice(0, -2) : rounded
}

/** 4300 → `4.3K`, 1_250_000 → `1.3M`, small numbers stay plain. Magic Context's own fmt. */
export function formatTokens(n) {
  if (!Number.isFinite(n)) {
    return '--'
  }
  const abs = Math.abs(n)
  if (abs >= 1_000_000) {
    return `${trim1(n / 1_000_000)}M`
  }
  if (abs >= 1_000) {
    return `${trim1(n / 1_000)}K`
  }
  return String(Math.round(n))
}

/**
 * `historian` while a compartment pass runs, `⚠ historian failed` for a minute after a failure,
 * otherwise `idle`. Magic Context also renders `recomp` there, but only a live in-process session
 * knows about a running recomposition, so this reader never claims it.
 */
export function historianState(session, now = Date.now()) {
  if (!session) {
    return 'idle'
  }
  if (session.historianFailureCount > 0 && session.historianLastFailureAt > 0) {
    const age = now - session.historianLastFailureAt
    if (age >= 0 && age < RECENT_FAILURE_MS) {
      return '⚠ historian failed'
    }
  }
  return session.compartmentInProgress ? 'historian' : 'idle'
}

/**
 * The status bar text: `mc: 90.1K (12%) · idle`. With no session row the tokens and percentage are
 * unknown, and it reads `mc: -- (--) · idle` — the same dashes Magic Context uses.
 */
export function statusLine(status, now = Date.now()) {
  const session = status?.ok === true ? status.session : null
  if (!session) {
    const state = status?.ok === false ? 'no database' : 'no session'
    return `mc: -- (--) · ${state}`
  }
  const tokens = Number.isFinite(session.inputTokens) ? formatTokens(session.inputTokens) : '--'
  const percentage = Number.isFinite(session.usagePercentage)
    ? `${Math.round(session.usagePercentage)}%`
    : '--'
  return `mc: ${tokens} (${percentage}) · ${historianState(session, now)}`
}

/** The orca status bar tone: `danger` at 85% and above, `warning` at 70%, otherwise neutral. */
export function toneFor(status) {
  const percentage = status?.ok === true ? (status.session?.usagePercentage ?? 0) : 0
  if (!status?.ok) {
    return 'neutral'
  }
  if (percentage >= 85) {
    return 'danger'
  }
  return percentage >= 70 ? 'warning' : 'neutral'
}

/** The tooltip under the status bar item: what the numbers came from, or why there are none. */
export function statusTooltip(status) {
  if (!status) {
    return 'Magic Context: reading context.db'
  }
  if (!status.ok) {
    return `Magic Context: ${status.dbPath} — ${status.error}`
  }
  if (!status.session) {
    return `Magic Context: no session in ${status.dbPath}`
  }
  const session = status.session
  const limit = session.contextLimit > 0 ? ` of ${formatTokens(session.contextLimit)}` : ''
  return `Magic Context: ${session.harness || 'session'} ${session.sessionId.slice(0, 8)} — ${formatTokens(session.inputTokens)}${limit} input tokens`
}
