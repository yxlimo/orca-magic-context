// The status view: the same sections, rows, labels, order and tones Magic Context's own
// `/ctx-status` shows, so the panel and Magic Context cannot disagree about what a status contains.
//
// Copied from packages/plugin/src/shared/status-view.ts (the one model every Magic Context host
// renders). Keep the row order and the label strings identical: they are what a user compares
// against Magic Context's own view. The only divergence is that a number this plugin cannot read is
// `null` here and prints as a dash, where Magic Context always has the value.

/** Theme-independent colour role, resolved by the panel against Orca's palette. */
export const TONES = {
  accent: 'accent',
  text: 'text',
  muted: 'muted',
  warning: 'warning',
  error: 'error'
}

/**
 * Fixed category colours, shared with Magic Context's bar and sidebar: the colours identify a
 * context category, so they must not follow a theme.
 */
export const CATEGORY_COLORS = {
  system: '#60a5fa',
  docs: '#38bdf8',
  compartments: '#a78bfa',
  facts: '#34d399',
  memories: '#4ade80',
  profile: '#c084fc',
  conversation: '#f87171',
  toolCalls: '#fb923c',
  toolDefs: '#f472b6'
}

/** Compact token count, e.g. 623K. Magic Context prints one spelling; so does this. */
export function formatTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return String(value)
}

export function formatBytes(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (value >= 1_048_576) return `${(value / 1_048_576).toFixed(1)} MB`
  if (value >= 1_024) return `${Math.round(value / 1_024)} KB`
  return `${value} B`
}

export function formatRelativeTime(timestamp, now) {
  const elapsed = now - timestamp
  if (elapsed < 60_000) return 'just now'
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m ago`
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h ago`
  return `${Math.floor(elapsed / 86_400_000)}d ago`
}

/** Remaining cache lifetime as one value, never a sentence: `4m 12s`, `38s`. */
export function formatRemaining(milliseconds) {
  const totalSeconds = Math.max(0, Math.round(milliseconds / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes === 0) return `${seconds}s`
  if (minutes < 60) return `${minutes}m ${seconds}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** Execute-threshold percentage: an integer renders bare, anything else to one decimal. */
export function formatThresholdPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  const rounded = Math.round(value)
  if (Math.abs(value - rounded) < 0.05) return String(rounded)
  return value.toFixed(1)
}

/** `1.5m`-style compact count for the window line. */
export function formatCompactTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (Math.abs(value) >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`
  }
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  return String(value)
}

function dash(value) {
  return value === null || value === undefined ? '—' : value
}

function pressureTone(usagePercentage) {
  if (usagePercentage >= 80) return TONES.error
  if (usagePercentage >= 65) return TONES.warning
  return TONES.accent
}

function compactionEnabled(source) {
  if (source.compaction_enabled === false) return false
  if (source.compactionEnabled === false) return false
  return true
}

/** Bar segments: one per category that carries tokens, in Magic Context's order and colours. */
export function barSegments(source) {
  const segments = []
  const push = (label, tokens, color) => {
    if (typeof tokens === 'number' && tokens > 0) segments.push({ label, tokens, color })
  }
  push('System', source.systemPromptTokens, CATEGORY_COLORS.system)
  push('Docs', source.docsTokens, CATEGORY_COLORS.docs)
  if (compactionEnabled(source)) {
    push(`Compartments (${dash(source.compartmentCount)})`, source.compartmentTokens, CATEGORY_COLORS.compartments)
  }
  push('Facts', source.factTokens, CATEGORY_COLORS.facts)
  push(`Memories (${dash(source.memoryBlockCount)})`, source.memoryTokens, CATEGORY_COLORS.memories)
  push('User Profile', source.profileTokens, CATEGORY_COLORS.profile)
  push('Conversation', source.conversationTokens, CATEGORY_COLORS.conversation)
  push('Tool Calls', source.toolCallTokens, CATEGORY_COLORS.toolCalls)
  push('Tool Defs', source.toolDefinitionTokens, CATEGORY_COLORS.toolDefs)
  return segments
}

/**
 * Integer column widths for the breakdown bar, summing exactly to the width.
 *
 * Copied from Magic Context: round each share down, then hand the leftover columns to the largest
 * fractional remainders, and keep one column for every non-empty category. Rounding each segment on
 * its own leaves the bar short of its container, which paints as blank cells between coloured runs.
 */
