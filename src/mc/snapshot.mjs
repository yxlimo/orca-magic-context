// One read of the database turned into exactly what the panel and the status bar item show. Every
// label and number is produced here rather than in the panel, so the panel's tests and the worker's
// tests look at the same strings.
//
// The sections mirror Magic Context's own sidebar (packages/plugin/src/tui/slots/sidebar-content.tsx)
// so the two read the same way. What that sidebar takes from the running plugin — the effective
// execute threshold from config, the live tail-hygiene scan, the m[0] token attribution — is not in
// the database, so it is not shown at all rather than approximated.

import { formatTokens, historianState, statusLine, statusTooltip, toneFor } from './text.mjs'

/** `just now`, `3m ago`, `2h ago`, `4d ago` — coarse on purpose: the panel refreshes every few seconds. */
export function ageLabel(timestamp, now) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return 'unknown'
  }
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000))
  if (seconds < 60) {
    return 'just now'
  }
  if (seconds < 3600) {
    return `${Math.round(seconds / 60)}m ago`
  }
  if (seconds < 86_400) {
    return `${Math.round(seconds / 3600)}h ago`
  }
  return `${Math.round(seconds / 86_400)}d ago`
}

/** A count, or `—` when the read failed: never a zero standing in for "could not read". */
const num = (value) => (Number.isFinite(value) ? String(value) : '—')
/** A token count, formatted the way Magic Context formats its own. */
const tokens = (value) => (Number.isFinite(value) ? formatTokens(value) : '—')

function section(title, rows) {
  return { title, rows }
}

/**
 * JSON has no `undefined`. Orca parses every panel answer with its own JSON schema, so a row that
 * carries `note: undefined` makes the whole snapshot "answered with a non-JSON value" — the panel
 * then shows nothing at all. Dropping the key is the only safe shape: a key that is absent reads
 * the same as one set to undefined for every consumer, and survives the wire.
 */
