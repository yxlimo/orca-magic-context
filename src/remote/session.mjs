// Reads Magic Context from a remote Orca environment over an Orca terminal.
//
// A plugin worker always runs on the machine that hosts Orca's plugin service (the local desktop,
// or the headless server the panel connects to). A workspace on a paired environment (`hostId`
// `runtime:<environment>`) or an SSH host (`ssh:<connection>`) keeps its Magic Context database on
// that other machine. This module opens one small terminal in the remote workspace, uploads the
// read-only helper (`helper-scripts.mjs`), and sends it query requests; the helper answers with the
// rows the panel needs and never sends the database file.
//
// The transport is serialised per host: the worker may poll and refresh at once, and one terminal
// has one stdin stream. A failed channel is closed and rebuilt once on the next request.

import { gzipSync } from 'node:zlib'
import { runCli as defaultRunCli, scopeArgs } from './cli.mjs'
import { helperSource } from './helper-scripts.mjs'

const PROBE_BEGIN = '__MC_PROBE_BEGIN__'
const PROBE_END = '__MC_PROBE_END__'
const REQUEST_PREFIX = 'MCREQ '
const RESPONSE_LINE = /^MC_RESP (\S+) (\d+) (\d+) (.*)$/
const CHUNK_SIZE = 2000
const READ_LIMIT = 2000