export function distributeBarWidths(tokens, totalWidth) {
  const width = Math.max(0, Math.floor(totalWidth))
  if (tokens.length === 0) return []
  if (width === 0) return tokens.map(() => 0)
  const weights = tokens.map((value) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
  )
  const total = weights.reduce((sum, value) => sum + value, 0)
  if (total <= 0) {
    const base = Math.floor(width / tokens.length)
    const remainder = width - base * tokens.length
    return tokens.map((_value, index) => base + (index < remainder ? 1 : 0))
  }
  const floors = weights.map((weight) => (weight > 0 ? 1 : 0))
  const assigned = floors.reduce((sum, value) => sum + value, 0)
  if (assigned > width) {
    let remaining = width
    return floors.map((value) => {
      if (value === 0 || remaining === 0) return 0
      remaining -= 1
      return 1
    })
  }
  const remaining = width - assigned
  const exact = weights.map((weight) => (weight / total) * remaining)
  const shares = exact.map((value) => Math.floor(value))
  let leftover = remaining - shares.reduce((sum, value) => sum + value, 0)
  const byRemainder = exact
    .map((value, index) => ({
      index,
      fraction: value - Math.floor(value),
      weight: weights[index] ?? 0
    }))
    .sort((a, b) => b.fraction - a.fraction || b.weight - a.weight || a.index - b.index)
  for (const entry of byRemainder) {
    if (leftover <= 0) break
    shares[entry.index] = (shares[entry.index] ?? 0) + 1
    leftover -= 1
  }
  return floors.map((value, index) => value + (shares[index] ?? 0))
}

function tagRows(source) {
  const authoritative = source.tagCountsAuthoritative !== false
  // A count the database could not answer prints as a dash, the same way every other unknown does.
  const active =
    source.activeTags === null || source.activeTags === undefined
      ? '—'
      : `${source.activeTags} (~${formatBytes(source.activeBytes)})`
  return [
    {
      label: 'Active',
      value: authoritative ? active : 'n/a (module total only)',
      tone: TONES.text
    },
    {
      label: 'Dropped',
      value: authoritative ? dash(source.droppedTags) : 'n/a (module total only)',
      tone: TONES.text
    },
    { label: 'Total', value: dash(source.totalTags), tone: TONES.muted }
  ]
}

function cacheRows(source, now) {
  const configured =
    typeof source.cacheTtlText === 'string'
      ? source.cacheTtlText
      : `${source.cacheTtl} (session)`
  const neverExpires =
    source.cacheNeverExpires === true ||
    source.cacheRemainingMs === Number.POSITIVE_INFINITY ||
    source.cacheRemainingMs < 0
  const threshold = `${formatThresholdPercent(source.executeThreshold)}%`
  const rows = [
    { label: 'Configured', value: configured, tone: TONES.text },
    {
      label: 'Last response',
      value: source.lastResponseTime > 0 ? formatRelativeTime(source.lastResponseTime, now) : 'never',
      tone: TONES.text
    }
  ]
  if (!neverExpires) {
    rows.push({
      label: 'Remaining',
      value: source.cacheExpired ? 'expired' : formatRemaining(source.cacheRemainingMs),
      tone: source.cacheExpired ? TONES.warning : TONES.muted
    })
  }
  rows.push({ label: 'Auto-execute', value: `at ≥${threshold}`, tone: TONES.muted })
  return rows
}


function historyRows(source, now) {
  const rows = [
    {
      label: 'History block',
      value: `~${formatTokens(source.historyBlockTokens)} tok`,
      tone: TONES.text
    }
  ]
  if (source.compressionBudget !== null && source.compressionBudget !== undefined) {
    rows.push({
      label: 'Budget',
      value: `~${formatTokens(source.compressionBudget)} tok (${dash(source.compressionUsage)} used)`,
      tone: TONES.text
    })
  }
  return rows
}

function knowledgeSections(source, now) {
  const rows = [{ label: 'Notes', value: String(source.sessionNoteCount ?? 0), tone: TONES.muted }]
  if ((source.archivedCompartmentCount ?? 0) > 0) {
    rows.push({
      label: 'Archived compartments',
      value: String(source.archivedCompartmentCount),
      tone: TONES.muted
    })
  }
  return [{ title: 'Knowledge', labelWidth: 23, rows }]
}

/**
 * Section order is also the reading order: a host with room draws them in two columns (even indices
 * left, odd right), a narrow one draws the same list in one column.
 */
