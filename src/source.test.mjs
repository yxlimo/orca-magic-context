// Read-only by construction: this plugin shares Magic Context's live database, so a write would be
// a data-loss bug, not a style issue. The scan covers every module the worker loads — only the test
// fixture may write, and it is not imported by the worker.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (name) => readFileSync(join(here, name), 'utf8')

// `mc/` is the copied Magic Context read layer; the rest is this plugin's Orca-side code.
const sources = [
  'mc/query.mjs',
  'mc/read.mjs',
  'mc/identity.mjs',
  'mc/text.mjs',
  'mc/snapshot.mjs',
  'settings.mjs',
  'protocol.ts'
]

test('no module writes to the database', () => {
  for (const name of sources) {
    const source = read(name)
    for (const verb of ['insert ', 'update ', 'delete ', 'drop ', 'alter ', 'create ']) {
      assert.equal(
        source.toLowerCase().includes(verb),
        false,
        `${name} must not contain SQL that writes ("${verb.trim()}")`
      )
    }
  }
})

test('the only statements executed outside a prepared query are the read-only pragmas', () => {
  const execs = [...read('mc/query.mjs').matchAll(/db\.exec\(([^)]*)\)/g)].map((m) => m[1])
  assert.deepEqual(execs, ["'pragma busy_timeout = 3000'", "'pragma query_only = 1'"])
})

test('the connection asks for read-only before anything is queried', () => {
  const source = read('mc/query.mjs')
  assert.match(source, /new DatabaseSync\(path, \{ readOnly: true \}\)/)
  const openAt = source.indexOf('function openReadOnly')
  const body = source.slice(openAt, source.indexOf('\n}', openAt))
  const readOnlyAt = body.indexOf('{ readOnly: true }')
  const queryOnlyAt = body.indexOf('pragma query_only')
  const firstSelectAt = body.indexOf('select ')
  assert.ok(readOnlyAt >= 0 && readOnlyAt < queryOnlyAt && firstSelectAt === -1, 'order: readOnly → query_only → no query in open')
})

test('the remote CLI modules never create or drive terminals', () => {
  const remoteFiles = ['remote/cli.mjs', 'remote/workspace-lookup.mjs']
  for (const name of remoteFiles) {
    const source = read(name).replace(/^\s*\/\/.*$/gm, '')
    for (const forbidden of ['terminal.create', 'terminal create', 'terminal.sendText', 'terminal send', 'mc-reader']) {
      assert.equal(source.includes(forbidden), false, `${name} must not contain "${forbidden}"`)
    }
  }
})
test('the worker never opens the database itself: it goes through the read module', () => {
  const worker = readFileSync(join(here, '..', 'worker', 'main.mjs'), 'utf8')
  assert.equal(worker.includes('DatabaseSync'), false)
  // The copied Magic Context layer is the only thing that touches the database.
  assert.match(worker, /from '\.\.\/src\/mc\/read\.mjs'/)
})

test('the worker only reaches the orca members the worker API actually has', () => {
  // `orca` in a worker is `PluginWorkerOrcaApi` (orca/src/shared/plugins/workers/plugin-worker-orca-api.ts):
  // there is no `statusBar` and no `agents` member — host *methods* like `statusBar.update` and
  // `agents.list` travel through `orca.host.call(name, params)`. Reaching for a member that does not
  // exist is silent (optional chaining short-circuits; a missing method throws into a `catch`), which
  // is how the status bar item kept its manifest text and `agents.list` never ran at all.
  const members = new Set([
    'api',
    'commands',
    'events',
    'hooks',
    'host',
    'panels',
    'storage',
    'settings',
    'secrets',
    'grantedCapabilities',
    'log'
  ])
  const worker = readFileSync(join(here, '..', 'worker', 'main.mjs'), 'utf8')
    // Comments describe the bug this pins; they are not code.
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
  const used = new Set([...worker.matchAll(/\borca\.([A-Za-z_$][\w$]*)/g)].map((match) => match[1]))
  assert.ok(used.size > 0, 'the scan found no `orca.` member at all, so it proves nothing')
  for (const member of used) {
    assert.ok(members.has(member), `worker/main.mjs uses orca.${member}, which the worker API does not have`)
  }
})

