// Orca's own conversation id, the one a person sees in Orca's tab reference
// (`structured-agent-session-2d3f7393-…`). Magic Context keys on a *different* id, so a panel that
// shows only one of them leaves "which conversation is this?" ambiguous — the two look alike and
// answer different questions.
//
// Only agent events carry it, as `paneKey`. `agents.list` rows do not (Orca uses `paneKey` internally
// to swap in `terminalId`), and structured chat rows have no `terminalId` either, so for those there
// is nothing to read and the panel must say so rather than guess from a pid, a path or a transcript
// file name — that is the class of lie this plugin keeps having to delete.
//
// The parse is Orca's own (`chatPaneKeySessionId` in `src/shared/agent-session/view/chat-pane-address.ts`),
// including its check: the leaf is derived from the session id, so a key whose leaf does not match is
// not a chat pane key and yields null instead of a plausible-looking wrong id.
import { createHash } from 'node:crypto'

const CHAT_PANE_ADDRESS_PREFIX = 'structured-agent-session-'

/**
 * `structuredAgentSessionPaneLeaf`: the first 16 bytes of sha256(sessionId) as a uuid-shaped string,
 * with the version and variant nibbles forced the way Orca forces them. Recomputed here only to
 * validate; it is never used to invent an id.
 */
function paneLeaf(sessionId) {
  const digest = createHash('sha256').update(sessionId, 'utf8').digest()
  const hex = Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/**
 * The Orca session id a chat pane key addresses, or null when the key is not a chat pane key.
 * `lastIndexOf(':')` because Orca splits it that way (the session id itself is a uuid, but the leaf is
 * not the only thing that could follow a colon in a future shape).
 */
export function orcaSessionIdFromPaneKey(paneKey) {
  if (typeof paneKey !== 'string' || !paneKey.startsWith(CHAT_PANE_ADDRESS_PREFIX)) {
    return null
  }
  const separator = paneKey.lastIndexOf(':')
  if (separator <= CHAT_PANE_ADDRESS_PREFIX.length) {
    return null
  }
  const sessionId = paneKey.slice(CHAT_PANE_ADDRESS_PREFIX.length, separator)
  if (`${CHAT_PANE_ADDRESS_PREFIX}${sessionId}:${paneLeaf(sessionId)}` !== paneKey) {
    return null
  }
  return sessionId
}
