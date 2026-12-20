// The remote reader's transport: one terminal per host, a probe, an uploaded helper, chunked
// request/response lines, and one rebuild when the terminal dies.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

import { projectIdentityForDirectory } from '../mc/identity.mjs'
import { queryParams } from '../mc/query.mjs'
import { fixtureDb, SESSION, tempDir } from '../mc/test-fixture.mjs'
import { createRemoteReader } from './session.mjs'

function parseArgs(args) {
  const flags = {}
  const rest = []
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]
    if (value.startsWith('--')) {
      const next = args[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[value] = next
        index += 1
      } else {
        flags[value] = true
      }
    } else {
      rest.push(value)
    }
  }
  return { flags, rest }
}

function makeFakeCli({
  backend = 'node',
  failSelectors = new Set(),
  exitOnFirstRequest = false,
  alwaysExit = false,
  neverRespond = false,
  staleTerminals = []
} = {}) {
  const calls = []
  const terminals = new Map()
  const stale = new Map(staleTerminals.map((row) => [row.handle, { ...row, closed: false }]))
  let nextTerminal = 0
  let responseParts = 2
  let exitPending = exitOnFirstRequest

  const append = (terminal, line) => {
    terminal.lines.push(line)
  }

  const emitResponse = (terminal, text) => {
    const encoded = text.slice('MCREQ '.length)
    const request = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
    const payload = {
      ok: true,
      id: request.id,
      dbPath: request.dbPath,
      projectPath: request.workspacePath ? 'git:remote-project' : null,
      projectFrom: request.workspacePath ? 'workspace' : null,
      echo: request.params?.c0 ?? null,
      big: 'x'.repeat(420)
    }
    const full = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
    const size = Math.ceil(full.length / responseParts)
    const chunks = []
    for (let index = 0; index < full.length; index += size) chunks.push(full.slice(index, index + size))
    chunks.forEach((chunk, index) => {
      append(terminal, `MC_RESP ${request.id} ${index + 1} ${chunks.length} ${chunk}`)
    })
  }

  const runCli = async (args) => {
    calls.push(args)
    const { flags, rest } = parseArgs(args)
    const command = rest[1]
    if (command === 'list') {
      return {
        ok: true,
        result: { terminals: [...stale.values()].filter((row) => !row.closed) }
      }
    }
    if (command === 'create') {
      if (failSelectors.has(flags['--worktree'])) {
        return { ok: false, error: `selector not found: ${flags['--worktree']}` }
      }
      const handle = `term_${++nextTerminal}`
      terminals.set(handle, {
        handle,
        lines: [],
        cursor: 0,
        status: 'running',
        ready: false,
        closed: false,
        createdArgs: args,
        exitOnRequest: exitPending
      })
      exitPending = false
      return { ok: true, result: { terminal: { handle } } }
    }
    if (command === 'send') {
      const terminal = terminals.get(flags['--terminal'])
      if (!terminal || terminal.closed) {
        return { ok: false, error: 'no such terminal' }
      }
      const text = String(flags['--text'] ?? '')
      if (text.includes('__MC_PROBE_')) {
        append(terminal, '__MC_PROBE_BEGIN__')
        if (backend === 'python') append(terminal, '/usr/bin/python3')
        if (backend === 'node') append(terminal, '/usr/bin/node')
        append(terminal, '__MC_PROBE_END__')
      } else if (text.startsWith('exec ')) {
        terminal.ready = true
        append(terminal, `MC_READY ${backend}`)
      } else if (text.startsWith('MCREQ ')) {
        if (alwaysExit || terminal.exitOnRequest) {
          terminal.status = 'exited'
        } else if (!neverRespond) {
          emitResponse(terminal, text)
        }
      }
      return { ok: true, result: {} }
    }
    if (command === 'read') {
      const terminal = terminals.get(flags['--terminal'])
      if (!terminal) return { ok: false, error: 'no such terminal' }
      const tail = terminal.lines.slice(terminal.cursor)
      terminal.cursor = terminal.lines.length
      return {
        ok: true,
        result: {
          terminal: {
            tail,
            nextCursor: terminal.cursor,
            status: terminal.status
          }
        }
      }
    }
    if (command === 'close') {
      const handle = flags['--terminal']
      const terminal = terminals.get(handle)
      if (terminal) terminal.closed = true
      else if (stale.has(handle)) stale.get(handle).closed = true
      return { ok: true, result: {} }
    }
    return { ok: false, error: `unexpected command ${command}` }
  }

  return { runCli, calls, terminals, stale }
}

