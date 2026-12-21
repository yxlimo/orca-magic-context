import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  createRemoteSessionTitleLookup,
  pathQuery,
  rowMatchesWorkspace
} from './session-titles.mjs'

const HOST = 'runtime:nas-1'
const ENV = 'nas-1'
const PATH = '/home/shay/projects/media-nexus'
const RAW_ID = '4c301d2c-7d78-4676-9254-4b433a9a752a::/home/shay/projects/media-nexus'
const WORKSPACE = {
  id: `identity:wt2:remote:${ENV}`,
  rawId: RAW_ID,
  path: PATH,
  displayName: 'MediaNexus: feat/strm',
  branch: 'feat/strm'
}

/** A fake Orca CLI: `agent list` and `search` envelopes, recording every invocation. */
function fakeCli({ agents, search, agentError = null, searchError = null } = {}) {
  const calls = []
  const runCli = async (args) => {
    calls.push(args)
    if (args[0] === 'agent') {
      if (agentError !== null) return { ok: false, error: agentError }
      return { ok: true, result: { agents: agents ?? [] } }
    }
    if (args[0] === 'search') {
      if (searchError !== null) return { ok: false, error: searchError }
      return { ok: true, result: search ?? { kind: 'results', hits: [] } }
    }
    return { ok: false, error: `unexpected command ${args[0]}` }
  }
  return { calls, runCli }
}

test('pathQuery quotes a path with whitespace and refuses an empty path', () => {
  assert.equal(pathQuery('/home/shay/extensions'), 'path:/home/shay/extensions')
  assert.equal(pathQuery('/home/foo bar/project'), 'path:"/home/foo bar/project"')
  assert.equal(pathQuery(''), null)
  assert.equal(pathQuery(null), null)
})

test('rowMatchesWorkspace accepts the target raw id, its identity id, or a path suffix', () => {
  assert.equal(rowMatchesWorkspace({ worktreeId: RAW_ID }, WORKSPACE), true)
  assert.equal(rowMatchesWorkspace({ worktreeId: WORKSPACE.id }, WORKSPACE), true)
  assert.equal(rowMatchesWorkspace({ worktreeId: `repo::${PATH}` }, { path: PATH }), true)
  assert.equal(rowMatchesWorkspace({ worktreeId: PATH }, { path: PATH }), true)
  assert.equal(
    rowMatchesWorkspace(
      { worktreeId: '4c301d2c-7d78-4676-9254-4b433a9a752a::/home/shay/projects/other' },
      WORKSPACE
    ),
    false
  )
  assert.equal(rowMatchesWorkspace({ worktreeId: null }, WORKSPACE), false)
})

test('remote titles map an open tab to its provider session through the remote index, never by worktree', async () => {
  const ORCA_A = '2d3f7393-0000-4000-8000-000000000001'
  const ORCA_B = '2d3f7393-0000-4000-8000-000000000002'
  const SESSION_A = '01a25f8c-c20b-7469-a451-9711a049fe42'
  const SESSION_B = '01a25f8c-c20b-7469-a451-9711a049fe43'
  const SESSION_OLD = '01a25f8c-c20b-7469-a451-9711a049fe44'
  const { calls, runCli } = fakeCli({
    agents: [
      {
        worktreeId: RAW_ID,
        orcaSessionId: ORCA_A,
        title: 'MediaNexus 管理'
      },
      {
        worktreeId: RAW_ID,
        orcaSessionId: ORCA_B,
        title: '尚未索引的新标签'
      },
      {
        worktreeId: '4c301d2c-7d78-4676-9254-4b433a9a752a::/home/shay/projects/other',
        orcaSessionId: ORCA_A,
        title: '别的 worktree'
      }
    ],
    search: {
      kind: 'results',
      hits: [
        // Newest first: the open tab names the newest provider session for this Orca chat.
        { sessionId: SESSION_A, title: '历史标题', structuredSession: { sessionId: ORCA_A } },
        { sessionId: SESSION_OLD, title: '旧标题', structuredSession: { sessionId: ORCA_A } },
        { sessionId: SESSION_B, title: '只有索引的标题' }
      ]
    }
  })
  const lookup = createRemoteSessionTitleLookup({ runCli })
  const answer = await lookup.get({
    hostId: HOST,
    workspace: WORKSPACE,
    currentSessionId: SESSION_B,
    currentOrcaSessionId: ORCA_B
  })

  assert.deepEqual(answer.openAgents, [
    { sessionId: SESSION_A, title: 'MediaNexus 管理' },
    // ORCA_B is not in the search index, but the panel's own current Orca id links it.
    { sessionId: SESSION_B, title: '尚未索引的新标签' }
  ])
  assert.deepEqual(answer.historySessions, [
    { sessionId: SESSION_A, title: '历史标题' },
    { sessionId: SESSION_OLD, title: '旧标题' },
    { sessionId: SESSION_B, title: '只有索引的标题' }
  ])
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], ['agent', 'list', '--json', '--environment', ENV])
  assert.deepEqual(calls[1], [
    'search',
    '--query',
    `path:${PATH}`,
    '--sort',
    'newest',
    '--limit',
    '100',
    '--json',
    '--environment',
    ENV
  ])
})