export function statusSections(source, now) {
  if (!compactionEnabled(source)) return knowledgeSections(source, now)
  return [
    { title: 'Tags', labelWidth: 8, rows: tagRows(source) },
    {
      title: 'Reductions',
      labelWidth: 19,
      rows: [
        {
          label: 'Execute threshold',
          value: `${formatThresholdPercent(source.executeThreshold)}%${
            source.executeThresholdClamped ? '*' : ''
          }`,
          tone: TONES.text
        },
        {
          label: 'Last reduce anchor',
          value: `${formatTokens(source.lastNudgeTokens)} tok`,
          tone: TONES.text
        }
      ]
    },
    {
      title: 'Pending Queue',
      labelWidth: 8,
      rows: [
        {
          label: 'Drops',
          value: dash(source.pendingOpsCount),
          tone: source.pendingOpsCount > 0 ? TONES.warning : TONES.muted
        },
        {
          label: 'Marker',
          value: source.compactionMarker?.code
            ? `${source.compactionMarker.code} · ${source.compactionMarker.attempts} attempts · ${
                source.compactionMarker.lastError ?? 'unknown error'
              }`
            : 'healthy',
          tone: source.compactionMarker?.code ? TONES.warning : TONES.muted
        }
      ]
    },
    {
      title: 'Context Details',
      labelWidth: 15,
      rows: [
        { label: 'Protected tags', value: dash(source.protectedTagCount), tone: TONES.muted },
        { label: 'Subagent', value: source.isSubagent ? 'yes' : 'no', tone: TONES.muted },
        {
          label: 'Denominator',
          // No window known at all: a denominator of "0 tokens" would read as a real number.
          value: source.contextLimit > 0 ? `${Math.round(source.contextLimit)} tokens` : '—',
          tone: TONES.muted
        },
        { label: 'Window source', value: dash(source.windowSource), tone: TONES.muted }
      ]
    },
    { title: 'Cache TTL', labelWidth: 14, rows: cacheRows(source, now) },
    { title: 'History Compression', labelWidth: 14, rows: historyRows(source, now) },
    {
      title: 'Memory',
      labelWidth: 9,
      rows: [
        {
          label: 'Memory injected (this session)',
          value: String(source.memoryBlockCount),
          tone: TONES.muted
        }
      ]
    }
  ]
}

/** The headline: pressure against the threshold on the left, the absolute count on the right. */
function headline(source) {
  const off = !compactionEnabled(source)
  const tone = off ? TONES.accent : pressureTone(source.usagePercentage)
  const left = off
    ? source.contextLimit > 0
      ? `Context: ${((source.inputTokens / source.contextLimit) * 100).toFixed(1)}% · native compaction`
      : 'Context: unknown · native compaction'
    : `${source.usagePercentage.toFixed(1)}% / ${formatThresholdPercent(source.executeThreshold)}%${
        source.executeThresholdClamped ? '*' : ''
      }`
  return {
    left: { text: left, tone },
    right: {
      text: `${formatTokens(source.inputTokens)} / ${
        source.contextLimit > 0 ? formatTokens(source.contextLimit) : '?'
      } tokens`,
      tone
    }
  }
}

/** The window derivation line, when the window geometry is known. */
function windowLine(source) {
  if (source.windowGeometry === null || source.windowGeometry === undefined) return null
  const { usableSoft, window, reserve, reserveSource } = source.windowGeometry
  const reserveLabel =
    reserveSource === 'wall_margin'
      ? 'wall margin'
      : reserveSource === 'none'
        ? 'reserve'
        : 'output reserve'
  return `${formatCompactTokens(source.inputTokens)} / ${formatCompactTokens(
    usableSoft
  )} usable · window ${formatCompactTokens(window)} · ${formatCompactTokens(reserve)} ${reserveLabel}`
}

/**
 * The whole view. `version` is the Magic Context build this data came from, so a row that looks
 * wrong can be tied to the version that wrote it.
 */
export function buildStatusView(source, { now = Date.now(), version = '' } = {}) {
  const segments = barSegments(source)
  const total = source.inputTokens > 0 ? source.inputTokens : 1
  return {
    title: '⚡ Magic Context Status',
    version: version === '' ? '' : `v${version}`,
    headline: headline(source),
    windowLine: windowLine(source),
    bar: segments.map((segment) => ({
      ...segment,
      percent: `${((segment.tokens / total) * 100).toFixed(1)}%`
    })),
    breakdown: segments.map((segment) => ({
      label: segment.label,
      value: `${formatTokens(segment.tokens)} (${((segment.tokens / total) * 100).toFixed(1)}%)`,
      color: segment.color
    })),
    hygiene: source.tailHygiene
      ? {
          label: 'Hygiene',
          value:
            `${(source.tailHygiene.severity * 100).toFixed(1)}% · ` +
            `${source.tailHygiene.u.toLocaleString()} / ${source.tailHygiene.t.toLocaleString()} tok`,
          tone: source.tailHygiene.evaluable ? TONES.accent : TONES.warning
        }
      : null,
    sections: statusSections(source, now),
    warnings: []
  }
}

