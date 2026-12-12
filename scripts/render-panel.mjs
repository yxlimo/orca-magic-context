// Renders the panel against a real Magic Context database and prints what it would show.
//
//   node scripts/render-panel.mjs              # the real ~/.local/share/cortexkit/... context.db
//   node scripts/render-panel.mjs --session ID # pin a session instead of asking an agent
//   node scripts/render-panel.mjs --db PATH    # a different database
//   node scripts/render-panel.mjs --fixture    # the test fixture, for a quick smoke check
//
// This is the acceptance check the unit tests cannot give: the shipping `panel.tsx` is transpiled and
// executed, fed by the shipping read layer reading an actual database, and the resulting component
// tree is printed as text.

import { readStatus, resolveDbPath } from '../src/mc/read.mjs'
import { buildSnapshot } from '../src/mc/snapshot.mjs'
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
const status = readStatus(dbPath, { sessionId })
const snapshot = buildSnapshot(status, Date.now(), {
  version: readMcVersion(status.ok ? (status.session?.harness ?? 'pi') : 'pi')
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
