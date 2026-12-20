// Renders the panel against a real Magic Context database and prints what it would show.
//
//   node scripts/render-panel.mjs              # the real ~/.local/share/cortexkit/... context.db
//   node scripts/render-panel.mjs --session ID # pin a session instead of asking an agent
//   node scripts/render-panel.mjs --db PATH    # a different database
//   node scripts/render-panel.mjs --fixture    # the test fixture, for a quick smoke check
//
// This is the acceptance check the unit tests cannot give: the shipping `panel.mjs` is executed as it
// ships, fed by the shipping read layer reading an actual database, and the resulting component tree
// is printed as text.
import { tmpdir } from 'node:os'
import { basename, posix, win32 } from 'node:path'
import { projectIdentityForDirectory } from '../src/mc/identity.mjs'
import {
  PROJECT_WINDOW_DAYS,
  projectPathForSession,
  readGlobalStatus,
  readProject,
  readProjectStatus,
  readStatus,
  resolveDbPath
} from '../src/mc/read.mjs'
import { buildSessions, buildSnapshot } from '../src/mc/snapshot.mjs'
import { readMcVersion } from '../src/mc/source.mjs'
import { renderPanel } from '../src/panel/render.mjs'

const args = process.argv.slice(2)
const flag = (name) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? null : (args[index + 1] ?? null)
}

const useFixture = args.includes('--fixture')
let dbPath = flag('db')
let sessionId = flag('session')
// A directory to treat as the panel's workspace, the way the worker turns `workspace.list` into
// a Magic Context project identity; without it the on-screen session's own binding is used.
let workspaceDir = flag('workspace')

if (useFixture) {
  const { fixtureDb, tempDir, SESSION } = await import('../src/mc/test-fixture.mjs')
  const fixture = tempDir()
  // Leaving these behind fills /tmp with a database every smoke run.
  process.on('exit', () => fixture.cleanup())
  fixtureDb(fixture.dbPath)
  dbPath = fixture.dbPath
  sessionId = sessionId ?? SESSION
} else {
  dbPath = resolveDbPath(dbPath ?? '')
}

const started = performance.now()
const now = Date.now()
const workspaceProject = workspaceDir !== null ? projectIdentityForDirectory(workspaceDir) : null
const status = readStatus(dbPath, { sessionId })
const project =
  workspaceProject ??
  (status.ok && status.session ? projectPathForSession(dbPath, [status.session.sessionId]) : null)
const projectFrom = project === null ? null : workspaceDir !== null ? 'workspace' : 'session'
const projectRead = project === null ? null : readProject(dbPath, project, { now })
const projectFailed = projectRead !== null && (!projectRead.ok || projectRead.errors.length > 0)
const projectStatus = project === null ? null : readProjectStatus(dbPath, project)
const globalStatus = readGlobalStatus(dbPath)
const projectNotice =
  project === null
    ? {
        code: 'project-unknown',
        message: 'No local workspace directory or session binding named a Magic Context project.'
      }
    : projectStatus === null || !projectStatus.ok
      ? {
          code: 'project-read-failed',
          message: `Project-shared Magic Context data for ${project} could not be read.`
        }
      : null
const sessions =
  project === null || projectFailed
    ? null
    : buildSessions({
        project,
        from: projectFrom,
        sessions: projectRead.sessions,
        total: projectRead.total,
        current: status.ok ? (status.session?.sessionId ?? null) : null,
        now,
        windowDays: PROJECT_WINDOW_DAYS
      })
const provenance = {
  host: 'local',
  label: 'Local host',
  hostShort: 'local',
  workspaceName: workspaceDir === null ? null : basename(workspaceDir),
  branch: null,
  path: workspaceDir,
  project
}
const logHarness =
  status.ok && typeof status.session?.harness === 'string' && status.session.harness !== ''
    ? status.session.harness
    : (projectRead?.sessions?.find((row) => typeof row.harness === 'string' && row.harness !== '')
        ?.harness ?? 'pi')
const logTmpdir = tmpdir()
const joinLog = logTmpdir.includes('\\') || /^[A-Za-z]:/.test(logTmpdir) ? win32.join : posix.join
const logPath = joinLog(logTmpdir, logHarness, 'magic-context', 'magic-context.log')
const windowsLog = logPath.includes('\\') || /^[A-Za-z]:/.test(logPath)
const logCommand = windowsLog
  ? `powershell -NoExit -Command "Get-Content -Tail 200 -Wait -LiteralPath '${logPath.replace(/'/g, "''")}'"`
  : `tail -n 200 -f "${logPath.replace(/"/g, '\\"')}"`
const logInfo = {
  path: logPath,
  command: logCommand,
  host: 'local',
  workspaceId: null
}
const snapshot = buildSnapshot(status, now, {
  version: readMcVersion(status.ok ? (status.session?.harness ?? 'pi') : 'pi'),
  sessions,
  errors: projectRead?.errors ?? [],
  project: projectStatus,
  projectNotice,
  globalStatus,
  provenance,
  log: logInfo
})
const elapsed = performance.now() - started

if (!snapshot.ok) {
  console.error(`context.db unavailable: ${snapshot.error}`)
  console.error(`path: ${dbPath}`)
  console.error('\n--- panel would show ---')
  console.log(await renderPanel({ initial: { snapshot } }))
  process.exit(1)
}

const text = await renderPanel({ initial: { snapshot } })

console.log(`database: ${dbPath}`)
console.log(
  snapshot.session === null
    ? `session:  none (${snapshot.notice?.code ?? '-'}) — pass --session <id> to read one`
    : `session:  ${snapshot.session.shortId} (${snapshot.session.harness})`
)
console.log(
  `read:     ${elapsed.toFixed(1)} ms, ${snapshot.view?.sections.length ?? 0} sections, ${snapshot.errors.length} failed reads`
)
if (status.ok) {
  const { footprint } = status
  const newest = (footprint.newest ?? [])
    .map((row) => `${row.sessionId.slice(0, 8)}(${row.harness}, ${row.compartments}c)`)
    .join(' ')
  console.log(
    `db:       sessions=${footprint.sessions} memories=${footprint.memories}` +
      ` compartments=${footprint.compartments} notes=${footprint.notes} projects=${footprint.projects}` +
      ` | newest: ${newest || '-'}` +
      ` | this session: compartments=${footprint.session?.compartments} tags=${footprint.session?.tags}` +
      ` projects=${footprint.session?.projects}`
  )
}
for (const error of snapshot.errors) {
  console.log(`failed:   ${error.field}: ${error.message}`)
}
console.log(
  snapshot.sessions === null
    ? `sessions: none (project ${project === null ? 'unknown' : 'read failed'})`
    : `sessions: ${snapshot.sessions.rows.length} of ${snapshot.sessions.rows.length + snapshot.sessions.more} in` +
        ` ${snapshot.sessions.windowDays}d — ${snapshot.sessions.project} (${snapshot.sessions.from})` +
        ` [${snapshot.sessions.rows.map((row) => `${row.shortId}${row.current ? '*' : ''}`).join(' ')}]`
)
console.log(`json:     ${Buffer.byteLength(JSON.stringify(snapshot))} bytes`)
console.log('\n--- panel ---')
console.log(text)

// A section whose values are all missing is the "all zeros" class of bug: call it out loudly.
const missing = (snapshot.view?.sections ?? []).flatMap((section) =>
  section.rows.filter((row) => row.value === '—').map((row) => `${section.title}/${row.label}`)
)
if (missing.length > 0) {
  console.log(`\n${missing.length} row(s) render as "—": ${missing.join(', ')}`)
}