/**
 * The project-wide half of Magic Context's information: memories, smart notes and dream runs that
 * belong to the project, not to whichever conversation is on screen. Drawn once at the bottom of
 * the panel, never inside a session's fold.
 */
export function buildProjectView(project, { now = Date.now() } = {}) {
  if (project === null || project === undefined) return null
  const countText = (value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '—')
  const clip = (text, max = 120) => {
    const value = String(text ?? '')
    return value.length > max ? `${value.slice(0, max - 1)}…` : value
  }
  const docsValue = (() => {
    const files = project.projectDocsFiles
    const version = project.projectDocsVersion
    if (typeof files !== 'number' && typeof version !== 'number') return '—'
    const filesText = typeof files === 'number' && Number.isFinite(files) ? `${files} files` : '— files'
    const versionText = typeof version === 'number' && Number.isFinite(version) ? `v${version}` : 'v—'
    return `${filesText} · ${versionText}`
  })()
  const categoriesValue = (() => {
    const categories = project.memoryCategories
    if (categories === null || categories === undefined) return '—'
    if (!Array.isArray(categories) || categories.length === 0) return 'none'
    return categories
      .filter((entry) => entry && typeof entry.category === 'string')
      .map((entry) => `${entry.category} ${entry.count}`)
      .join(' · ')
  })()
  const importanceValue = (() => {
    const importance = project.memoryImportance
    if (importance === null || importance === undefined) return '—'
    const bands = importance.bands ?? {}
    const parts = ['0-19', '20-39', '40-59', '60-79', '80-100'].map(
      (band) => `${band} ${countText(bands[band])}`
    )
    if (typeof importance.unclassified === 'number') {
      parts.push(`${importance.unclassified} unclassified`)
    }
    return parts.join(' · ')
  })()
  const primersLastObservedValue =
    typeof project.primersLastObservedAt === 'number' && project.primersLastObservedAt > 0
      ? `last ${formatRelativeTime(project.primersLastObservedAt, now)}`
      : '—'
  const backlogValue = (() => {
    const backlog = project.dreamerBacklog
    if (backlog === null || backlog === undefined || typeof backlog !== 'object') return '—'
    const parts = []
    for (const [task, entry] of Object.entries(backlog)) {
      if (entry !== null && typeof entry === 'object') {
        parts.push(`${task} ${countText(entry.pending)}/${countText(entry.total)}`)
      }
    }
    return parts.length > 0 ? parts.join(' · ') : '—'
  })()
  const projectStateValue = (() => {
    const state = project.projectState
    if (state === null || state === undefined) return '—'
    const updated =
      typeof state.updatedAt === 'number' && state.updatedAt > 0
        ? formatRelativeTime(state.updatedAt, now)
        : '—'
    return `epoch ${countText(state.memoryEpoch)} · updated ${updated}`
  })()
  const embeddingModelValue = (() => {
    const embedding = project.embedding
    if (embedding === null || embedding === undefined) return '—'
    const model = typeof embedding.modelId === 'string' && embedding.modelId !== '' ? embedding.modelId : '—'
    const chunk =
      typeof embedding.chunkModelId === 'string' && embedding.chunkModelId !== ''
        ? ` (chunk ${embedding.chunkModelId})`
        : ''
    return `${model}${chunk}`
  })()
  const embeddingCoverageValue = (() => {
    const embedding = project.embedding
    if (embedding === null || embedding === undefined) return '—'
    const coverage = (entry) => {
      if (entry === null || entry === undefined || typeof entry !== 'object') return '—'
      return `${countText(entry.embedded)}/${countText(entry.total)}`
    }
    return `memories ${coverage(embedding.memories)} · commits ${coverage(embedding.commits)}`
  })()
  const rows = [
    { label: 'Project', value: typeof project.projectPath === 'string' ? project.projectPath : '—', tone: TONES.muted },
    { label: 'Memories active', value: countText(project.memoriesActive), tone: TONES.accent },
    { label: 'Memory categories', value: categoriesValue, tone: TONES.muted },
    { label: 'Memory importance', value: importanceValue, tone: TONES.muted },
    { label: 'Smart notes ready', value: countText(project.smartNotesReady), tone: TONES.muted },
    { label: 'Smart notes pending', value: countText(project.smartNotesPending), tone: TONES.muted },
    { label: 'Project docs', value: docsValue, tone: TONES.muted },
    { label: 'Primers active', value: countText(project.primersActive), tone: TONES.muted },
    { label: 'Primers last observed', value: primersLastObservedValue, tone: TONES.muted },
    {
      label: 'Dreamer last run',
      value:
        typeof project.lastDreamerRunAt === 'number' && project.lastDreamerRunAt > 0
          ? `last ${formatRelativeTime(project.lastDreamerRunAt, now)}`
          : '—',
      tone: TONES.muted
    }
  ]
  const failures = project.dreamerFailing
  if (failures === null || failures === undefined) {
    rows.push({ label: 'Dreamer failing', value: '—', tone: TONES.muted })
  } else if (failures.length === 0) {
    rows.push({ label: 'Dreamer failing', value: 'none', tone: TONES.muted })
  } else {
    for (const failure of failures) {
      if (failure !== null && typeof failure === 'object' && typeof failure.task === 'string') {
        rows.push({
          label: 'Dreamer failing',
          value: `${failure.task} — ${clip(failure.error ?? 'unknown error')}`,
          tone: TONES.warning
        })
      }
    }
  }
  const skipped = project.dreamerSkipped
  if (skipped === null || skipped === undefined) {
    rows.push({ label: 'Dreamer skipped', value: '—', tone: TONES.muted })
  } else if (skipped.length === 0) {
    rows.push({ label: 'Dreamer skipped', value: 'none', tone: TONES.muted })
  } else {
    for (const item of skipped) {
      if (typeof item === 'string' && item !== '') {
        rows.push({ label: 'Dreamer skipped', value: item, tone: TONES.muted })
      }
    }
  }
  rows.push({ label: 'Dreamer backlog', value: backlogValue, tone: TONES.muted })
  rows.push({ label: 'Dreamer unsupported', value: '—', tone: TONES.muted })
  rows.push({ label: 'Project state', value: projectStateValue, tone: TONES.muted })
  rows.push({ label: 'Embedding model', value: embeddingModelValue, tone: TONES.muted })
  rows.push({ label: 'Embedding coverage', value: embeddingCoverageValue, tone: TONES.muted })
  const warnings =
    Array.isArray(failures) && failures.length > 0
      ? [
          {
            text: 'A background maintenance task keeps failing on its schedule. Check the Magic Context log.',
            detail: failures
              .filter((failure) => failure && typeof failure.task === 'string')
              .map((failure) => `${failure.task}: ${clip(failure.error ?? 'unknown error')}`)
              .join(' · '),
            tone: 'warning'
          }
        ]
      : []
  return { projectPath: project.projectPath ?? null, rows, warnings }
}