const readOptions = {
  hostId: 'ssh:nas-1',
  workspaceId: 'folder:media',
  workspacePath: '/remote/media-nexus',
  dbPath: '/remote/context.db',
  params: { c0: 'session-1', c1: '', c2: '', projectPath: '', since: 1, limit: 20 }
}

test('reads over one terminal, serialises concurrent requests, and chunks the answer', async () => {
  const fake = makeFakeCli({ backend: 'node' })
  const logs = []
  const reader = createRemoteReader({ runCli: fake.runCli, log: (line) => logs.push(line), sleep: async () => {} })
  const [first, second] = await Promise.all([
    reader.readRemote(readOptions),
    reader.readRemote({ ...readOptions, params: { ...readOptions.params, c0: 'session-2' } })
  ])
  assert.equal(first.ok, true)
  assert.equal(first.id, 'r1')
  assert.equal(first.echo, 'session-1')
  assert.equal(first.big, 'x'.repeat(420))
  assert.equal(second.ok, true)
  assert.equal(second.id, 'r2')
  assert.equal(second.echo, 'session-2')
  const creates = fake.calls.filter((args) => args[1] === 'create')
  assert.equal(creates.length, 1)
  assert.ok(creates[0].includes('--worktree'))
  assert.ok(creates[0].includes('folder:media'))
  assert.ok(!creates[0].includes('--environment'))
  const sent = fake.calls
    .filter((args) => args[1] === 'send')
    .map((args) => String(args[args.indexOf('--text') + 1]))
  assert.ok(sent.length > 0)
  assert.ok(
    sent.every((text) => !text.includes('"')),
    'upload commands must stay free of double quotes for Windows cmd.exe'
  )
  // A shell command line is split so its own echo cannot be mistaken for the marker.
  assert.ok(
    fake.calls.some((args) => args[1] === 'send' && String(args[args.indexOf('--text') + 1]).includes('MCREQ '))
  )
  assert.ok(logs.some((line) => line.includes('reader ready (node')))
  await reader.closeAll()
  assert.equal([...fake.terminals.values()][0].closed, true)
  const afterClose = await reader.readRemote(readOptions)
  assert.equal(afterClose.ok, false)
  assert.match(afterClose.error, /closed/)
})

test('a runtime host passes --environment and may fall back to its directory selector', async () => {
  const fake = makeFakeCli({ failSelectors: new Set(['folder:media']) })
  const reader = createRemoteReader({ runCli: fake.runCli, sleep: async () => {} })
  const result = await reader.readRemote({
    ...readOptions,
    hostId: 'runtime:nas-1',
    workspaceId: 'folder:media',
    workspacePath: '/home/shay/projects/media-nexus'
  })
  assert.equal(result.ok, true)
  const creates = fake.calls.filter((args) => args[1] === 'create')
  assert.equal(creates.length, 2)
  assert.ok(creates[0].includes('--environment'))
  assert.equal(creates[0][creates[0].indexOf('--environment') + 1], 'nas-1')
  assert.ok(creates[0].includes('folder:media'))
  assert.ok(creates[1].includes('path:/home/shay/projects/media-nexus'))
  await reader.closeAll()
})

