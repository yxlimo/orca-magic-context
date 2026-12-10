// The snapshot the panel renders: labels, ages, and the three states (read, no session, no database).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { ageLabel, buildSnapshot } from './snapshot.mjs'

const NOW = 1_700_000_000_000

const session = {
  sessionId: '01a25f8c-c20b-7469-a451-9711a049fe42',
  harness: 'pi',
  source: 'agent',
  lastResponseTime: NOW - 180_000,
  inputTokens: 90_100,
  usagePercentage: 42.5,
  contextLimit: 200_000,
  systemPromptTokens: 12_000,
  conversationTokens: 7_400,
  toolCallTokens: 2_300,
  memoryBlockCount: 3,
  cacheTtl: '5m',
  compartmentInProgress: false,
  historianFailureCount: 0,
  historianLastFailureAt: 0,
  historianLastError: null,
  lastTransformError: null,
  projectPath: '/home/x/project',
  compartmentCount: 2,
  memoryCount: 4,
  sessionNoteCount: 1,
  readySmartNoteCount: 2,
  pendingOpsCount: 0
}

test('a read snapshot carries labels, never raw rows', () => {
  const snapshot = buildSnapshot({ ok: true, dbPath: '/tmp/context.db', session }, NOW)
  assert.equal(snapshot.ok, true)
  assert.equal(snapshot.generatedAt, NOW)
  assert.equal(snapshot.statusLine, 'mc: 90.1K (43%) · idle')
  assert.equal(snapshot.tone, 'neutral')
  assert.equal(snapshot.session.shortId, '01a25f8c')
  assert.equal(snapshot.session.contextLabel, '43%')
  assert.equal(snapshot.session.inputTokens, '90.1K')
  assert.equal(snapshot.session.contextLimit, '200K')
  assert.equal(snapshot.session.lastResponseAge, '3m ago')
  assert.equal(snapshot.session.historian, 'idle')
  assert.deepEqual(snapshot.counts, {
    compartments: 2,
    memories: 4,
    sessionNotes: 1,
    smartNotes: 2,
    pendingOps: 0
  })
})

test('a database without a recorded limit shows no limit instead of a zero', () => {
  const snapshot = buildSnapshot(
    { ok: true, dbPath: '/tmp/x.db', session: { ...session, contextLimit: 0 } },
    NOW
  )
  assert.equal(snapshot.session.contextLimit, '')
})

test('a failed read and an empty database keep their session and counts empty', () => {
  const failed = buildSnapshot({ ok: false, dbPath: '/tmp/x.db', error: 'unable to open' }, NOW)
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'unable to open')
  assert.equal(failed.session, null)
  assert.equal(failed.counts, null)
  assert.equal(failed.statusLine, 'mc: -- (--) · no database')

  const empty = buildSnapshot({ ok: true, dbPath: '/tmp/x.db', session: null }, NOW)
  assert.equal(empty.ok, true)
  assert.equal(empty.error, null)
  assert.equal(empty.statusLine, 'mc: -- (--) · no session')
})

test('ages are coarse and never negative', () => {
  assert.equal(ageLabel(NOW - 5_000, NOW), 'just now')
  assert.equal(ageLabel(NOW - 61_000, NOW), '1m ago')
  assert.equal(ageLabel(NOW - 7_200_000, NOW), '2h ago')
  assert.equal(ageLabel(NOW - 4 * 86_400_000, NOW), '4d ago')
  assert.equal(ageLabel(NOW + 60_000, NOW), 'just now')
  assert.equal(ageLabel(0, NOW), 'unknown')
  assert.equal(ageLabel(undefined, NOW), 'unknown')
})

test('every field the panel reads exists in the snapshot', () => {
  // The panel is TSX rendered inside Orca, so it cannot run here; what can be pinned is the contract
  // the two sides share. A renamed snapshot field would otherwise surface only as a blank panel.
  const panel = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'panel.tsx'), 'utf8')
  const snapshot = buildSnapshot({ ok: true, dbPath: '/tmp/context.db', session }, NOW)
  const references = new Set([...panel.matchAll(/\b(session|counts)\.([a-zA-Z]+)/g)].map((m) => `${m[1]}.${m[2]}`))
  assert.ok(references.size > 15, `panel references too few fields: ${[...references].join(', ')}`)
  for (const reference of references) {
    const [group, field] = reference.split('.')
    assert.ok(
      Object.hasOwn(snapshot[group] ?? {}, field),
      `panel reads ${reference}, which the snapshot does not provide`
    )
  }
})
