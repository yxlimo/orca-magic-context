// The Orca CLI wrapper: launcher discovery, the Windows cmd.exe command line, and the JSON envelope.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { cliCandidates, quoteWindowsArg, resolveCliCommand, runCli, windowsCommandLine } from './cli.mjs'

test('the launcher order puts ORCA_CLI_COMMAND first and falls back to installed paths', () => {
  const home = '/home/person'
  const candidates = cliCandidates({ ORCA_CLI_COMMAND: '/custom/orca' }, 'linux', home)
  assert.equal(candidates[0], '/custom/orca')
  assert.ok(candidates.includes(join(home, '.config', 'orca', 'cli', 'bin', 'orca')))
  assert.ok(candidates.includes('orca'))

  const windows = cliCandidates({ LOCALAPPDATA: 'C:\\Users\\p\\AppData\\Local' }, 'win32', 'C:\\Users\\p')
  assert.ok(windows.includes(join('C:\\Users\\p', '.config', 'orca', 'cli', 'bin', 'orca.cmd')))
  assert.ok(windows.includes(join('C:\\Users\\p\\AppData\\Local', 'Programs', 'Orca', 'bin', 'orca.cmd')))
  assert.ok(windows.includes('orca.cmd'))
})

test('a configured launcher that exists is chosen over the fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-cli-'))
  try {
    const launcher = join(dir, 'orca')
    writeFileSync(launcher, '#!/bin/sh\n')
    const resolved = resolveCliCommand({ ORCA_CLI_COMMAND: launcher }, 'linux', dir)
    assert.deepEqual(resolved, { command: launcher, viaCmd: false })
    const missing = resolveCliCommand({ ORCA_CLI_COMMAND: join(dir, 'gone') }, 'linux', dir)
    assert.equal(missing.viaCmd, false)
    assert.equal(missing.command, 'orca')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the Windows command line quotes paths but leaves plain selectors and base64 alone', () => {
  assert.equal(quoteWindowsArg('folder:media'), 'folder:media')
  assert.equal(quoteWindowsArg('two words'), '"two words"')
  assert.equal(quoteWindowsArg(''), '""')
  const line = windowsCommandLine('C:\\Program Files\\Orca\\orca.cmd', [
    'terminal',
    'create',
    '--worktree',
    'folder:media',
    '--title',
    'mc reader'
  ])
  assert.equal(
    line,
    '""C:\\Program Files\\Orca\\orca.cmd" terminal create --worktree folder:media --title "mc reader""'
  )
})

test('runCli returns the JSON result and reports a failed envelope as an error', () => {
  const spawn = (stdout, status = 0) => () => ({ status, stdout, stderr: '' })
  const ok = runCli(['terminal', 'list', '--json'], {
    spawn: spawn(JSON.stringify({ ok: true, result: { terminals: [] } })),
    platform: 'linux',
    env: { ORCA_CLI_COMMAND: 'orca' }
  })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.result, { terminals: [] })

  const failed = runCli(['terminal', 'create', '--json'], {
    spawn: spawn(JSON.stringify({ ok: false, error: { message: 'selector not found' } }), 1),
    platform: 'linux',
    env: { ORCA_CLI_COMMAND: 'orca' }
  })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /selector not found/)

  const garbage = runCli(['terminal', 'list', '--json'], {
    spawn: spawn('not json'),
    platform: 'linux',
    env: { ORCA_CLI_COMMAND: 'orca' }
  })
  assert.equal(garbage.ok, false)
  assert.match(garbage.error, /no JSON/)
})

test('on Windows the command runs through cmd.exe with the whole line as one argument', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-cli-win-'))
  try {
    mkdirSync(join(dir, 'bin'))
    let seen = null
    const spawn = (command, args, options) => {
      seen = { command, args, options }
      return { status: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
    }
    const result = runCli(['terminal', 'list', '--json'], {
      spawn,
      platform: 'win32',
      home: dir,
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', ORCA_CLI_COMMAND: join(dir, 'bin', 'orca.cmd') }
    })
    assert.equal(result.ok, true)
    assert.equal(seen.command, 'C:\\Windows\\System32\\cmd.exe')
    assert.deepEqual(seen.args.slice(0, 3), ['/d', '/s', '/c'])
    assert.equal(seen.args.length, 4)
    assert.match(seen.args[3], /orca\.cmd.*terminal list --json/)
    assert.equal(seen.options.windowsVerbatimArguments, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