test('a current Orca id still names its open tab when the remote search is unavailable', async () => {
  const ORCA_CURRENT = '2d3f7393-0000-4000-8000-0000000000aa'
  const SESSION_CURRENT = '01a25f8c-c20b-7469-a451-9711a049fe45'
  const logs = []
  let now = 1000
  const { calls, runCli } = fakeCli({
    agents: [{ worktreeId: RAW_ID, orcaSessionId: ORCA_CURRENT, title: '当前标签' }],
    search: { kind: 'unavailable', reason: 'session index disabled' }
  })
  const lookup = createRemoteSessionTitleLookup({
    runCli,
    log: (line) => logs.push(line),
    now: () => now
  })
  const first = await lookup.get({
    hostId: HOST,
    workspace: WORKSPACE,
    currentSessionId: SESSION_CURRENT,
    currentOrcaSessionId: ORCA_CURRENT
  })
  assert.deepEqual(first.openAgents, [{ sessionId: SESSION_CURRENT, title: '当前标签' }])
  assert.deepEqual(first.historySessions, [])
  const errorLines = () => logs.filter((line) => line.includes('failed') || line.includes('unavailable'))
  assert.match(logs.join('\n'), /session search on runtime:nas-1 is unavailable — session index disabled/)
  assert.equal(errorLines().length, 1, 'the failure is logged once, not on every poll')

  // Within the failure TTL: no second pair of CLI calls, and no repeated log line.
  const second = await lookup.get({
    hostId: HOST,
    workspace: WORKSPACE,
    currentSessionId: SESSION_CURRENT,
    currentOrcaSessionId: ORCA_CURRENT
  })
  assert.deepEqual(second.openAgents, [{ sessionId: SESSION_CURRENT, title: '当前标签' }])
  assert.equal(calls.length, 2)
  assert.equal(errorLines().length, 1)

  now += 60_000
  await lookup.get({
    hostId: HOST,
    workspace: WORKSPACE,
    currentSessionId: SESSION_CURRENT,
    currentOrcaSessionId: ORCA_CURRENT
  })
  assert.equal(calls.length, 4, 'after the failure TTL the lookup retries')
  assert.equal(errorLines().length, 1, 'the same failure message stays deduped across retries')
})

test('a different current Orca id does not lend its open tab title to the current session', async () => {
  const { runCli } = fakeCli({
    agents: [
      {
        worktreeId: RAW_ID,
        orcaSessionId: '2d3f7393-0000-4000-8000-0000000000bb',
        title: '别的聊天'
      }
    ],
    search: { kind: 'results', hits: [] }
  })
  const lookup = createRemoteSessionTitleLookup({ runCli })
  const answer = await lookup.get({
    hostId: HOST,
    workspace: WORKSPACE,
    currentSessionId: '01a25f8c-c20b-7469-a451-9711a049fe46',
    currentOrcaSessionId: '2d3f7393-0000-4000-8000-0000000000aa'
  })
  assert.deepEqual(answer.openAgents, [])
})