/** Global/user information, drawn once outside both the session folds and the project card. */
export function buildGlobalView(globalStatus, { now = Date.now() } = {}) {
  if (globalStatus === null || globalStatus === undefined || !globalStatus.ok) return null
  const countText = (value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '—')
  const config = globalStatus.config ?? { status: 'missing', error: null }
  const configValue =
    config.status === 'loaded'
      ? 'loaded'
      : config.status === 'missing'
        ? 'not configured (built-in defaults)'
        : `unreadable: ${config.error ?? 'parse failed'}`
  const rows = [
    {
      label: 'User Profile active',
      value: countText(globalStatus.userProfile?.activeCount),
      tone: TONES.accent
    },
    {
      label: 'User Profile version',
      value: countText(globalStatus.userProfile?.version),
      tone: TONES.muted
    },
    {
      label: 'Config',
      value: configValue,
      tone: config.status === 'error' ? TONES.warning : TONES.muted
    }
  ]
  const tick = globalStatus.tickFailure
  if (tick !== null && tick !== undefined) {
    rows.push({
      label: 'Dreamer blocked',
      value: `${tick.stage} failed ${formatRelativeTime(tick.at, now)}`,
      tone: TONES.error
    })
  }
  return { title: 'Global / user · all projects', rows, warnings: [] }
}
/** A row of the view, laid out as Magic Context prints it: label column, value flush right. */
export function formatRowText(row, labelWidth, width) {
  const label = row.label.padEnd(labelWidth)
  const room = Math.max(1, width - label.length)
  return `${label}${row.value.padStart(room)}`.trimEnd()
}