class TransportError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TransportError'
    this.transport = true
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function stripAnsi(value) {
  return String(value ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
}

/**
 * One remote reader. `runCli` and `sleep` are seams tests replace; `log` receives the few lines
 * worth keeping in `orca plugin logs`.
 */
export function createRemoteReader({
  runCli = defaultRunCli,
  log = () => {},
  sleep = defaultSleep,
  now = () => Date.now(),
  cliOptions = {},
  timeoutMs = 15_000,
  pollMs = 120,
  closeTimeoutMs = 5_000
} = {}) {
  const hosts = new Map()
  let terminalCounter = 0
  let closed = false

  const hostState = (hostId) => {
    let state = hosts.get(hostId)
    if (!state) {
      state = {
        hostId,
        terminalId: null,
        cursor: null,
        backend: null,
        candidates: null,
        requestId: 0,
        lastStatus: null,
        queue: Promise.resolve()
      }
      hosts.set(hostId, state)
    }
    return state
  }

  const cli = async (state, args, { timeout = timeoutMs } = {}) => {
    if (closed) {
      throw new TransportError('the remote reader was closed')
    }
    const result = await runCli(args, { ...cliOptions, timeoutMs: timeout })
    if (!result || result.ok !== true) {
      throw new TransportError(result?.error ?? 'orca CLI did not answer')
    }
    return result.result ?? {}
  }

  const sendCommand = async (state, command) => {
    await cli(state, [
      'terminal',
      'send',
      '--json',
      ...scopeArgs(state.hostId),
      '--terminal',
      state.terminalId,
      '--text',
      command,
      '--enter'
    ])
  }

  const readTerminal = async (state) => {
    const args = [
      'terminal',
      'read',
      '--json',
      ...scopeArgs(state.hostId),
      '--terminal',
      state.terminalId,
      '--limit',
      String(READ_LIMIT)
    ]
    if (state.cursor !== null && state.cursor !== undefined) {
      args.push('--cursor', String(state.cursor))
    }
    const answer = await cli(state, args)
    const terminal = answer.terminal ?? {}
    const lines = Array.isArray(terminal.tail) ? terminal.tail.map((line) => stripAnsi(line)) : []
    if (terminal.nextCursor !== undefined && terminal.nextCursor !== null) {
      state.cursor = terminal.nextCursor
    } else if (state.cursor === null) {
      // An older host has no line cursors: keep reading the tail preview and dedupe responses.
      state.cursor = null
    }
    state.lastStatus = terminal.status ?? state.lastStatus
    return { lines, status: terminal.status ?? 'unknown', terminal }
  }

  const pollUntil = async (state, predicate, { timeout = timeoutMs, what = 'output' } = {}) => {
    const collected = []
    const started = now()
    for (;;) {
      if (closed) {
        throw new TransportError('the remote reader was closed')
      }
      const read = await readTerminal(state)
      collected.push(...read.lines)
      const answer = predicate(collected, read)
      if (answer !== false && answer !== undefined && answer !== null) {
        return answer
      }
      if (read.status === 'exited') {
        const tail = collected.slice(-12).join(' | ')
        throw new TransportError(`remote terminal exited while waiting for ${what}${tail ? `: ${tail}` : ''}`)
      }
      if (now() - started > timeout) {
        const tail = collected.slice(-8).join(' | ')
        throw new TransportError(
          `remote terminal did not answer ${what} within ${Math.round(timeout / 1000)}s${tail ? ` (last: ${tail.slice(0, 300)})` : ''}`
        )
      }
      await sleep(pollMs)
    }
  }

  const closeTerminal = async (state, { quiet = false } = {}) => {
    if (state.terminalId === null) return
    const handle = state.terminalId
    state.terminalId = null
    state.cursor = null
    state.backend = null
    state.lastStatus = null
    try {
      const result = await runCli(
        ['terminal', 'close', '--json', ...scopeArgs(state.hostId), '--terminal', handle],
        { ...cliOptions, timeoutMs: closeTimeoutMs }
      )
      if (!result?.ok && !quiet) {
        log(`mc: remote ${state.hostId} terminal ${handle} did not close — ${result?.error ?? 'no answer'}`)
      }
    } catch (error) {
      if (!quiet) {
        log(`mc: remote ${state.hostId} terminal ${handle} did not close — ${error?.message ?? error}`)
      }
    }
  }

  const createTerminal = async (state, options) => {
    const selectors = []
    if (typeof options.workspaceId === 'string' && options.workspaceId !== '') {
      selectors.push(options.workspaceId)
    }
    if (
      state.hostId.startsWith('runtime:') &&
      typeof options.workspacePath === 'string' &&
      options.workspacePath !== ''
    ) {
      selectors.push(`path:${options.workspacePath}`)
    }
    if (selectors.length === 0) {
      throw new TransportError(
        state.hostId.startsWith('ssh:')
          ? 'the ssh workspace has no Orca workspace id to open a terminal in; its path is not used because a local path selector could open another host`s workspace'
          : 'the remote workspace has neither an id nor a directory to open a terminal in'
      )
    }
    let lastError = 'no workspace selector was accepted'
    for (const selector of selectors) {
      try {
        const result = await cli(state, [
          'terminal',
          'create',
          '--json',
          ...scopeArgs(state.hostId),
          '--worktree',
          selector,
          '--title',
          'mc-reader'
        ])
        const handle = result?.terminal?.handle ?? result?.handle
        if (typeof handle === 'string' && handle !== '') {
          state.terminalId = handle
          state.cursor = null
          state.backend = null
          state.lastStatus = null
          return
        }
        lastError = 'terminal create answered without a handle'
      } catch (error) {
        lastError = error?.message ?? String(error)
      }
    }
    throw new TransportError(`could not open a remote terminal: ${lastError}`)
  }

  const probeBackends = async (state) => {
    // The markers are split in the typed command so the shell's echo of the command line does not
    // look like the marker output.
    await sendCommand(
      state,
      `printf '%s%s\\n' __MC_PROBE_ BEGIN__; command -v python3; command -v python; command -v node; printf '%s%s\\n' __MC_PROBE_ END__`
    )
    const lines = await pollUntil(
      state,
      (all) => {
        const begin = all.findIndex((line) => line.trim() === PROBE_BEGIN)
        if (begin < 0) return false
        const end = all.findIndex((line, index) => index > begin && line.trim() === PROBE_END)
        if (end < 0) return false
        return all.slice(begin + 1, end)
      },
      { what: 'the remote host probe' }
    )
    const found = lines.map((line) => line.trim()).filter(Boolean)
    const candidates = []
    if (found.some((line) => line.endsWith('python3'))) candidates.push({ backend: 'python', command: 'python3' })
    if (found.some((line) => line.endsWith('python'))) candidates.push({ backend: 'python', command: 'python' })
    if (found.some((line) => line.endsWith('node'))) candidates.push({ backend: 'node', command: 'node' })
    if (candidates.length === 0) {
      throw new TransportError(
        'the remote host has neither python3, python nor node in PATH; the Magic Context reader needs one of them'
      )
    }
    return candidates
  }

  const uploadAndStart = async (state, candidate) => {
    const token = `${process.pid}-${++terminalCounter}`
    const source = helperSource(candidate.backend)
    const payload = gzipSync(Buffer.from(source, 'utf8'), { level: 9 }).toString('base64')
    const base = `/tmp/mc-reader-${token}`
    const scriptPath = `${base}.${candidate.backend === 'node' ? 'mjs' : 'py'}`
    const b64Path = `${base}.b64`
    // Every command is written without double quotes: the CLI runs on the local machine (on Windows
    // through cmd.exe) and the same text is parsed again by the remote POSIX shell. Single quotes
    // around the inline decoder scripts survive both layers; a `"` would need two different escaping
    // rules and break one of them.
    await sendCommand(state, `: > ${b64Path}`)
    for (let index = 0; index < payload.length; index += CHUNK_SIZE) {
      const chunk = payload.slice(index, index + CHUNK_SIZE)
      await sendCommand(state, `printf %s ${chunk} >> ${b64Path}`)
    }
    if (candidate.backend === 'node') {
      const nodeScript =
        'const fs=require(String.fromCharCode(102,115)),z=require(String.fromCharCode(122,108,105,98));' +
        'fs.writeFileSync(process.argv[1],z.gunzipSync(Buffer.from(' +
        'fs.readFileSync(process.argv[2],String.fromCharCode(117,116,102,56)),' +
        'String.fromCharCode(98,97,115,101,54,52))))'
      await sendCommand(state, `node -e '${nodeScript}' ${scriptPath} ${b64Path}; rm -f ${b64Path}`)
      await sendCommand(state, `exec node ${scriptPath}`)
    } else {
      const pyScript =
        'import base64,gzip,sys;open(sys.argv[1],chr(119)+chr(98)).write(' +
        'gzip.decompress(base64.b64decode(open(sys.argv[2]).read())))'
      await sendCommand(state, `${candidate.command} -c '${pyScript}' ${scriptPath} ${b64Path}; rm -f ${b64Path}`)
      await sendCommand(state, `exec ${candidate.command} -u ${scriptPath}`)
    }
    await pollUntil(
      state,
      (all) => {
        const line = all.map((item) => item.trim()).find((item) => item === 'MC_READY python' || item === 'MC_READY node')
        if (line) return line
        const error = all.map((item) => item.trim()).find((item) => item.startsWith('MC_HELPER_ERROR'))
        if (error) throw new TransportError(`remote helper failed to start: ${error.slice(0, 300)}`)
        return false
      },
      { what: 'the remote reader to start' }
    )
    state.backend = candidate.backend
  }

  const closeStaleReaders = async (state, options) => {
    let answer
    try {
      answer = await cli(
        state,
        ['terminal', 'list', '--json', ...scopeArgs(state.hostId), '--limit', '100'],
        { timeout: 5_000 }
      )
    } catch {
      return
    }
    const rows = Array.isArray(answer?.terminals) ? answer.terminals : []
    const sameWorkspace = (row) => {
      if (row?.title !== 'mc-reader') return false
      if (typeof options.workspaceId === 'string' && options.workspaceId !== '') {
        if (row.worktreeId === options.workspaceId) return true
        if (typeof row.ptyId === 'string' && row.ptyId.startsWith(`${options.workspaceId}@@`)) return true
      }
      if (typeof options.workspacePath === 'string' && options.workspacePath !== '') {
        if (row.worktreePath === options.workspacePath) return true
      }
      return false
    }
    let closedCount = 0
    for (const row of rows) {
      if (!sameWorkspace(row) || typeof row.handle !== 'string' || row.handle === '') continue
      try {
        const result = await runCli(
          ['terminal', 'close', '--json', ...scopeArgs(state.hostId), '--terminal', row.handle],
          { ...cliOptions, timeoutMs: closeTimeoutMs }
        )
        if (result?.ok) closedCount += 1
      } catch {
        // A stale terminal that cannot be closed must not stop the new reader.
      }
    }
    if (closedCount > 0) {
      log(
        `mc: remote ${state.hostId} closed ${closedCount} stale mc-reader terminal${closedCount === 1 ? '' : 's'}`
      )
    }
  }

  const ensureReady = async (state, options) => {
    if (closed) {
      throw new TransportError('the remote reader was closed')
    }
    if (state.terminalId !== null && state.backend !== null) {
      return
    }
    if (state.terminalId === null) {
      await closeStaleReaders(state, options)
      await createTerminal(state, options)
      try {
        // Establish a cursor before anything is typed so old prompt text is not read as a response.
        await readTerminal(state)
        state.candidates = await probeBackends(state)
      } catch (error) {
        // A host with no usable interpreter must not leave its probe terminal open.
        await closeTerminal(state, { quiet: true })
        throw error
      }
    }
    const candidates = state.candidates ?? []
    let lastError = null
    while (candidates.length > 0) {
      const candidate = candidates[0]
      try {
        await uploadAndStart(state, candidate)
        candidates.shift()
        state.candidates = candidates
        log(
          `mc: remote ${state.hostId} reader ready (${candidate.backend}, terminal ${state.terminalId})`
        )
        return
      } catch (error) {
        lastError = error
        candidates.shift()
        state.candidates = candidates
        log(
          `mc: remote ${state.hostId} ${candidate.command} reader failed — ${error?.message ?? error}`
        )
        await closeTerminal(state, { quiet: true })
        if (candidates.length > 0) {
          await createTerminal(state, options)
          await readTerminal(state)
        }
      }
    }
    throw new TransportError(
      lastError?.message ?? 'no usable remote interpreter (python3, python or node) could start the reader'
    )
  }

  const waitResponse = async (state, id) => {
    const chunks = new Map()
    let total = null
    await pollUntil(
      state,
      (lines) => {
        for (const line of lines) {
          const match = RESPONSE_LINE.exec(line.trim())
          if (!match || match[1] !== id) continue
          total = Number(match[3])
          chunks.set(Number(match[2]), match[4])
        }
        return total !== null && chunks.size >= total
      },
      { what: `the remote read (${id})` }
    )
    const ordered = []
    for (let index = 1; index <= total; index += 1) {
      ordered.push(chunks.get(index) ?? '')
    }
    try {
      return JSON.parse(Buffer.from(ordered.join(''), 'base64').toString('utf8'))
    } catch (error) {
      throw new TransportError(`remote reader sent an unreadable answer: ${error?.message ?? error}`)
    }
  }

  const attempt = async (state, options) => {
    await ensureReady(state, options)
    const id = `r${++state.requestId}`
    const request = {
      id,
      dbPath: typeof options.dbPath === 'string' ? options.dbPath : '',
      params: options.params ?? {},
      workspacePath: typeof options.workspacePath === 'string' ? options.workspacePath : ''
    }
    const line = REQUEST_PREFIX + Buffer.from(JSON.stringify(request), 'utf8').toString('base64')
    await sendCommand(state, line)
    return waitResponse(state, id)
  }

  const readRemote = (options = {}) => {
    if (closed) {
      return Promise.resolve({ ok: false, error: 'the remote reader was closed' })
    }
    const hostId = options.hostId
    if (typeof hostId !== 'string' || hostId === '') {
      return Promise.resolve({ ok: false, error: 'no remote host was named' })
    }
    const state = hostState(hostId)
    const run = async () => {
      try {
        return await attempt(state, options)
      } catch (error) {
        if (!error?.transport) {
          return { ok: false, error: error?.message ?? String(error) }
        }
        if (closed) {
          return { ok: false, error: 'the remote reader was closed' }
        }
        // A terminal that exited or a helper that stopped answering is rebuilt once; a query that
        // merely failed (missing database, older schema) came back as a normal answer and is not here.
        log(`mc: remote ${hostId} read failed — ${error.message}`)
        await closeTerminal(state, { quiet: true })
        if (closed) {
          return { ok: false, error: 'the remote reader was closed' }
        }
        try {
          return await attempt(state, options)
        } catch (retryError) {
          await closeTerminal(state, { quiet: true })
          if (closed) {
            return { ok: false, error: 'the remote reader was closed' }
          }
          log(`mc: remote ${hostId} read still failing — ${retryError?.message ?? retryError}`)
          return { ok: false, error: retryError?.message ?? String(retryError) }
        }
      }
    }
    const task = state.queue.then(run, run)
    state.queue = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }

  const closeAll = async () => {
    closed = true
    for (const state of hosts.values()) {
      await closeTerminal(state, { quiet: true })
    }
    hosts.clear()
  }

  return { readRemote, closeAll }
}
