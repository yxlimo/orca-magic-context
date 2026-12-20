// Orca's conversation id lives only in an agent event's `paneKey`, as
// `structured-agent-session-<sessionId>:<leaf>` where the leaf is derived from the session id. The
// parse is Orca's own (`chatPaneKeySessionId`), and the validation matters: without it a key from
// another shape ("tab:leaf") or with a tampered leaf would yield a plausible wrong id, and the panel
// would print an id that belongs to no conversation — the class of lie this plugin keeps deleting.
//
// The real key below was reported from a running Orca: the leaf recomputation is checked against it,
// so this file fails if the leaf formula or the split ever drifts from upstream.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'

import { orcaSessionIdFromPaneKey } from './orca-ids.mjs'

const SESSION_ID = '2d3f7393-7385-4ed4-978d-493e18681605'
/** Verbatim from a live Orca pane key. */
const REAL_PANE_KEY = `${'structured-agent-session-'}${SESSION_ID}:1257a0f8-a9f6-440a-a731-db3e9f84ddd5`

test('a chat pane key yields the Orca session id it addresses', () => {
  assert.equal(orcaSessionIdFromPaneKey(REAL_PANE_KEY), SESSION_ID)
})

test('a key whose leaf does not match its session id yields nothing', () => {
  // Same session, wrong leaf: not a chat pane key Orca would mint, so no id is claimed.
  const tampered = REAL_PANE_KEY.replace('1257a0f8', '1257a0f9')
  assert.equal(orcaSessionIdFromPaneKey(tampered), null)
})

test('a terminal pane key, a bare id and non-strings yield nothing', () => {
  // `paneKey` is `tabId:leafId` for ordinary terminals — same field, different vocabulary.
  assert.equal(orcaSessionIdFromPaneKey('tab1:leaf1'), null)
  assert.equal(orcaSessionIdFromPaneKey(SESSION_ID), null)
  assert.equal(orcaSessionIdFromPaneKey(`${'structured-agent-session-'}${SESSION_ID}`), null)
  assert.equal(orcaSessionIdFromPaneKey(''), null)
  assert.equal(orcaSessionIdFromPaneKey(null), null)
  assert.equal(orcaSessionIdFromPaneKey(undefined), null)
  assert.equal(orcaSessionIdFromPaneKey(42), null)
})

/** The leaf Orca derives, computed independently with Node's crypto (tests run in Node, not the frame). */
function leafFor(sessionId) {
  const digest = createHash('sha256').update(sessionId, 'utf8').digest()
  const hex = digest.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

test('the plain-JS SHA-256 agrees with SHA-256 across padding boundaries and UTF-8 ids', () => {
  // The panel frame blocks `node:crypto`, so the leaf hash lives in plain JS. These inputs pin its
  // padding: one block at the 55-byte edge, two at 56, a full block, multi-block UTF-8, and the
  // standard `abc` value. Expected leaves come from Node's crypto, not from the module.
  for (const id of ['abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), '会话-01a25f8c-🙂', 'x'.repeat(1000)]) {
    const key = `structured-agent-session-${id}:${leafFor(id)}`
    assert.equal(orcaSessionIdFromPaneKey(key), id, `valid key for ${JSON.stringify(id.slice(0, 20))}`)
  }
  // sha256("abc") = ba7816bf8f01cfea414140de5dae2223… → leaf with Orca's forced nibbles.
  assert.equal(orcaSessionIdFromPaneKey('structured-agent-session-abc:ba7816bf-8f01-4fea-a141-40de5dae2223'), 'abc')
})
