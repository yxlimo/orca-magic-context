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
