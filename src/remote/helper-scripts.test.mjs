// The helper scripts uploaded to a remote host: both must return the same rows the local reader
// returns for the same database and query plan, and must open the database read-only.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { projectIdentityForDirectory } from '../mc/identity.mjs'
import { queryParams, readPanelData } from '../mc/query.mjs'
import { fixtureDb, SESSION, tempDir } from '../mc/test-fixture.mjs'
import { helperSource } from './helper-scripts.mjs'

function parseResponses(stdout) {
  const lines = stdout.split(/\r?\n/)
  const ready = lines.find((line) => line.startsWith('MC_READY '))
  const chunks = new Map()
  let id = null
  let total = 0
  for (const line of lines) {
    const match = /^MC_RESP (\S+) (\d+) (\d+) (.*)$/.exec(line.trim())
    if (!match) continue
    id = match[1]
    total = Number(match[3])
    chunks.set(Number(match[2]), match[4])
  }
  assert.ok(ready, `helper did not announce itself: ${stdout.slice(0, 200)}`)
  assert.ok(id !== null && chunks.size >= total, `helper response incomplete: ${stdout.slice(0, 200)}`)
  const ordered = []
  for (let index = 1; index <= total; index += 1) ordered.push(chunks.get(index) ?? '')
  return {
    ready,
    response: JSON.parse(Buffer.from(ordered.join(''), 'base64').toString('utf8')),
    chunkCount: total,
    encodedLength: ordered.join('').length
  }
}

function runHelper(backend, request) {
  const source = helperSource(backend)
  const command = backend === 'node' ? process.execPath : 'python3'
  const args = backend === 'node' ? ['--input-type=module', '-e', source] : ['-u', '-c', source]
  const input = `MCREQ ${Buffer.from(JSON.stringify(request), 'utf8').toString('base64')}\n`
  const result = spawnSync(command, args, { input, encoding: 'utf8', timeout: 15_000 })
  assert.equal(result.status, 0, `${backend} helper failed: ${result.stderr}`)
  return parseResponses(result.stdout)
}

function helperRequest(dbPath, options = {}) {
  return {
    id: 'r1',
    dbPath,
    params: queryParams({ sessionId: SESSION, ...options }),
    workspacePath: options.workspacePath ?? '',
    configPath: options.configPath,
    versionPath: options.versionPath
  }
}

