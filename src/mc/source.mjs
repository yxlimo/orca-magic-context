// Builds the status view's input from what Magic Context leaves on disk: the database, its config
// file, and its model-limit catalog.
//
// Magic Context assembles the same shape inside its own process (`buildPiStatusDetail` /
// `buildSidebarSnapshot`), partly from memory that does not outlive the process. Everything that is
// on disk is read here; a value that is genuinely live-only is `null`, and the view prints a dash,
// so an unknown is never dressed up as a zero.
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { CONFIG_RELATIVE_PATH, readConfig } from './config.mjs'
import { m0BlockTokens } from './m0.mjs'

/** Output reserve: a catalog output ceiling is not requested output, so reserve at most a quarter. */
const OUTPUT_RESERVE_CAP_RATIO = 0.25
/** Wall margin Magic Context keeps free beyond the output reserve. */
const PROMPT_WALL_MARGIN = 4_096
/** Magic Context's default execute threshold when the config sets none. */
const DEFAULT_THRESHOLD_PERCENTAGE = 65
/** Default share of the usable window the history block may take. */
const DEFAULT_HISTORY_BUDGET_PERCENTAGE = 0.15

const CATALOG_CACHE = new Map()

/** The model-limit catalog Magic Context keeps per harness: `model-context-limits-<harness>.json`. */
export function readCatalog(storageDir, harness) {
  const key = `${storageDir}\u0000${harness}`
  if (CATALOG_CACHE.has(key)) return CATALOG_CACHE.get(key)
  const path = join(storageDir, `model-context-limits-${harness}.json`)
  let catalog = null
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed !== null && typeof parsed === 'object') catalog = parsed
    }
  } catch {
    catalog = null
  }
  CATALOG_CACHE.set(key, catalog)
  return catalog
}

/** Test hook: the catalog is read once per process, like Magic Context reads it once per run. */
export function resetCatalogCache() {
  CATALOG_CACHE.clear()
}

/**
 * Window geometry for the headline's second line: `160.1k / 750k usable · window 1m · 250k output
 * reserve`. Magic Context derives it from the catalog entry for the model, reserving the output
 * ceiling (capped at a quarter of the window) and a wall margin; a value it cannot derive stays
 * `null` rather than being guessed from the detected limit.
 */
export function windowGeometryFor(modelKey, catalog) {
  if (typeof modelKey !== 'string' || modelKey === '' || catalog === null) return null
  const entry = catalog[modelKey]
  if (entry === null || typeof entry !== 'object') return null
  const window = Number(entry.contextLimit ?? entry.limit)
  if (!Number.isFinite(window) || window <= 0) return null
  const output = Number(entry.outputLimit)
  const reserve = Number.isFinite(output) && output > 0
    ? Math.min(output, Math.floor(window * OUTPUT_RESERVE_CAP_RATIO))
    : PROMPT_WALL_MARGIN
  const usableSoft = window - reserve - PROMPT_WALL_MARGIN
  if (usableSoft <= 0) return null
  return {
    usableSoft,
    window,
    reserve,
    reserveSource: Number.isFinite(output) && output > 0 ? 'output_catalog' : 'wall_margin'
  }
}

/** Cache lifetime remaining, from the frozen session TTL and the last response time. */
export function cacheRemaining(cacheTtl, lastResponseTime, now) {
  const match = /^(\d+)\s*([smh])$/.exec(String(cacheTtl ?? '').trim())
  if (match === null) return Number.POSITIVE_INFINITY
  const value = Number(match[1])
  const unit = match[2]
  const ttlMs = unit === 's' ? value * 1000 : unit === 'm' ? value * 60_000 : value * 3_600_000
  if (lastResponseTime <= 0) return ttlMs
  return Math.max(0, lastResponseTime + ttlMs - now)
}

/** The cache TTL cell, spelled the way Magic Context spells it. */
function cacheTtlText(value, source) {
  if (source === 'config') return `${value} (your config)`
  if (source === 'session') return `${value} (session)`
  if (source === 'model') return `${value} (model)`
  return `${value} (built-in default, frozen for this session)`
}

/**
 * The threshold percentage in force: the config's plain value, its per-model override when one
 * names this session's model, and Magic Context's default otherwise.
 */
export function executeThresholdFor(config, modelKey) {
  const configured = config?.execute_threshold_percentage
  if (typeof configured === 'number' && Number.isFinite(configured)) {
    return { percentage: configured, clamped: false }
  }
  if (configured !== null && typeof configured === 'object') {
    const byModel = modelKey === null ? undefined : configured[modelKey]
    if (typeof byModel === 'number' && Number.isFinite(byModel)) {
      return { percentage: byModel, clamped: false }
    }
    if (typeof configured.default === 'number' && Number.isFinite(configured.default)) {
      return { percentage: configured.default, clamped: false }
    }
  }
  const tokens = config?.execute_threshold_tokens
  const byModelTokens =
    tokens !== null && typeof tokens === 'object' && modelKey !== null
      ? tokens[modelKey]
      : undefined
  const configuredTokens =
    typeof byModelTokens === 'number'
      ? byModelTokens
      : typeof tokens === 'number'
        ? tokens
        : typeof tokens?.default === 'number'
          ? tokens.default
          : undefined
  return {
    percentage: DEFAULT_THRESHOLD_PERCENTAGE,
    clamped: false,
    configuredTokens
  }
}