test('an ssh host never guesses a local path when its workspace id is missing', async () => {
  const fake = makeFakeCli()
  const reader = createRemoteReader({ runCli: fake.runCli, sleep: async () => {} })
  const result = await reader.readRemote({
    ...readOptions,
    hostId: 'ssh:nas-1',
    workspaceId: '',
    workspacePath: '/home/shay/projects/media-nexus'
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /workspace/i)
  assert.equal(fake.calls.filter((args) => args[1] === 'create').length, 0)
  await reader.closeAll()
})

test('a dead terminal is rebuilt once and the request succeeds', async () => {
  const fake = makeFakeCli({ backend: 'python', exitOnFirstRequest: true })
  const logs = []
  const reader = createRemoteReader({ runCli: fake.runCli, log: (line) => logs.push(line), sleep: async () => {} })
  const result = await reader.readRemote(readOptions)
  assert.equal(result.ok, true)
  assert.match(result.id, /^r\d+$/)
  const creates = fake.calls.filter((args) => args[1] === 'create')
  assert.equal(creates.length, 2)
  const closes = fake.calls.filter((args) => args[1] === 'close')
  assert.equal(closes.length, 1)
  assert.ok(logs.some((line) => line.includes('read failed')))
  await reader.closeAll()
})

test('a terminal that keeps dying returns a failure after one rebuild and closes both', async () => {
  const fake = makeFakeCli({ alwaysExit: true })
  const logs = []
  const reader = createRemoteReader({ runCli: fake.runCli, log: (line) => logs.push(line), sleep: async () => {} })
  const result = await reader.readRemote(readOptions)
  assert.equal(result.ok, false)
  assert.match(result.error, /exited/)
  assert.equal(fake.calls.filter((args) => args[1] === 'create').length, 2)
  assert.equal(fake.calls.filter((args) => args[1] === 'close').length, 2)
  assert.ok(logs.some((line) => line.includes('still failing')))
  await reader.closeAll()
})

test('no usable interpreter is reported with the host and the probe output', async () => {
  const fake = makeFakeCli()
  // Make the probe report no python/python3/node at all.
  const original = fake.runCli
  const runCli = async (args) => {
    const result = await original(args)
    if (args[1] === 'send' && String(args[args.indexOf('--text') + 1]).includes('__MC_PROBE_')) {
      for (const terminal of fake.terminals.values()) {
        terminal.lines = terminal.lines.filter((line) => !line.startsWith('/usr/bin/'))
      }
    }
    return result
  }
  const reader = createRemoteReader({ runCli, sleep: async () => {} })
  const result = await reader.readRemote(readOptions)
  assert.equal(result.ok, false)
  assert.match(result.error, /neither python3, python nor node/)
  assert.equal(
    [...fake.terminals.values()][0].closed,
    true,
    'a probe with no usable interpreter closes its terminal instead of leaking it'
  )
  await reader.closeAll()
})

/** A real bash process behind the CLI seam: every uploaded shell command actually runs. */
function localShellCli({ env, cwd }) {
  const calls = []
  const lines = []
  let child = null
  let cursor = 0
  let exited = false
  let stderr = ''

  const consume = (stream) => {
    let pending = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => {
      pending += chunk
      let newline
      while ((newline = pending.indexOf('\n')) >= 0) {
        lines.push(pending.slice(0, newline).replace(/\r$/, ''))
        pending = pending.slice(newline + 1)
      }
    })
  }

  const runCli = async (args) => {
    calls.push(args)
    const { flags, rest } = parseArgs(args)
    const command = rest[1]
    if (command === 'create') {
      child = spawn('/bin/bash', ['--noprofile', '--norc'], { env, cwd })
      consume(child.stdout)
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        stderr += chunk
        lines.push(...chunk.split(/\r?\n/).filter(Boolean))
      })
      child.on('exit', () => {
        exited = true
      })
      return { ok: true, result: { terminal: { handle: 'local-shell' } } }
    }
    if (command === 'send') {
      if (!child || exited) return { ok: false, error: 'terminal is gone' }
      child.stdin.write(`${String(flags['--text'] ?? '')}\n`)
      return { ok: true, result: {} }
    }
    if (command === 'read') {
      const tail = lines.slice(cursor)
      cursor = lines.length
      return {
        ok: true,
        result: { terminal: { tail, nextCursor: cursor, status: exited ? 'exited' : 'running' } }
      }
    }
    if (command === 'close') {
      if (child && !exited) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 500)
          child.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
          child.kill('SIGTERM')
        })
      }
      return { ok: true, result: {} }
    }
    return { ok: false, error: `unexpected command ${command}` }
  }

  return { runCli, calls, stderr: () => stderr }
}