test('a failed agent list still keeps indexed history titles and logs once', async () => {
  const SESSION_H = '01a25f8c-c20b-7469-a451-9711a049fe47'
  const logs = []
  const { calls, runCli } = fakeCli({
    agentError: 'orca agent list exited with status 1',
    search: {
      kind: 'results',
      hits: [{ sessionId: SESSION_H, title: '历史里的会话' }]
    }
  })
  const lookup = createRemoteSessionTitleLookup({
    runCli,
    log: (line) => logs.push(line)
  })
  const answer = await lookup.get({ hostId: HOST, workspace: WORKSPACE })
  const errorLines = () => logs.filter((line) => line.includes('failed'))
  assert.deepEqual(answer.openAgents, [])
  assert.deepEqual(answer.historySessions, [{ sessionId: SESSION_H, title: '历史里的会话' }])
  assert.match(logs.join('\n'), /agent list on runtime:nas-1 failed/)
  assert.equal(errorLines().length, 1)
  await lookup.get({ hostId: HOST, workspace: WORKSPACE })
  assert.equal(calls.length, 2, 'the failed answer is cached briefly')
  assert.equal(errorLines().length, 1)
})

test('the lookup caches a successful answer for its TTL, per host and workspace', async () => {
  let now = 10_000
  const { calls, runCli } = fakeCli({
    agents: [],
    search: { kind: 'results', hits: [] }
  })
  const lookup = createRemoteSessionTitleLookup({
    runCli,
    now: () => now,
    cacheTtlMs: 1000,
    failureTtlMs: 500
  })
  await lookup.get({ hostId: HOST, workspace: WORKSPACE })
  await lookup.get({ hostId: HOST, workspace: WORKSPACE })
  assert.equal(calls.length, 2, 'second call is served from the cache')

  await lookup.get({ hostId: 'ssh:nas-1', workspace: WORKSPACE })
  assert.equal(calls.length, 4, 'a different host is cached separately')
  assert.deepEqual(calls[2], ['agent', 'list', '--json'], 'an ssh host has no --environment selector')

  now += 1500
  await lookup.get({ hostId: HOST, workspace: WORKSPACE })
  assert.equal(calls.length, 6, 'the entry expires after its TTL')
})

test('search with a path containing spaces is quoted, and empty hits keep history empty', async () => {
  const { calls, runCli } = fakeCli({
    agents: [],
    search: { kind: 'results', hits: [{ sessionId: '01a25f8c-c20b-7469-a451-9711a049fe48', title: '  ' }] }
  })
  const lookup = createRemoteSessionTitleLookup({ runCli })
  const answer = await lookup.get({
    hostId: 'ssh:nas-1',
    workspace: { path: '/home/shay/my project' }
  })
  assert.deepEqual(answer.historySessions, [])
  assert.equal(calls[1][2], 'path:"/home/shay/my project"')
})


test('a current event Orca id replaces a stale index link instead of duplicating or mis-titling', async () => {
  const ORCA = '2d3f7393-0000-4000-8000-0000000000dd'
  const CURRENT = '01a25f8c-c20b-7469-a451-9711a049fe49'
  const OLD = '01a25f8c-c20b-7469-a451-9711a049fe4a'
  const stale = fakeCli({
    agents: [{ worktreeId: RAW_ID, orcaSessionId: ORCA, title: '当前标签' }],
    search: {
      kind: 'results',
      hits: [{ sessionId: OLD, title: '旧标题', structuredSession: { sessionId: ORCA } }]
    }
  })
  const staleAnswer = await createRemoteSessionTitleLookup({ runCli: stale.runCli }).get({
    hostId: HOST,
    workspace: WORKSPACE,
    currentSessionId: CURRENT,
    currentOrcaSessionId: ORCA
  })
  assert.deepEqual(staleAnswer.openAgents, [{ sessionId: CURRENT, title: '当前标签' }])

  const fresh = fakeCli({
    agents: [{ worktreeId: RAW_ID, orcaSessionId: ORCA, title: '当前标签' }],
    search: {
      kind: 'results',
      hits: [{ sessionId: CURRENT, title: '当前历史', structuredSession: { sessionId: ORCA } }]
    }
  })
  const freshAnswer = await createRemoteSessionTitleLookup({ runCli: fresh.runCli }).get({
    hostId: HOST,
    workspace: WORKSPACE,
    currentSessionId: CURRENT,
    currentOrcaSessionId: ORCA
  })
  assert.deepEqual(freshAnswer.openAgents, [{ sessionId: CURRENT, title: '当前标签' }])
})