/** Compaction marker state: only a pending/failed marker is worth a row that is not "healthy". */
export function compactionMarkerFor(row) {
  const pending = row?.pending_compaction_marker_state
  if (pending === null || pending === undefined || pending === '' || pending === 0) return null
  let attempts = 0
  let lastError = null
  try {
    const parsed = typeof pending === 'string' ? JSON.parse(pending) : pending
    if (parsed !== null && typeof parsed === 'object') {
      if (typeof parsed.attempts === 'number') attempts = parsed.attempts
      if (typeof parsed.lastError === 'string') lastError = parsed.lastError
    }
  } catch {
    // A state this build cannot parse is still a pending marker: say so without the detail.
  }
  if (attempts === 0 && lastError === null) return null
  return { code: 'MC-C11', attempts, lastError }
}

/** The dreamer's most recent failure per task, from the run log. */
export function dreamerFailuresFor(db, projectPath) {
  if (projectPath === null) return null
  const rows = db
    .prepare(
      `select tasks_json from dream_runs
        where project_path = ? and tasks_failed > 0
        order by finished_at desc limit 3`
    )
    .all(projectPath)
  const failures = []
  const seen = new Set()
  for (const row of rows) {
    let tasks
    try {
      tasks = JSON.parse(String(row.tasks_json ?? '[]'))
    } catch {
      continue
    }
    if (!Array.isArray(tasks)) continue
    for (const task of tasks) {
      if (task === null || typeof task !== 'object') continue
      if (task.status !== 'failed' || typeof task.name !== 'string') continue
      if (seen.has(task.name)) continue
      seen.add(task.name)
      failures.push({ task: task.name, error: String(task.error ?? '') })
    }
  }
  return failures
}

/** The one warning Magic Context shows when maintenance keeps failing on its schedule. */
function dreamerWarnings(failures) {
  if (failures === null || failures.length === 0) return []
  return [
    {
      text: 'A background maintenance task keeps failing on its schedule. Check the Magic Context log.',
      tone: 'warning'
    }
  ]
}

/**
 * Assembles the view source. `row` is the session_meta row, `counts` the per-session counts already
 * read, `storageDir` where Magic Context keeps its catalog, and `now` the clock the relative times
 * are measured against.
 */
