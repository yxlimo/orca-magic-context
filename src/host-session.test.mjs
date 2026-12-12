import assert from 'node:assert/strict'
import test from 'node:test'

import { sessionIdsFor } from './host-session.mjs'

// Orca's `agent.status.changed.sessionId` is "the id `agent.resume` takes", and for pi that is the
// path of the transcript file. Magic Context keys `session_meta` on the id inside that name. These
// are the two real shapes, copied from a Windows machine and a POSIX one.

const WINDOWS_PATH =
  'C:\\Users\\shay\\.pi\\agent\\sessions\\--C--Users-shay-.orca-bots-orca--\\' +
  '2026-12-12T13-00-32-205Z_01a26a57-3e4b-727c-805b-cac56780cf2c.jsonl'
const POSIX_PATH =
  '/home/shay/.pi/agent/sessions/--home-shay-extensions--/' +
  '2026-12-12T13-00-32-205Z_01a26a57-3e4b-727c-805b-cac56780cf2c.jsonl'
const DB_ID = '01a26a57-3e4b-727c-805b-cac56780cf2c'

test('a pi transcript path yields the id Magic Context stores', () => {
  assert.equal(sessionIdsFor(WINDOWS_PATH)[0], DB_ID)
  assert.equal(sessionIdsFor(POSIX_PATH)[0], DB_ID)
})

test('the id is found by shape, so other underscores in a name cannot mislead it', () => {
  // pi replaces path separators with `-`, but a transcript can sit in a directory whose own name
  // ends up with a `_`; the uuid is looked for by shape rather than by splitting on the last `_`.
  assert.equal(
    sessionIdsFor('C:\\tmp\\my_sessions\\2026-12-12T13-00-32-205Z_01a26a57-3e4b-727c-805b-cac56780cf2c.jsonl')[0],
    DB_ID
  )
  // A name with no uuid at all still resolves: the tail after the last `_`.
  assert.equal(sessionIdsFor('C:\\tmp\\sessions\\2026-12-12T13-00-32-205Z_ses_01xYz.jsonl')[0], 'ses_01xYz')
})

test('an id that is already a database id is passed through unchanged', () => {
  assert.deepEqual(sessionIdsFor(DB_ID), [DB_ID])
  assert.deepEqual(sessionIdsFor('ses_2f1a9c3b4d5e'), ['ses_2f1a9c3b4d5e'])
})

test('the raw value stays available as a last resort', () => {
  // A host whose session id really is the database id but happens to contain a slash must still be
  // looked up verbatim, so the reported value is always one of the candidates.
  const candidates = sessionIdsFor(WINDOWS_PATH)
  assert.ok(candidates.includes(DB_ID))
  assert.ok(candidates.includes(WINDOWS_PATH))
  assert.equal(new Set(candidates).size, candidates.length, 'no duplicates')
})

test('nothing named means no candidates, so no lookup can match a row', () => {
  for (const value of [undefined, null, '', '   ']) {
    assert.deepEqual(sessionIdsFor(value), [])
  }
})

test('a trailing extension is stripped even without a path', () => {
  assert.equal(sessionIdsFor(`${DB_ID}.jsonl`)[0], DB_ID)
  assert.equal(sessionIdsFor(`${DB_ID}.jsonl.gz`)[0], DB_ID)
})