/**
 * A plugin loads without a bundler: Orca refuses any import that is not `orca`, a `node:` builtin or
 * a relative file — including in the plugin's own tests, which run inside this same tree. A dev-only
 * dependency (`esbuild`, used once to compile the panel) made every test fail when the plugin was
 * installed, and nothing in the repo noticed because the repo had `node_modules`. This scan is that
 * notice: the tree must be runnable exactly as it ships.
 */
test('every module imports only orca, node builtins and relative files', () => {
  const files = [
    'mc/read.mjs',
    'mc/query.mjs',
    'mc/identity.mjs',
    'mc/identity.test.mjs',
    'panel/sessions.test.mjs',
    'mc/text.mjs',
    'mc/snapshot.mjs',
    'mc/source.mjs',
    'mc/view.mjs',
    'mc/m0.mjs',
    'mc/config.mjs',
    'mc/test-fixture.mjs',
    'settings.mjs',
    'host.mjs',
    'host-session.mjs',
    'event-scope.mjs',
    'panel/orca-ids.mjs',
    'panel/orca-ids.test.mjs',
    'panel/panel.mjs',
    'panel/render.mjs',
    'panel/render.test.mjs',
    'panel/events.test.mjs',
    // This scan's own file is left out: it holds import-looking text as regex source, which the
    // parser below cannot tell from a real import. Orca's own loader rules on it dynamically.
    'worker.test.mjs',
    'host.test.mjs',
    'host-session.test.mjs',
    'event-scope.test.mjs',
    'remote/cli.mjs',
    'remote/cli.test.mjs',
    'remote/workspace-lookup.mjs',
    'remote/workspace-lookup.test.mjs',
    '../worker/main.mjs',
    '../scripts/render-panel.mjs'
  ]
  const allowed = (specifier) =>
    specifier === 'orca' ||
    specifier.startsWith('orca/') ||
    specifier.startsWith('node:') ||
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    specifier.startsWith('/')
  for (const name of files) {
    const source = read(name).replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    const specifiers = [
      ...[...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((match) => match[1]),
      ...[...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]),
      ...[...source.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
    ]
    for (const specifier of specifiers) {
      assert.ok(
        allowed(specifier),
        `${name} imports "${specifier}", which Orca refuses: a plugin loads without a bundler`
      )
    }
  }
})

/**
 * The panel loads without a bundler *and* runs inside Orca's plugin frame, whose CSP is
 * `script-src 'self'`. A `node:` import is legal to Node's loader and to these tests, but the frame
 * resolves it to a `node:` script URL that CSP blocks (`blocked script-src-elem node::`), so the
 * whole panel fails on a real host while `orca plugin check` and every Node test pass. Scan the
 * actual import graph reachable from `panel/panel.mjs`, transitively.
 */
test('modules the panel frame loads import no node builtins', () => {
  const strip = (source) => source.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
  const seen = new Set()
  const visit = (name) => {
    const rel = relative(here, resolve(here, name)).split(sep).join('/')
    if (seen.has(rel)) return
    seen.add(rel)
    const source = strip(read(rel))
    const specifiers = [
      ...[...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((match) => match[1]),
      ...[...source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]),
      ...[...source.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
    ]
    for (const specifier of specifiers) {
      assert.equal(
        specifier.startsWith('node:'),
        false,
        `${rel} imports "${specifier}", which Orca's plugin frame blocks with its script-src CSP`
      )
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        visit(join(dirname(rel), specifier))
      }
    }
  }
  visit('panel/panel.mjs')
  // Prove the walk followed imports: these modules are only reached through panel.mjs.
  assert.ok(seen.has('panel/orca-ids.mjs'), 'walk missed panel/orca-ids.mjs')
  assert.ok(seen.has('event-scope.mjs'), 'walk missed event-scope.mjs')
})