export function buildSource({ db, row, counts, storageDir, projectPath, config, now = Date.now() }) {
  const harness = row.harness ?? 'pi'
  const catalog = readCatalog(storageDir, harness)
  const modelKey = row.last_observed_model_key ?? null
  // The denominator is the usable window, not the raw one: Magic Context derives it from the model's
  // catalog entry (window minus the output reserve), and only falls back to the overflow detection
  // it recorded when no catalog entry names this model.
  const windowGeometry = windowGeometryFor(modelKey, catalog)
  // The denominator, in the order Magic Context resolves it: the catalog-derived usable window, then
  // the limit the provider itself reported on the last response, then an observed overflow. A zero
  // from all three is unknown, and the view says so instead of printing "0 tokens".
  const positive = (value) => (Number(value) > 0 ? Number(value) : null)
  const contextLimit =
    windowGeometry?.usableSoft ??
    positive(row.last_usage_context_limit) ??
    positive(row.detected_context_limit) ??
    0
  const inputTokens = Number(row.last_input_tokens ?? 0)
  const usagePercentage = Number(row.last_context_percentage ?? 0)
  const threshold = executeThresholdFor(config, modelKey)
  const m0 = m0BlockTokens({
    m0Bytes: row.cached_m0_bytes,
    m1Bytes: row.cached_m1_bytes
  })

  // Token attribution: Magic Context tokenizes the cached m[0] blocks it wrote, so the same bytes
  // give the same split. Without a materialized m[0] the buckets are unknown, not zero.
  const systemPromptTokens = Number(row.system_prompt_tokens ?? 0)
  const toolCallTokens = Number(row.tool_call_tokens ?? 0)
  // Tool schema cost is measured per provider/model/agent; the newest measurement is the one the next
  // request pays.
  const toolDefinitionTokens = counts.toolDefinitions?.tokens ?? null
  const m0Known = m0 !== null
  const compartmentTokens = m0Known ? m0.compartments : null
  const factTokens = 0
  const memoryTokens = m0Known ? m0.memories : null
  const docsTokens = m0Known ? m0.docs : null
  const profileTokens = m0Known ? m0.profile : null

  // Conversation is what is left of the reported input after every named bucket: Magic Context
  // computes it the same way rather than reading a separate column.
  const conversationTokens =
    inputTokens > 0 && m0Known
      ? Math.max(
          0,
          inputTokens -
            systemPromptTokens -
            compartmentTokens -
            factTokens -
            memoryTokens -
            docsTokens -
            profileTokens -
            toolCallTokens -
            (toolDefinitionTokens ?? 0)
        )
      : null

  const historyBlockTokens = m0Known ? compartmentTokens + factTokens : null
  const historyBudgetPercentage = Number.isFinite(Number(config?.history_budget_percentage))
    ? Number(config.history_budget_percentage)
    : DEFAULT_HISTORY_BUDGET_PERCENTAGE
  const compressionBudget =
    contextLimit > 0 && m0Known
      ? Math.floor(contextLimit * (Math.min(threshold.percentage, 80) / 100) * historyBudgetPercentage)
      : null
  const compressionUsage =
    compressionBudget !== null && compressionBudget > 0
      ? `${((historyBlockTokens / compressionBudget) * 100).toFixed(0)}%`
      : null

  const cacheTtl = String(row.cache_ttl ?? '5m')
  const configuredCacheTtl = config?.cache_ttl
  const cacheTtlSource =
    typeof configuredCacheTtl === 'string' && configuredCacheTtl !== '' ? 'config' : 'builtin'
  const cacheRemainingMs = cacheRemaining(cacheTtl, Number(row.last_response_time ?? 0), now)
  const cacheExpired = Number(row.last_response_time ?? 0) > 0 && cacheRemainingMs === 0
  // A pre-Dreamer-V2 database has no run log at all: no failures to report, not a failed read.
  const dreamerFailures =
    projectPath === null
      ? null
      : (() => {
          try {
            return dreamerFailuresFor(db, projectPath)
          } catch {
            return null
          }
        })()

  return {
    generatedAt: now,
    usagePercentage,
    inputTokens,
    contextLimit,
    executeThreshold: threshold.percentage,
    executeThresholdClamped: threshold.clamped === true,
    windowGeometry,
    windowSource: row.detected_context_limit_provenance || null,
    // Tail hygiene is a running baseline Magic Context keeps in memory: no row can carry it.
    tailHygiene: null,
    systemPromptTokens,
    docsTokens,
    compartmentTokens,
    compartmentCount: counts.compartments,
    factTokens,
    memoryTokens,
    memoryBlockCount: Number(row.memory_block_count ?? 0),
    profileTokens,
    conversationTokens,
    toolCallTokens,
    toolDefinitionTokens,
    // A read that failed leaves the tag counts unknown: the view prints a dash, because a zero here
    // would claim "this session has no tags".
    activeTags: counts.tags === null ? null : counts.tags.counts.active,
    droppedTags: counts.tags === null ? null : counts.tags.counts.dropped,
    totalTags: counts.tags === null ? null : counts.tags.total,
    activeBytes: counts.activeBytes,
    lastNudgeTokens: Number(row.last_nudge_tokens ?? 0),
    pendingOpsCount: counts.pendingOps === null ? null : counts.pendingOps.total,
    compactionMarker: compactionMarkerFor(row),
    // Which tags are protected is decided by the running transform, not by a column.
    protectedTagCount: null,
    isSubagent: Boolean(row.is_subagent),
    // Magic Context's own kill switch: with compaction off its tags and thresholds describe machinery
    // that is not running, and the view shows the knowledge it still injects instead.
    compaction_enabled: config?.compaction_enabled !== false,
    cacheTtl,
    cacheTtlText: cacheTtlText(cacheTtl, cacheTtlSource),
    lastResponseTime: Number(row.last_response_time ?? 0),
    cacheRemainingMs,
    cacheExpired,
    historyBlockTokens,
    compressionBudget,
    compressionUsage,
    lastDreamerRunAt: counts.lastDreamerRunAt ?? null,
    dreamerFailures,
    dreamerSkipped: null,
    hiddenModelSkips: null,
    memoryCount: counts.memories ?? 0,
    sessionNoteCount: counts.sessionNotes ?? 0,
    readySmartNoteCount: counts.smartNotes ?? 0,
    archivedCompartmentCount: counts.compartments ?? 0,
    // The config generation lives in Magic Context's running process; no file records it.
    configGeneration: undefined,
    warnings: dreamerWarnings(dreamerFailures)
  }
}



/**
 * The config file Magic Context reads: the same path it resolves, so an override written for Magic
 * Context is what the panel shows.
 */
export function readMagicContextConfig(home = homedir()) {
  return readConfig(join(home, CONFIG_RELATIVE_PATH))
}

/**
 * The Magic Context build that wrote this database: the installed plugin for the session's harness.
 *
 * The database records no version, so this reads the package that owns the session. Nothing newer
 * than a compatible build is claimed: when no install is found the version is absent and the panel
 * shows none, rather than printing a version that did not write the data.
 */
export function readMcVersion(harness, home = homedir()) {
  const candidates =
    harness === 'pi'
      ? [join(home, '.pi/agent/npm/node_modules/@cortexkit/pi-magic-context/package.json')]
      : []
  for (const path of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed?.version === 'string' && parsed.version !== '') return parsed.version
    } catch {
      // Not installed under that path: try the next candidate.
    }
  }
  return ''
}

