// Session labels: an open Orca tab's title wins, the Agent Session History list fills past sessions,
// and a session neither can name stays null rather than reverting to an id.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveSessionTitles, titleCounts } from './session-titles.mjs'

const A = '01a25f8c-c20b-7469-a451-9711a049fe42'
const B = 'b0b0b0b0-1111-2222-3333-444444444444'
const C = 'c0c0c0c0-1111-2222-3333-444444444444'

test('open tab titles win, history titles fill past sessions, and missing names stay null', () => {
  const rows = [
    { sessionId: A, harness: 'pi' },
    { sessionId: B, harness: 'opencode' },
    { sessionId: C, harness: 'pi' }
  ]
  const titled = resolveSessionTitles(rows, {
    openAgents: [
      {
        sessionId: `C:\\Users\\shay\\.pi\\agent\\sessions\\2026-12-12T13-00-32Z_${A}.jsonl`,
        title: 'Fix login bug'
      },
      { sessionId: C, title: '  ' }
    ],
    historySessions: [
      { sessionId: A, title: 'History title that loses' },
      { sessionId: B.toUpperCase(), title: '  Old investigation  ' },
      { sessionId: C, title: '' }
    ]
  })
  assert.deepEqual(
    titled.map((row) => [row.title, row.titleSource]),
    [
      ['Fix login bug', 'open'],
      ['Old investigation', 'history'],
      [null, 'none']
    ]
  )
  assert.deepEqual(titleCounts(titled), { open: 1, history: 1, missing: 1 })
})

test('a path-shaped open agent id and a bare history id both match Magic Context`s id', () => {
  const titled = resolveSessionTitles([{ sessionId: A }], {
    historySessions: [{ sessionId: `2026-01-01T00-00-00Z_${A}.jsonl`, title: 'From history' }]
  })
  assert.equal(titled[0].title, 'From history')
  assert.equal(titled[0].titleSource, 'history')
})

test('no source, empty title or missing title leaves the row untitled', () => {
  const titled = resolveSessionTitles(
    [{ sessionId: A }, { sessionId: B }],
    { openAgents: [{ sessionId: A }], historySessions: [{ sessionId: A, title: undefined }] }
  )
  assert.deepEqual(
    titled.map((row) => [row.title, row.titleSource]),
    [
      [null, 'none'],
      [null, 'none']
    ]
  )
})