function withoutUndefined(value) {
  if (Array.isArray(value)) {
    return value.map(withoutUndefined)
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  const out = {}
  for (const [key, inner] of Object.entries(value)) {
    if (inner !== undefined) {
      out[key] = withoutUndefined(inner)
    }
  }
  return out
}

/** Every section the panel draws, in the order Magic Context's sidebar draws them. */
function buildSections(session, now) {
  const counts = session.counts
  const tags = counts.tags
  const pending = counts.pendingOps
  const historian = counts.historian
  const toolDefs = counts.toolDefinitions
  const dream = counts.dream
  const latest = counts.latestCompartment

  const sections = [
    section('System', [
      { label: 'Harness', value: session.harness || '—' },
      { label: 'Model', value: session.modelKey ?? '—' },
      {
        label: 'Context limit',
        value: session.contextLimit > 0 ? formatTokens(session.contextLimit) : '—',
        note: session.contextLimitProvenance ?? undefined
      },
      { label: 'Cache TTL', value: session.cacheTtl },
      { label: 'System prompt', value: tokens(session.systemPromptTokens) }
    ]),

    section('Context', [
      { label: 'Used', value: `${session.usagePercentage.toFixed(1)}%` },
      {
        label: 'Input',
        value: session.contextLimit > 0
          ? `${tokens(session.inputTokens)} / ${tokens(session.contextLimit)}`
          : tokens(session.inputTokens)
      },
      { label: 'New work', value: tokens(session.newWorkTokens) },
      { label: 'Total input', value: tokens(session.totalInputTokens) },
      { label: 'Protected', value: tokens(session.protectedTokens) },
      {
        label: 'Boundary',
        value: session.boundaryOrdinal === null ? '—' : `ordinal ${session.boundaryOrdinal}`
      },
      { label: 'Threshold hits', value: num(session.executeThresholdHits) }
    ]),

    section('Compartments', [
      { label: 'Count', value: num(counts.compartments) },
      {
        label: 'Latest',
        value: latest === null ? '—' : `#${latest.sequence} ${latest.title}`.trim()
      },
      { label: 'Latest age', value: latest === null ? '—' : ageLabel(latest.createdAt, now) }
    ]),

    section('Memories', [
      { label: 'Active (project)', value: num(counts.memories) },
      { label: 'In memory block', value: num(session.memoryBlockCount) },
      { label: 'Session facts', value: num(counts.sessionFacts) },
      { label: 'Session notes', value: num(counts.sessionNotes) },
      { label: 'Smart notes', value: num(counts.smartNotes) }
    ]),

    section('User Profile', [
      { label: 'Version', value: num(counts.profileVersion) },
      {
        label: 'Cached m0',
        // 0 is Magic Context's "no m0 built yet", not version zero: a version number that never
        // existed reads as a real value and sends you looking for a bug that is not there.
        value: session.cachedProfileVersion ? String(session.cachedProfileVersion) : '—',
        note:
          counts.profileVersion === null || session.cachedProfileVersion === null
            ? undefined
            : session.cachedProfileVersion === counts.profileVersion
              ? undefined
              : 'stale: profile changed since m0 was built'
      },
      { label: 'Tokens', value: '—', note: 'measured inside Magic Context, not stored' }
    ]),

    section('Conversation', [
      { label: 'Conversation', value: tokens(session.conversationTokens) },
      { label: 'Tool calls', value: tokens(session.toolCallTokens) }
    ]),

    section('Tool Defs', [
      {
        label: 'Schema cost',
        value: toolDefs === null ? '—' : tokens(toolDefs.tokens),
        // A measurement taken for another model is not this session's schema cost: say so, because
        // the number is otherwise indistinguishable from a current one.
        note:
          toolDefs === null
            ? 'not measured yet'
            : `${toolDefs.tools} tools, ${toolDefs.model}` +
              (session.modelKey !== null && !session.modelKey.endsWith(toolDefs.model)
                ? ' (measured for a different model)'
                : '')
      },
      { label: 'Measured', value: toolDefs === null ? '—' : ageLabel(toolDefs.recordedAt, now) }
    ]),

    section('Tags', [
      { label: 'Total', value: tags === null ? '—' : num(tags.total) },
      { label: 'Active', value: tags === null ? '—' : num(tags.counts.active) },
      { label: 'Dropped', value: tags === null ? '—' : num(tags.counts.dropped) },
      { label: 'Compacted', value: tags === null ? '—' : num(tags.counts.compacted) }
    ]),

    section('Reductions', [
      {
        label: 'Pending',
        value: pending === null ? '—' : num(pending.total),
        note:
          pending === null || pending.byOperation.length === 0
            ? undefined
            : pending.byOperation.map((entry) => `${entry.operation} ${entry.count}`).join(', ')
      },
      { label: 'Dropped tokens', value: tags === null ? '—' : tokens(tags.tokens.dropped) }
    ]),

    section('Historian', [
      {
        label: 'Runs',
        value: historian === null ? '—' : `${historian.runs.success} ok, ${historian.runs.failed} failed`,
        note: historian === null ? undefined : `${historian.runs.noop} noop`
      },
      {
        label: 'Last run',
        value:
          historian === null || historian.lastRun === null
            ? '—'
            : `${historian.lastRun.status} · ${ageLabel(historian.lastRun.at, now)}`,
        note: historian?.lastRun?.failureReason ?? undefined
      }
    ]),

    section('Dreamer', [
      {
        label: 'Last run',
        value: dream === null ? '—' : ageLabel(dream.finishedAt, now),
        note: dream === null ? 'never ran for this project' : undefined
      },
      {
        label: 'Tasks',
        value: dream === null ? '—' : `${dream.tasksSucceeded} ok, ${dream.tasksFailed} failed`
      },
      {
        label: 'Smart notes',
        value: dream === null ? '—' : `${dream.smartNotesSurfaced} surfaced, ${dream.smartNotesPending} pending`
      }
    ])
  ]

  return sections
}

/**
 * The snapshot the panel renders and the status bar mirrors. It carries no raw database rows: a
 * session's text, memories and notes are never read, only counted.
 */
export function buildSnapshot(status, now = Date.now()) {
  const session = status.ok ? status.session : null
  const base = {
    ok: status.ok,
    generatedAt: now,
    dbPath: status.dbPath,
    error: status.ok ? null : status.error,
    errors: status.errors ?? [],
    statusLine: statusLine(status, now),
    tone: toneFor(status),
    tooltip: statusTooltip(status),
    session: null,
    sections: []
  }
  if (!session) {
    return withoutUndefined(base)
  }
  return withoutUndefined({
    ...base,
    session: {
      shortId: session.sessionId.slice(0, 8),
      /** `agent`: the agent Orca has focused. `recent`: no agent to ask, so the newest session. */
      source: session.source,
      harness: session.harness,
      projectPath: session.projectPath,
      lastResponseAge: ageLabel(session.lastResponseTime, now),
      contextPercent: session.usagePercentage,
      contextLabel: `${Math.round(session.usagePercentage)}%`,
      historian: historianState(session, now),
      historianFailures: session.historianFailureCount,
      historianLastError: session.historianLastError,
      lastTransformError: session.lastTransformError
    },
    sections: buildSections(session, now)
  })
}
