// The status line and its labels: Magic Context's own formats, pinned by exact strings.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { formatTokens, historianState, statusLine, statusTooltip, toneFor } from './text.mjs'

const base = {
  ok: true,
  dbPath: '/tmp/context.db',
  session: {
    sessionId: '01a25f8c-c20b-7469-a451-9711a049fe42',
    harness: 'pi',
    inputTokens: 90_100,
    usagePercentage: 42.5,
    contextLimit: 200_000,
    compartmentInProgress: false,
    historianFailureCount: 0,
    historianLastFailureAt: 0
  }
}

test('tokens format the way Magic Context formats them', () => {
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(999), '999')
  assert.equal(formatTokens(1000), '1K')
  assert.equal(formatTokens(4300), '4.3K')
  assert.equal(formatTokens(90_100), '90.1K')
  assert.equal(formatTokens(1_250_000), '1.3M')
  assert.equal(formatTokens(Number.NaN), '--')
})

test('the status line is Magic Context\'s own format', () => {
  assert.equal(statusLine(base, 1_700_000_000_000), 'mc: 90.1K (43%) · idle')
})

test('a compartment pass in progress reads as historian', () => {
  const running = {
    ...base,
    session: { ...base.session, compartmentInProgress: true, usagePercentage: 12 }
  }
  assert.equal(statusLine(running), 'mc: 90.1K (12%) · historian')
})

test('a historian failure is called out for one minute, then falls back to idle', () => {
  const failedAt = 1_700_000_000_000
  const failed = {
    ...base,
    session: { ...base.session, historianFailureCount: 2, historianLastFailureAt: failedAt }
  }
  assert.equal(historianState(failed.session, failedAt + 59_000), '⚠ historian failed')
  assert.equal(historianState(failed.session, failedAt + 60_000), 'idle')
  // A failure count without a timestamp (older database) must not claim a fresh failure.
  assert.equal(historianState({ ...base.session, historianFailureCount: 2 }), 'idle')
})

test('no session and no database each say so instead of showing zeroes', () => {
  assert.equal(statusLine({ ok: true, dbPath: '/tmp/x.db', session: null }), 'mc: -- (--) · no session')
  assert.equal(
    statusLine({ ok: false, dbPath: '/tmp/x.db', error: 'unable to open' }),
    'mc: -- (--) · no database'
  )
})

test('the tone follows Magic Context\'s own thresholds', () => {
  const withPercentage = (pct) => ({ ...base, session: { ...base.session, usagePercentage: pct } })
  assert.equal(toneFor(withPercentage(0)), 'neutral')
  assert.equal(toneFor(withPercentage(69.9)), 'neutral')
  assert.equal(toneFor(withPercentage(70)), 'warning')
  assert.equal(toneFor(withPercentage(84.9)), 'warning')
  assert.equal(toneFor(withPercentage(85)), 'danger')
  assert.equal(toneFor({ ok: false, dbPath: '/tmp/x.db', error: 'boom' }), 'neutral')
})

test('the tooltip names the file and the failure behind the numbers', () => {
  assert.match(statusTooltip(base), /^Magic Context: pi 01a25f8c — 90\.1K of 200K input tokens$/)
  assert.match(statusTooltip({ ok: false, dbPath: '/tmp/x.db', error: 'boom' }), /\/tmp\/x\.db — boom/)
  assert.match(
    statusTooltip({ ok: true, dbPath: '/tmp/x.db', session: null }),
    /no session in \/tmp\/x\.db/
  )
  assert.equal(statusTooltip(null), 'Magic Context: reading context.db')
})
