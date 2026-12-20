// The Orca CLI as a child process. A plugin worker runs on Orca's local plugin host, but a remote
// workspace's files live on another Orca server; the CLI is the supported way to reach that server
// from a worker (`orca terminal ... --environment <id>`), since the worker host API's terminal
// methods only act on the local runtime.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** `--environment <id>` for a paired-environment host id, empty for this host and SSH hosts. */
export function scopeArgs(hostId) {
  if (typeof hostId !== 'string' || !hostId.startsWith('runtime:')) {
    return []
  }
  const encoded = hostId.slice('runtime:'.length)
  let environment = encoded
  try {
    environment = decodeURIComponent(encoded)
  } catch {
    environment = encoded
  }
  return ['--environment', environment]
}

/** Candidate launchers in the order Orca itself installs them. */
export function cliCandidates(env = process.env, platform = process.platform, home = homedir()) {
  const candidates = []
  if (typeof env.ORCA_CLI_COMMAND === 'string' && env.ORCA_CLI_COMMAND.trim() !== '') {
    candidates.push(env.ORCA_CLI_COMMAND.trim())
  }
  if (platform === 'win32') {
    candidates.push(join(home, '.config', 'orca', 'cli', 'bin', 'orca.cmd'))
    candidates.push(join(home, '.local', 'bin', 'orca.cmd'))
    if (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA !== '') {
      candidates.push(join(env.LOCALAPPDATA, 'Programs', 'Orca', 'bin', 'orca.cmd'))
    }
    candidates.push('orca.cmd')
  } else {
    candidates.push(join(home, '.config', 'orca', 'cli', 'bin', 'orca'))
    candidates.push(join(home, '.local', 'bin', 'orca'))
  }
  candidates.push('orca')
  return candidates
}

/** Picks the first installed launcher, else the bare command the PATH registration provides. */
export function resolveCliCommand(env = process.env, platform = process.platform, home = homedir()) {
  for (const candidate of cliCandidates(env, platform, home)) {
    const hasSeparator = candidate.includes('/') || candidate.includes('\\')
    if (!hasSeparator || existsSync(candidate)) {
      return { command: candidate, viaCmd: platform === 'win32' }
    }
  }
  return { command: 'orca', viaCmd: platform === 'win32' }
}

/** Quotes one argument for cmd.exe. Base64 and selectors never contain cmd metacharacters; paths can. */
export function quoteWindowsArg(value) {
  const text = String(value)
  if (text === '') return '""'
  if (!/[\s"&|<>^()]/.test(text)) return text
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

/** The command line passed to `cmd.exe /d /s /c`: the whole line is one quoted argument. */
export function windowsCommandLine(command, args) {
  return `"${[command, ...args].map(quoteWindowsArg).join(' ')}"`
}

/**
 * Runs one `orca ... --json` command and returns its `result` when the envelope says `ok`.
 * `run` is the spawn seam tests replace.
 */
export function runCli(
  args,
  {
    env = process.env,
    platform = process.platform,
    home = homedir(),
    timeoutMs = 15_000,
    spawn = spawnSync
  } = {}
) {
  const resolved = resolveCliCommand(env, platform, home)
  const options = {
    encoding: 'utf8',
    timeout: timeoutMs,
    env,
    maxBuffer: 8 * 1024 * 1024
  }
  const result = resolved.viaCmd
    ? spawn(
        env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', windowsCommandLine(resolved.command, args)],
        { ...options, windowsVerbatimArguments: true }
      )
    : spawn(resolved.command, args, options)

  const stdout = String(result?.stdout ?? '')
  const stderr = String(result?.stderr ?? '')
  if (result?.error) {
    return { ok: false, error: result.error.message, stdout, stderr }
  }
  let parsed = null
  try {
    parsed = JSON.parse(stdout)
  } catch {
    parsed = null
  }
  if (result?.status !== 0) {
    const reason =
      parsed?.error?.message ||
      (typeof parsed?.error === 'string' ? parsed.error : '') ||
      stderr.trim() ||
      stdout.trim() ||
      `orca exited with status ${result?.status}`
    return { ok: false, error: reason, stdout, stderr, status: result?.status }
  }
  if (parsed === null || typeof parsed !== 'object') {
    return {
      ok: false,
      error: `orca answered no JSON: ${stdout.trim().slice(0, 200)}`,
      stdout,
      stderr
    }
  }
  if (parsed.ok === false) {
    const reason =
      parsed.error?.message ||
      (typeof parsed.error === 'string' ? parsed.error : '') ||
      'orca call failed'
    return { ok: false, error: reason, stdout, stderr, data: parsed }
  }
  return { ok: true, result: parsed.result ?? parsed, data: parsed, stdout, stderr }
}
