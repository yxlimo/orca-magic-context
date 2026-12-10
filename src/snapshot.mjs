// One read of the database turned into exactly what the panel and the status bar item show. Every
// label is produced here rather than in the panel, so the panel's tests and the worker's tests look
// at the same strings.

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
    statusLine: statusLine(status, now),
    tone: toneFor(status),
    tooltip: statusTooltip(status),
    session: null,
    counts: null
  }
  if (!session) {
    return base
  }
  return {
    ...base,
    session: {
      shortId: session.sessionId.slice(0, 8),
      source: session.source,
      harness: session.harness,
      projectPath: session.projectPath,
      lastResponseAge: ageLabel(session.lastResponseTime, now),
      contextPercent: session.usagePercentage,
      contextLabel: `${Math.round(session.usagePercentage)}%`,
      inputTokens: formatTokens(session.inputTokens),
      contextLimit: session.contextLimit > 0 ? formatTokens(session.contextLimit) : '',
      systemPromptTokens: formatTokens(session.systemPromptTokens),
      conversationTokens: formatTokens(session.conversationTokens),
      toolCallTokens: formatTokens(session.toolCallTokens),
      memoryBlockCount: session.memoryBlockCount,
      cacheTtl: session.cacheTtl,
      historian: historianState(session, now),
      historianFailures: session.historianFailureCount,
      historianLastError: session.historianLastError,
      lastTransformError: session.lastTransformError
    },
    counts: {
      compartments: session.compartmentCount,
      memories: session.memoryCount,
      sessionNotes: session.sessionNoteCount,
      smartNotes: session.readySmartNoteCount,
      pendingOps: session.pendingOpsCount
    }
  }
}