for (const backend of ['node', 'python']) {
  test(`${backend} helper returns the local reader's rows and a directory identity`, () => {
    const { dir, dbPath, cleanup } = tempDir()
    try {
      fixtureDb(dbPath, { project: 'git:remote-project' })
      const workspace = join(dir, 'remote-workspace')
      mkdirSync(workspace)
      const request = helperRequest(dbPath, { workspacePath: workspace })
      request.configPath = join(dir, 'missing-config.jsonc')
      request.versionPath = join(dir, 'package.json')
      writeFileSync(request.versionPath, JSON.stringify({ version: '0.50.1' }))
      const { ready, response } = runHelper(backend, request)
      assert.equal(ready, `MC_READY ${backend}`)
      assert.equal(response.ok, true)
      assert.equal(response.projectPath, projectIdentityForDirectory(workspace))
      assert.equal(response.projectFrom, 'workspace')
      assert.equal(response.files.version.text, JSON.stringify({ version: '0.50.1' }))
      assert.equal(response.files.config.exists, false)
      assert.equal(response.files.catalog.exists, false)
      const local = readPanelData(dbPath, {
        sessionId: SESSION,
        projectPath: response.projectPath,
        now: Date.now()
      })
      // The fixture session is bound to another project, so only the plan's session and global
      // queries are compared; the workspace path's project has no rows in this database.
      assert.deepEqual(
        JSON.parse(JSON.stringify(response.queries.sessionRow)),
        JSON.parse(JSON.stringify(local.queries.sessionRow))
      )
      assert.deepEqual(
        JSON.parse(JSON.stringify(response.queries.userProfileActive)),
        JSON.parse(JSON.stringify(local.queries.userProfileActive))
      )
      assert.deepEqual(
        JSON.parse(JSON.stringify(response.queries.projectBinding)),
        JSON.parse(JSON.stringify(local.queries.projectBinding))
      )
    } finally {
      cleanup()
    }
  })

  test(`${backend} helper falls back to the session's project binding when no directory is named`, () => {
    const { dbPath, cleanup } = tempDir()
    try {
      fixtureDb(dbPath, { project: 'git:remote-project' })
      const request = helperRequest(dbPath, { projectPath: '' })
      request.configPath = join(dbPath, '..', 'missing.jsonc')
      request.versionPath = join(dbPath, '..', 'missing-package.json')
      const { response } = runHelper(backend, request)
      assert.equal(response.ok, true)
      assert.equal(response.projectPath, 'git:remote-project')
      assert.equal(response.projectFrom, 'session')
      const sessionRow = response.queries.sessionRow.rows[0]
      assert.equal(sessionRow.session_id, SESSION)
      assert.ok(sessionRow.__m0Tokens)
    } finally {
      cleanup()
    }
  })

  test(`${backend} helper reports a missing database without creating it`, () => {
    const { dir, cleanup } = tempDir()
    try {
      const missing = join(dir, 'no-such-dir', 'context.db')
      const request = helperRequest(missing, { projectPath: '' })
      request.configPath = join(dir, 'missing.jsonc')
      request.versionPath = join(dir, 'missing-package.json')
      const { response } = runHelper(backend, request)
      assert.equal(response.ok, false)
      assert.equal(typeof response.error, 'string')
      assert.notEqual(response.error, '')
      assert.equal(response.dbPath, missing)
    } finally {
      cleanup()
    }
  })

  test(`${backend} helper matches the local git root-commit identity`, () => {
    const { dir, dbPath, cleanup } = tempDir()
    try {
      fixtureDb(dbPath)
      const repo = join(dir, 'repo')
      mkdirSync(repo)
      spawnSync('git', ['init', '-q'], { cwd: repo })
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
      writeFileSync(join(repo, 'a.txt'), 'a\n')
      spawnSync('git', ['add', 'a.txt'], { cwd: repo })
      spawnSync('git', ['commit', '-q', '-m', 'first'], { cwd: repo })
      const request = helperRequest(dbPath, { workspacePath: repo })
      request.configPath = join(dir, 'missing.jsonc')
      request.versionPath = join(dir, 'missing-package.json')
      const { response } = runHelper(backend, request)
      assert.equal(response.projectPath, projectIdentityForDirectory(repo))
      assert.match(response.projectPath, /^git:[0-9a-f]{40}$/)
    } finally {
      cleanup()
    }
  })
  test(`${backend} helper returns only payload columns for a session with huge cached fields`, () => {
    const { dir, dbPath, cleanup } = tempDir()
    try {
      fixtureDb(dbPath)
      const db = new DatabaseSync(dbPath)
      db.prepare(
        'update session_meta set trailing_blank_decisions = ?, auto_search_hint_decisions = ?, deferred_execute_state = ?, memory_block_cache = ? where session_id = ?'
      ).run('x'.repeat(500_000), 'y'.repeat(8192), 'z'.repeat(128_000), 'w'.repeat(60_000), SESSION)
      db.close()
      const request = helperRequest(dbPath, { projectPath: '' })
      request.configPath = join(dir, 'missing.jsonc')
      request.versionPath = join(dir, 'missing-package.json')
      const result = runHelper(backend, request)
      const { response } = result
      assert.equal(response.ok, true)
      const row = response.queries.sessionRow.rows[0]
      assert.equal(row.session_id, SESSION)
      assert.ok(row.__m0Tokens)
      for (const column of [
        'trailing_blank_decisions',
        'auto_search_hint_decisions',
        'deferred_execute_state',
        'memory_block_cache',
        'cached_m0_bytes',
        'cached_m1_bytes'
      ]) {
        assert.equal(Object.prototype.hasOwnProperty.call(row, column), false, `${column} must not cross the wire`)
      }
      const local = readPanelData(dbPath, {
        sessionId: SESSION,
        projectPath: '',
        now: Date.now()
      })
      assert.deepEqual(
        JSON.parse(JSON.stringify(response.queries.sessionRow)),
        JSON.parse(JSON.stringify(local.queries.sessionRow))
      )
      assert.ok(Buffer.byteLength(JSON.stringify(response), 'utf8') < 48 * 1024)
      assert.ok(result.chunkCount <= Math.ceil(result.encodedLength / 1000))
    } finally {
      cleanup()
    }
  })
}
