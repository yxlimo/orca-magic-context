// The remote workspace lookup: `workspace.list` on this machine's plugin host does not include a
// paired environment's worktrees, so the worker asks the Orca CLI for each saved environment's
// worktree list and matches the workspace `workspace.readContext` named.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createRemoteWorkspaceLookup, pluginWorkspaceId } from './workspace-lookup.mjs'

const ENV_ID = '94479a73-6977-481c-a841-2954f35e65d5'
const RAW_ID = '4c301d2c-7d78-4676-9254-4b433a9a752a::/home/shay/projects/media-nexus'
const IDENTITY_KEY = 'wt2:remote:33833cee-9f9f-4d11-9919-ce8c517d14de'

function nasWorktree(overrides = {}) {
  return {
    id: RAW_ID,
    repoId: '4c301d2c-7d78-4676-9254-4b433a9a752a',
    displayName: 'MediaNexus: feat/strm',
    branch: 'refs/heads/feat/strm',
    path: '/home/shay/projects/media-nexus',
    hostId: 'local',
    identity: { key: IDENTITY_KEY },
    ...overrides
  }
}

/** A fake Orca CLI: `environment list --json` and `worktree list --environment <id> --json`. */
function fakeCli({ environments = [{ id: ENV_ID, name: 'nas-1' }], worktreesByEnv = { [ENV_ID]: [nasWorktree()] }, environmentError = null, worktreeErrors = {} } = {}) {
  const calls = []
  const runCli = async (args, options) => {
    calls.push({ args, options })
    if (args[0] === 'environment' && args[1] === 'list') {
      if (environmentError !== null) {
        return { ok: false, error: environmentError }
      }
      return { ok: true, result: { environments } }
    }
    if (args[0] === 'worktree' && args[1] === 'list') {
      const environmentId = args[args.indexOf('--environment') + 1]
      if (worktreeErrors[environmentId]) {
        return { ok: false, error: worktreeErrors[environmentId] }
      }
      return { ok: true, result: { worktrees: worktreesByEnv[environmentId] ?? [] } }
    }
    return { ok: false, error: `unexpected command: ${args.join(' ')}` }
  }
  return { calls, runCli }
}

test('pluginWorkspaceId matches workspace.list: identity when present, raw otherwise, folder kept', () => {
  assert.equal(pluginWorkspaceId({ id: RAW_ID, identity: { key: IDENTITY_KEY } }), `identity:${IDENTITY_KEY}`)
  assert.equal(pluginWorkspaceId({ id: RAW_ID }), RAW_ID)
  assert.equal(pluginWorkspaceId({ id: 'folder:abc', identity: { key: 'ignored' } }), 'folder:abc')
})

test('matches a raw workspace id readContext named and returns the runtime host id', async () => {
  const { calls, runCli } = fakeCli()
  const lookup = createRemoteWorkspaceLookup({ runCli, log: () => {} })
  const row = await lookup.find({
    workspaceId: RAW_ID,
    branch: 'feat/strm',
    displayName: 'MediaNexus'
  })
  assert.notEqual(row, null)
  assert.equal(row.rawId, RAW_ID)
  assert.equal(row.id, `identity:${IDENTITY_KEY}`)
  assert.equal(row.hostId, `runtime:${ENV_ID}`)
  assert.equal(row.path, '/home/shay/projects/media-nexus')
  assert.equal(row.branch, 'feat/strm')
  assert.equal(row.environmentId, ENV_ID)
  assert.equal(row.environmentName, 'nas-1')
  assert.deepEqual(
    calls.map((call) => call.args),
    [
      ['environment', 'list', '--json'],
      ['worktree', 'list', '--environment', ENV_ID, '--limit', '10000', '--json']
    ]
  )
})

test('matches the identity id workspace.list would give when readContext already has the identity form', async () => {
  const { runCli } = fakeCli()
  const lookup = createRemoteWorkspaceLookup({ runCli, log: () => {} })
  const row = await lookup.find({ workspaceId: `identity:${IDENTITY_KEY}` })
  assert.notEqual(row, null)
  assert.equal(row.hostId, `runtime:${ENV_ID}`)
  assert.equal(row.rawId, RAW_ID)
})

test('falls back to branch and display name when the id differs, accepting the project name prefix', async () => {
  const { runCli } = fakeCli()
  const lookup = createRemoteWorkspaceLookup({ runCli, log: () => {} })
  const row = await lookup.find({
    workspaceId: 'some-other-repo-id::/home/shay/projects/media-nexus',
    branch: 'feat/strm',
    displayName: 'MediaNexus'
  })
  assert.notEqual(row, null)
  assert.equal(row.rawId, RAW_ID)
  assert.equal(row.hostId, `runtime:${ENV_ID}`)
})

