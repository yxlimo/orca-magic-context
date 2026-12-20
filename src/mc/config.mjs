// Magic Context's own config file. The panel shows the threshold, the history budget and the cache
// TTL that Magic Context resolved, so it reads the same file Magic Context reads instead of keeping
// its own copy of those settings.
import { readFileSync } from 'node:fs'

/** Where Magic Context keeps its config, relative to the home directory. */
export const CONFIG_RELATIVE_PATH = '.config/cortexkit/magic-context.jsonc'

/**
 * Parses the JSONC Magic Context accepts (it allows `//` comments and trailing commas). A file that
 * cannot be parsed yields null: the panel then falls back to Magic Context's defaults rather than
 * inventing settings.
 */
export function parseJsonc(text) {
  const withoutComments = String(text)
    .replace(/\\?"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (match) =>
      match.startsWith('"') ? match : ''
    )
    .replace(/,(\s*[}\]])/g, '$1')
  return JSON.parse(withoutComments)
}

/**
 * Reads the config file and keeps why it is absent, so the panel can say "not configured" or
 * "unreadable" instead of treating both as defaults. `config` stays null unless parsing produced
 * an object.
 */
export function readConfigState(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, exists: false, config: null, error: null }
    }
    return {
      ok: false,
      exists: true,
      config: null,
      error: error instanceof Error ? error.message : String(error)
    }
  }
  try {
    const parsed = parseJsonc(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, exists: true, config: null, error: 'config is not a JSON object' }
    }
    return { ok: true, exists: true, config: parsed, error: null }
  } catch (error) {
    return {
      ok: false,
      exists: true,
      config: null,
      error: error instanceof Error ? error.message : String(error)
    }
  }
}

/** The parsed config, or null when there is no usable file. Kept for callers that only need values. */
export function readConfig(path) {
  return readConfigState(path).config
}
