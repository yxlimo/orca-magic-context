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
// This module runs inside Orca's plugin panel frame, whose CSP is `script-src 'self'`: a `node:`
// import there is a blocked script request (`blocked script-src-elem node::`), even though Node
// tests and `orca plugin check` load it fine. So SHA-256 is plain JS below — it only validates
// Orca's leaf and is not used for anything security-sensitive.

const CHAT_PANE_ADDRESS_PREFIX = 'structured-agent-session-'

/** SHA-256 round constants (FIPS 180-4). */
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]

const rotr = (value, bits) => (value >>> bits) | (value << (32 - bits))

/** A full SHA-256 digest of the UTF-8 bytes of `text` (32 bytes). */
function sha256(text) {
  const bytes = new TextEncoder().encode(text)
  const bitLength = bytes.length * 8
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64
  const data = new Uint8Array(paddedLength)
  data.set(bytes)
  data[bytes.length] = 0x80
  const high = Math.floor(bitLength / 0x100000000)
  const low = bitLength >>> 0
  data[paddedLength - 8] = (high >>> 24) & 0xff
  data[paddedLength - 7] = (high >>> 16) & 0xff
  data[paddedLength - 6] = (high >>> 8) & 0xff
  data[paddedLength - 5] = high & 0xff
  data[paddedLength - 4] = (low >>> 24) & 0xff
  data[paddedLength - 3] = (low >>> 16) & 0xff
  data[paddedLength - 2] = (low >>> 8) & 0xff
  data[paddedLength - 1] = low & 0xff

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] =
        ((data[offset + i * 4] << 24) |
          (data[offset + i * 4 + 1] << 16) |
          (data[offset + i * 4 + 2] << 8) |
          data[offset + i * 4 + 3]) >>>
        0
    }
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15]
      const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0
      const y = w[i - 2]
      const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  const out = new Uint8Array(32)
  const words = [h0, h1, h2, h3, h4, h5, h6, h7]
  for (let i = 0; i < 8; i += 1) {
    out[i * 4] = (words[i] >>> 24) & 0xff
    out[i * 4 + 1] = (words[i] >>> 16) & 0xff
    out[i * 4 + 2] = (words[i] >>> 8) & 0xff
    out[i * 4 + 3] = words[i] & 0xff
  }
  return out
}

/**
 * `structuredAgentSessionPaneLeaf`: the first 16 bytes of sha256(sessionId) as a uuid-shaped string,
 * with the version and variant nibbles forced the way Orca forces them. Recomputed here only to
 * validate; it is never used to invent an id.
 */
function paneLeaf(sessionId) {
  const digest = sha256(sessionId)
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