test('does not borrow a workspace when labels are ambiguous across environments', async () => {
  const secondEnv = 'other-env-id'
  const { runCli } = fakeCli({
    environments: [
      { id: ENV_ID, name: 'nas-1' },
      { id: secondEnv, name: 'nas-2' }
    ],
    worktreesByEnv: {
      [ENV_ID]: [nasWorktree()],
      [secondEnv]: [
        nasWorktree({
          id: 'other-repo::/srv/media-nexus',
          identity: { key: 'wt2:remote:other' },
          path: '/srv/media-nexus'
        })
      ]
    }
  })
  const lookup = createRemoteWorkspaceLookup({ runCli, log: () => {} })
  const byLabels = await lookup.find({
    workspaceId: 'unknown::/elsewhere',
    branch: 'feat/strm',
    displayName: 'MediaNexus'
  })
  assert.equal(byLabels, null)
  const byId = await lookup.find({ workspaceId: RAW_ID })
  assert.notEqual(byId, null)
  assert.equal(byId.environmentId, ENV_ID)
})

test('caches the environment and worktree listing until the TTL expires', async () => {
  let clock = 1000
  const { calls, runCli } = fakeCli()
  const lookup = createRemoteWorkspaceLookup({
    runCli,
    log: () => {},
    now: () => clock,
    cacheTtlMs: 60_000
  })
  await lookup.find({ workspaceId: RAW_ID })
  await lookup.find({ workspaceId: RAW_ID })
  assert.equal(calls.length, 2, 'the second lookup uses the cache')
  clock += 60_001
  await lookup.find({ workspaceId: RAW_ID })
  assert.equal(calls.length, 4, 'an expired cache asks the CLI again')
})

test('a miss refreshes at most once per miss window', async () => {
  let clock = 1000
  const worktrees = []
  const { calls, runCli } = fakeCli({
    worktreesByEnv: { [ENV_ID]: worktrees }
  })
  const lookup = createRemoteWorkspaceLookup({
    runCli,
    log: () => {},
    now: () => clock,
    cacheTtlMs: 60_000,
    missRefreshMs: 30_000
  })
  assert.equal(await lookup.find({ workspaceId: RAW_ID }), null)
  assert.equal(calls.length, 2, 'the first miss does not reload what was just loaded')
  worktrees.push(nasWorktree())
  clock += 30_001
  const found = await lookup.find({ workspaceId: RAW_ID })
  assert.notEqual(found, null)
  assert.equal(calls.length, 4, 'the miss window triggers one reload')
})

test('a failing environment list is logged once and answered as no match', async () => {
  const logs = []
  const { calls, runCli } = fakeCli({ environmentError: 'orca CLI is not installed' })
  const lookup = createRemoteWorkspaceLookup({ runCli, log: (line) => logs.push(line) })
  assert.equal(await lookup.find({ workspaceId: RAW_ID }), null)
  assert.equal(await lookup.find({ workspaceId: RAW_ID }), null)
  assert.equal(calls.length, 1, 'the failure is cached like any other answer')
  const failures = logs.filter((line) => /environment list failed/.test(line))
  assert.equal(failures.length, 1)
  assert.match(failures[0], /orca CLI is not installed/)
})

test('a failing worktree list on one environment still searches the other', async () => {
  const secondEnv = 'second-env'
  const logs = []
  const { runCli } = fakeCli({
    environments: [
      { id: ENV_ID, name: 'nas-1' },
      { id: secondEnv, name: 'nas-2' }
    ],
    worktreeErrors: { [ENV_ID]: 'paired server unreachable' },
    worktreesByEnv: { [secondEnv]: [nasWorktree({ id: 'second::/srv/media-nexus' })] }
  })
  const lookup = createRemoteWorkspaceLookup({ runCli, log: (line) => logs.push(line) })
  const row = await lookup.find({ workspaceId: 'second::/srv/media-nexus' })
  assert.notEqual(row, null)
  assert.equal(row.hostId, `runtime:${secondEnv}`)
  assert.match(logs.join('\n'), /worktree list on nas-1 failed — paired server unreachable/)
})

test('an unexpected runCli throw is reported as no match rather than breaking the worker read', async () => {
  const logs = []
  const lookup = createRemoteWorkspaceLookup({
    runCli: async () => {
      throw new Error('spawn exploded')
    },
    log: (line) => logs.push(line)
  })
  assert.equal(await lookup.find({ workspaceId: RAW_ID }), null)
  assert.match(logs.join('\n'), /remote workspace lookup failed — spawn exploded/)
})