test('remote focused agent prefers a live state, then newest, and ignores other workspaces', async () => {
  const agents = [
    { worktreeId: RAW_ID, orcaSessionId: 'o-done', title: 'done', state: 'done', updatedAt: 100, providerSessionId: 's-done' },
    { worktreeId: RAW_ID, orcaSessionId: 'o-work', title: 'work', state: 'working', updatedAt: 50, providerSessionId: 's-work' },
    { worktreeId: RAW_ID, orcaSessionId: 'o-blocked', title: 'blocked', state: 'blocked', updatedAt: 70, providerSessionId: 's-blocked' },
    { worktreeId: 'other::/home/shay/projects/other', orcaSessionId: 'o-other', title: 'other', state: 'working', updatedAt: 999, providerSessionId: 's-other' }
  ]
  const live = await createRemoteSessionTitleLookup({ runCli: fakeCli({ agents }).runCli }).get({
    hostId: HOST,
    workspace: WORKSPACE
  })
  assert.equal(live.focused.sessionId, 's-blocked')
  assert.equal(live.focused.state, 'blocked')
  assert.equal(live.focused.title, 'blocked')

  const doneOnly = await createRemoteSessionTitleLookup({
    runCli: fakeCli({
      agents: [
        { worktreeId: RAW_ID, orcaSessionId: 'o-old', title: 'old', state: 'done', updatedAt: 20, providerSessionId: 's-old' },
        { worktreeId: RAW_ID, orcaSessionId: 'o-new', title: 'new', state: 'done', updatedAt: 90, providerSessionId: 's-new' }
      ]
    }).runCli
  }).get({ hostId: HOST, workspace: WORKSPACE })
  assert.equal(doneOnly.focused.sessionId, 's-new')

  const none = await createRemoteSessionTitleLookup({ runCli: fakeCli({ agents: [] }).runCli }).get({
    hostId: HOST,
    workspace: WORKSPACE
  })
  assert.equal(none.focused, null)
})

test('a done open chat without structuredSession maps by exact updatedAt inside its workspace', async () => {
  const ORCA = '15629e59-0000-4000-8000-000000000001'
  const PROVIDER = '01a277dc-0000-7000-8000-000000000001'
  const UPDATED = Date.parse('2026-12-21T04:22:25.565Z')
  const { runCli } = fakeCli({
    agents: [
      {
        worktreeId: RAW_ID,
        orcaSessionId: ORCA,
        kind: 'chat',
        agent: 'pi',
        state: 'done',
        title: 'MN 管理者',
        updatedAt: UPDATED
      }
    ],
    search: {
      kind: 'results',
      hits: [
        // Same title on an older session: only the exact timestamp may pick this one.
        {
          agent: 'pi',
          sessionId: PROVIDER,
          title: 'MN 管理者',
          cwd: PATH,
          updatedAt: '2026-12-21T04:22:25.565Z'
        },
        {
          agent: 'pi',
          sessionId: 'older-session',
          title: 'MN 管理者',
          cwd: PATH,
          updatedAt: '2026-12-20T04:22:25.565Z'
        },
        // Same timestamp and title in another directory must not make the match ambiguous.
        {
          agent: 'pi',
          sessionId: 'other-workspace',
          title: 'MN 管理者',
          cwd: '/home/shay/projects/other',
          updatedAt: '2026-12-21T04:22:25.565Z'
        }
      ]
    }
  })
  const answer = await createRemoteSessionTitleLookup({ runCli }).get({
    hostId: HOST,
    workspace: WORKSPACE
  })
  assert.deepEqual(answer.focused, {
    sessionId: PROVIDER,
    agent: 'pi',
    state: 'done',
    title: 'MN 管理者',
    orcaSessionId: ORCA,
    stateStartedAt: UPDATED
  })
  assert.deepEqual(answer.openAgents, [{ sessionId: PROVIDER, title: 'MN 管理者' }])
})