for (const backend of ['python', 'node']) {
  test(`a real shell executes the uploaded ${backend} helper end to end`, async () => {
    const { dir, cleanup } = tempDir()
    try {
      const dbPath = join(dir, 'context.db')
      fixtureDb(dbPath, { project: 'git:remote-project' })
      const workspace = join(dir, 'workspace')
      mkdirSync(workspace)
      let env = { ...process.env, TMPDIR: dir }
      if (backend === 'node') {
        // Restrict PATH to a directory holding only node, so the probe must choose the Node helper.
        const bin = join(dir, 'bin')
        mkdirSync(bin)
        symlinkSync(process.execPath, join(bin, 'node'))
        env = { ...process.env, PATH: bin, TMPDIR: dir }
      }
      const shell = localShellCli({ env, cwd: workspace })
      const reader = createRemoteReader({
        runCli: shell.runCli,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
        pollMs: 10
      })
      const result = await reader.readRemote({
        hostId: 'ssh:nas-1',
        workspaceId: 'folder:media',
        workspacePath: workspace,
        dbPath,
        params: queryParams({ sessionId: SESSION, now: Date.now() })
      })
      assert.equal(result.ok, true, `${result.error ?? ''} ${shell.stderr()}`)
      assert.equal(result.projectPath, projectIdentityForDirectory(workspace))
      assert.equal(result.queries.sessionRow.rows[0].session_id, SESSION)
      await reader.closeAll()
    } finally {
      cleanup()
    }
  })
}


test('stale mc-reader terminals in the same workspace are closed before a new reader starts', async () => {
  const fake = makeFakeCli({
    staleTerminals: [
      {
        handle: 'term_old',
        title: 'mc-reader',
        worktreeId: 'folder:media',
        worktreePath: '/remote/media-nexus',
        ptyId: 'folder:media@@a'
      },
      {
        handle: 'term_other_user',
        title: 'zsh',
        worktreeId: 'folder:media',
        worktreePath: '/remote/media-nexus'
      },
      {
        handle: 'term_other_ws',
        title: 'mc-reader',
        worktreeId: 'folder:other',
        worktreePath: '/remote/other',
        ptyId: 'folder:other@@b'
      }
    ]
  })
  const logs = []
  const reader = createRemoteReader({
    runCli: fake.runCli,
    log: (line) => logs.push(line),
    sleep: async () => {}
  })
  const result = await reader.readRemote(readOptions)
  assert.equal(result.ok, true)
  const closes = fake.calls
    .filter((args) => args[1] === 'close')
    .map((args) => args[args.indexOf('--terminal') + 1])
  assert.deepEqual(closes, ['term_old'])
  assert.equal(fake.stale.get('term_old').closed, true)
  assert.equal(fake.stale.get('term_other_user').closed, false)
  assert.equal(fake.stale.get('term_other_ws').closed, false)
  assert.match(logs.join('\n'), /closed 1 stale mc-reader terminal/)
  await reader.closeAll()
})


test('closeAll aborts a pending read without retrying or opening a second terminal', async () => {
  const fake = makeFakeCli({ neverRespond: true })
  const reader = createRemoteReader({
    runCli: fake.runCli,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
    pollMs: 5,
    timeoutMs: 5000
  })
  const pending = reader.readRemote(readOptions)
  for (let i = 0; i < 200; i += 1) {
    const requested = fake.calls.some(
      (args) =>
        args[1] === 'send' &&
        String(args[args.indexOf('--text') + 1] ?? '').startsWith('MCREQ ')
    )
    if (requested) break
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  const started = Date.now()
  await reader.closeAll()
  const answer = await pending
  assert.equal(answer.ok, false)
  assert.match(answer.error, /closed/)
  assert.ok(Date.now() - started < 1000)
  assert.equal(
    fake.calls.filter((args) => args[1] === 'create').length,
    1,
    'no second terminal is opened after close'
  )
  assert.equal([...fake.terminals.values()][0].closed, true)
})
