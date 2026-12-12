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

/** The parsed config, or null when there is none or it cannot be read. */
export function readConfig(path) {
  try {
    const text = readFileSync(path, 'utf8')
    const parsed = parseJsonc(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}