test('a done chat 86 ms off the search hit maps inside the same second even when the title differs', async () => {
  const ORCA = '15629e59-0000-4000-8000-000000000004'
  const PROVIDER = '01a277dc-0000-7000-8000-000000000004'
  const { runCli } = fakeCli({
    agents: [
      {
        worktreeId: RAW_ID,
        orcaSessionId: ORCA,
        kind: 'chat',
        agent: 'pi',
        state: 'done',
        title: '无限幻想/MN 管理者',
        updatedAt: 1797826945651
      }
    ],
    search: {
      kind: 'results',
      hits: [
        {
          agent: 'pi',
          sessionId: PROVIDER,
          title: 'MN 管理者',
          cwd: PATH,
          updatedAt: '2026-12-21T04:22:25.565Z'
        }
      ]
    }
  })
  const answer = await createRemoteSessionTitleLookup({ runCli }).get({
    hostId: HOST,
    workspace: WORKSPACE
  })
  assert.equal(answer.focused?.sessionId, PROVIDER)
  assert.equal(answer.focused?.orcaSessionId, ORCA)
  assert.equal(answer.focused?.title, '无限幻想/MN 管理者')
})

test('a unique exact title is the secondary fallback when updatedAt differs inside the workspace', async () => {
  const ORCA = '15629e59-0000-4000-8000-000000000002'
  const PROVIDER = '01a277dc-0000-7000-8000-000000000002'
  const { runCli } = fakeCli({
    agents: [
      {
        worktreeId: RAW_ID,
        orcaSessionId: ORCA,
        agent: 'pi',
        state: 'done',
        title: '无限幻想 / MN 管理者',
        // Days away: not even the same-second fallback applies, so the unique title must answer.
        updatedAt: Date.parse('2026-12-19T00:00:00.000Z')
      }
    ],
    search: {
      kind: 'results',
      hits: [
        {
          agent: 'pi',
          sessionId: PROVIDER,
          title: '无限幻想 / MN 管理者',
          cwd: PATH,
          updatedAt: '2026-12-21T04:22:25.565Z'
        },
        {
          agent: 'pi',
          sessionId: 'same-title-elsewhere',
          title: '无限幻想 / MN 管理者',
          cwd: '/home/shay/projects/other',
          updatedAt: '2026-12-21T04:22:25.565Z'
        }
      ]
    }
  })
  const answer = await createRemoteSessionTitleLookup({ runCli }).get({
    hostId: HOST,
    workspace: WORKSPACE
  })
  assert.equal(answer.focused?.sessionId, PROVIDER)
  assert.equal(answer.focused?.orcaSessionId, ORCA)
  assert.deepEqual(answer.openAgents, [{ sessionId: PROVIDER, title: '无限幻想 / MN 管理者' }])
})

test('fallback mapping refuses ambiguous, wrong-agent, or other-workspace matches instead of guessing', async () => {
  const ORCA = '15629e59-0000-4000-8000-000000000003'
  const UPDATED = Date.parse('2026-12-21T04:22:25.565Z')
  const row = {
    worktreeId: RAW_ID,
    orcaSessionId: ORCA,
    agent: 'pi',
    state: 'done',
    title: 'MN 管理者',
    updatedAt: UPDATED
  }
  const lookupFor = (hits) =>
    createRemoteSessionTitleLookup({
      runCli: fakeCli({ agents: [row], search: { kind: 'results', hits } }).runCli
    }).get({ hostId: HOST, workspace: WORKSPACE })

  const ambiguous = await lookupFor([
    { agent: 'pi', sessionId: 'a', title: 'MN 管理者', cwd: PATH, updatedAt: '2026-12-21T04:22:25.565Z' },
    { agent: 'pi', sessionId: 'b', title: 'MN 管理者', cwd: PATH, updatedAt: '2026-12-21T04:22:25.565Z' }
  ])
  assert.equal(ambiguous.focused, null)

  const otherWorkspace = await lookupFor([
    { agent: 'pi', sessionId: 'a', title: 'MN 管理者', cwd: '/home/shay/projects/other', updatedAt: '2026-12-21T04:22:25.565Z' }
  ])
  assert.equal(otherWorkspace.focused, null)

  const wrongAgent = await lookupFor([
    { agent: 'claude', sessionId: 'a', title: 'MN 管理者', cwd: PATH, updatedAt: '2026-12-21T04:22:25.565Z' }
  ])
  assert.equal(wrongAgent.focused, null)
})
