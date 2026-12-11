// The token attribution of Magic Context's cached m[0] blocks.
//
// Magic Context tokenizes the block text it wrote (`cached_m0_bytes`) to say how much of the context
// each category takes. The blocks are delimited by tags in that text, so the same bytes give the same
// split here. Its tokenizer is a 31 MB dependency; when it is not available Magic Context itself falls
// back to `Math.ceil(length / 3.5)`, and so does this, which is why the numbers here can differ from
// a build that has the tokenizer loaded.

/** Magic Context's own fallback divisor, used when no tokenizer is loaded. */
const CHARS_PER_TOKEN = 3.5

/** One `<tag>…</tag>` block of the cached m[0] text, or null when the block is absent. */
export function extractM0Block(text, tag) {
  if (typeof text !== 'string' || text === '') return null
  const match = text.match(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`))
  return match ? match[0] : null
}

export function estimateTokens(text) {
  if (typeof text !== 'string' || text === '') return 0
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

function decodeBytes(bytes) {
  if (bytes instanceof Uint8Array) return Buffer.from(bytes).toString('utf8')
  return typeof bytes === 'string' ? bytes : ''
}

/**
 * Per-category token counts from the cached m[0]/m[1] text.
 *
 * Returns null when there is no materialized m[0]: a session before its first render has no
 * attribution at all, and reporting zeroes there would claim the categories are empty.
 */
export function m0BlockTokens({ m0Bytes, m1Bytes } = {}) {
  const m0Text = decodeBytes(m0Bytes)
  if (m0Text === '') return null

  const docs = extractM0Block(m0Text, 'project-docs')
  const profile = extractM0Block(m0Text, 'user-profile')
  const memories = extractM0Block(m0Text, 'project-memory')
  const history = extractM0Block(m0Text, 'session-history')

  let compartments = history === null ? 0 : estimateTokens(history)
  // Compartments published since the last m[0] fold ride in m[1], so counting m[0] alone would pin
  // the bucket at an empty wrapper's size.
  const newCompartments = extractM0Block(decodeBytes(m1Bytes), 'new-compartments')
  if (newCompartments !== null) compartments += estimateTokens(newCompartments)

  return {
    docs: docs === null ? 0 : estimateTokens(docs),
    profile: profile === null ? 0 : estimateTokens(profile),
    memories: memories === null ? 0 : estimateTokens(memories),
    compartments,
    facts: 0
  }
}
