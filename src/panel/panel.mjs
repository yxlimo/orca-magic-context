// The panel draws one snapshot the worker sent; it never reads the database itself and never
// formats a number. Its body is Magic Context's own status view, split by ownership: every session
// is its own collapsible item with that session's status inside, and project-wide Magic Context
// information sits once at the bottom.
//
// Why plain ESM and not `.tsx`: a plugin loads without a bundler, so nothing it imports may be a
// bare package name — and that applies to the test suite too, which runs inside the plugin. Written as
// `.mjs` this file is what Orca loads and what the tests execute, with no transpiler in between; an
// `.mjs` panel entry also avoids the manifest rule that a `.tsx` entry needs a newer Orca.
import {
  atom,
  Badge,
  Button,
  Card,
  EmptyState,
  Heading,
  IconButton,
  // The classic element factory: this file is plain ESM, so JSX (which Orca compiles to `jsx`/`jsxs`
  // imports from `orca`) is not available — `h` is the same factory, called directly.
  h,
  on,
  plugin,
  Progress,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  ui
} from 'orca'
import { agentEventScope } from '../event-scope.mjs'
import { orcaSessionIdFromPaneKey } from './orca-ids.mjs'

/** The last snapshot the worker sent, or null before the first answer. */
const snapshot = atom('snapshot')
/** Set only when the worker could not be reached at all, which is not the same as a bad read. */
const requestError = atom('requestError')
/** Set when asking the worker to open Magic Context's log in a terminal failed. */
const openLogError = atom('openLogError')
/**
 * Per-session fold state: `{ [sessionId]: boolean }`. An entry is written only when a person
 * toggles a fold; otherwise a session is open exactly when it is the current session.
 */
const expandedSessions = atom('expandedSessions')
/** Lazy status answers for unfolded historical sessions: `{ [sessionId]: { loading, view, ... } }`. */
const sessionDetails = atom('sessionDetails')

/**
 * What this panel knows about itself: its workspace, its terminals, and the session an event named.
 *
 * It lives at module scope because the component reads the workspace id to send a choice with it;
 * `setup` is the only writer.
 */
let hint = {}

/**
 * Applies a snapshot answer or push to the atom, and to the local workspace hint when the worker
 * reports that it followed a focus move this panel never heard about. Without this the panel would
 * keep sending its old workspace id on the next event or pick and put the worker back on the old
 * project. A reset from a workspace the panel has already left is ignored.
 */
function applySnapshot(next) {
  set(snapshot, next)
  const reset = next?.workspaceReset
  if (reset === null || reset === undefined) {
    return
  }
  if ((hint.workspaceId ?? null) !== (reset.fromWorkspaceId ?? null)) {
    return
  }
  if (trailing !== null) {
    clearTimeout(trailing)
    trailing = null
  }
  pendingHint = {}
  const terminalIds = Array.isArray(reset.terminalIds)
    ? reset.terminalIds.filter((id) => typeof id === 'string' && id !== '')
    : []
  hint = { workspaceId: null, terminalIds, sessionId: null, branch: null, displayName: null }
}
/**
 * Asks the worker for a snapshot, telling it what this panel is looking at.
 *
 * The hint is what this panel knows about itself, and it has to be sent with every request because
 * the worker cannot see any of it: `plugin.request` carries no workspace and Orca never tells a frame
 * which workspace it is in (the `workspace.changed` payload is stripped of the raw workspace id,
 * which encodes the path). The panel is where the exact answer comes from instead —
 * `agent.status.changed` names the agent's own `sessionId`, and the workspace payload names this
 * workspace's `terminals`, which is how the worker can tell an answer about this workspace from one
 * about another.
 *
 * Fields: `workspaceId`, `sessionId` (`null` means "forget the one you had"), `terminalIds`.
 */
async function load(name, hint = {}) {
  try {
    // A request input crosses the same JSON boundary a snapshot answer does, which has no undefined:
    // a key with no value must be absent, not present-and-undefined.
    const input = {}
    if (hint.workspaceId !== undefined) {
      input.workspaceId = hint.workspaceId
    }
    if (hint.sessionId !== undefined) {
      input.sessionId = hint.sessionId
    }
    if (hint.terminalIds !== undefined) {
      input.terminalIds = hint.terminalIds
    }
    if (hint.branch !== undefined) {
      input.branch = hint.branch
    }
    if (hint.displayName !== undefined) {
      input.displayName = hint.displayName
    }
    // `null` is meaningful here ("this event named no Orca id I can vouch for"), so it is passed on
    // while an absent key stays absent: the worker must be able to tell "no news" from "forget it".
    if (hint.orcaSessionId !== undefined) {
      input.orcaSessionId = hint.orcaSessionId
    }
    applySnapshot(await plugin.request(name, input))
    set(requestError, null)
  } catch (error) {
    set(requestError, error instanceof Error ? error.message : String(error))
  }
}

/**
 * Reads one historical session's own status for its unfolded item. This is a display read only:
 * it neither picks the session nor changes the rows on screen.
 */
async function loadSessionDetail(sessionId) {
  const before = read(sessionDetails) ?? {}
  if (before[sessionId]?.loading === true) {
    return
  }
  set(sessionDetails, {
    ...before,
    [sessionId]: { loading: true, view: null, error: null, contextPercent: null }
  })
  try {
    const answer = await plugin.request('mc.session', { sessionId })
    const current = read(sessionDetails) ?? {}
    set(sessionDetails, {
      ...current,
      [sessionId]: {
        loading: false,
        view: answer?.ok ? (answer.view ?? null) : null,
        error: answer?.ok ? null : (answer?.error ?? 'Magic Context could not read this session'),
        contextPercent: typeof answer?.contextPercent === 'number' ? answer.contextPercent : null
      }
    })
  } catch (error) {
    const current = read(sessionDetails) ?? {}
    set(sessionDetails, {
      ...current,
      [sessionId]: {
        loading: false,
        view: null,
        error: error instanceof Error ? error.message : String(error),
        contextPercent: null
      }
    })
  }
}

function expandedMap() {
  const value = read(expandedSessions)
  return value !== null && typeof value === 'object' ? value : {}
}

function isSessionOpen(row) {
  const explicit = expandedMap()[row.id]
  return typeof explicit === 'boolean' ? explicit : row.current === true
}

function setSessionOpen(key, open) {
  set(expandedSessions, { ...expandedMap(), [key]: open })
}

function toggleSession(row, open) {
  setSessionOpen(row.id, open)
  if (open && !row.current) {
    // Opening another session is the click-to-switch gesture the list has always had: the
    // fold expands and the panel follows that session. Collapsing changes nothing.
    void selectSession(row.id)
    void loadSessionDetail(row.id)
  }
}

/**
 * Picks the session the panel shows, or goes back to the automatic answer with `null`.
 *
 * A pick is kept by the worker, per workspace, and outranks the agent events: this panel cannot
 * tell which session the person is looking at (Orca gives a frame neither its workspace nor its
 * pane), so the only trustworthy answer is the one the person gave. It also drops the session id
 * an event had named, so going back to automatic really is automatic.
 */
async function selectSession(sessionId) {
  const input = { sessionId: sessionId ?? null }
  if (typeof hint.workspaceId === 'string') {
    input.workspaceId = hint.workspaceId
  }
  if (sessionId === null) {
    hint = { ...hint, sessionId: undefined }
  }
  try {
    applySnapshot(await plugin.request('mc.select', input))
    set(requestError, null)
  } catch (error) {
    set(requestError, error instanceof Error ? error.message : String(error))
  }
}

/** Opens Magic Context's log in a background terminal of the workspace on screen. */
async function openLog() {
  set(openLogError, null)
  try {
    const answer = await plugin.request('mc.openLog', {})
    if (!answer?.ok) {
      set(openLogError, answer?.error ?? 'Could not open the log in a terminal.')
    }
  } catch (error) {
    set(openLogError, error instanceof Error ? error.message : String(error))
  }
}

/**
 * A refresh asked for by an event, at most once per `THROTTLE_MS`.
 *
 * An agent reports a state change for every step of a turn; each one is worth re-reading, but not
 * one request per token, so trailing calls collapse into one.
 */
const THROTTLE_MS = 400
let lastEventRefresh = 0
let trailing = null
/** What the newest event said, so the deferred refresh is sent with the latest hint, not a stale one. */
let pendingHint = {}

function refreshOnEvent(hint) {
  pendingHint = hint
  const wait = Math.max(0, THROTTLE_MS - (Date.now() - lastEventRefresh))
  if (wait > 0) {
    if (trailing === null) {
      trailing = setTimeout(() => {
        trailing = null
        lastEventRefresh = Date.now()
        void load('mc.refresh', pendingHint)
      }, wait)
    }
    return
  }
  lastEventRefresh = Date.now()
  void load('mc.refresh', hint)
}

/** Runs once before the first render; whatever it pushes to `subscriptions` ends with the panel. */
export function setup(ctx) {
  void load('mc.snapshot')
  ctx.subscriptions.push(plugin.on('mc.snapshot', (next) => applySnapshot(next)))

  // `hint` (module scope) is what this panel knows: its workspace and, from the agent events, the
  // session id itself.

  // The workspace this panel lives in, and every move to another one. Orca delivers the current
  // answer as soon as this subscription exists — `{ context }`, where the raw workspace id has been
  // stripped because it encodes the path. The terminals survive, and they are what ties the panel to
  // its own workspace: without them the worker can only answer for whichever workspace has focus.
  try {
    ctx.subscriptions.push(
      on('workspace.changed', ({ context }) => {
        const terminals = Array.isArray(context?.terminals) ? context.terminals : []
        const terminalIds = terminals
          .map((terminal) => terminal?.id)
          .filter((id) => typeof id === 'string' && id !== '')
        const workspaceId =
          typeof context?.workspaceId === 'string' && context.workspaceId !== ''
            ? context.workspaceId
            : null
        // The path-free label fields survive the frame's id stripping. They are what lets the worker
        // recognise the focused workspace's raw id when a remote worktree's id was stripped: the
        // same workspace reports the same branch and display name through `workspace.readContext`.
        const branch = typeof context?.branch === 'string' && context.branch !== '' ? context.branch : null
        const displayName =
          typeof context?.displayName === 'string' && context.displayName !== ''
            ? context.displayName
            : null
        // Every `workspace.changed` is a workspace report, not just a terminal tweak: a project switch
        // can keep the same terminals shape, and for a workspace whose raw id Orca strips from frames
        // the payload carries no workspaceId at all. The hint replaces the old one wholesale and sends
        // explicit nulls — `null` means "forget the old workspace / session", where an absent key
        // would leave the worker pinned to the previous project.
        hint = { workspaceId, terminalIds, sessionId: null, branch, displayName }
        void load('mc.refresh', hint)
      })
    )
  } catch {
    // No workspace events on this host: the worker answers for the focused workspace instead.
  }

  // A turn starting, a tool finishing, an agent going idle: every one of them moves the numbers, and
  // the event names the agent's own session — the one fact that says which row of Magic Context's
  // database this panel is about. Events arrive for every workspace's agents, so an event about
  // another workspace must be ignored rather than borrowed: otherwise the panel shows whoever spoke
  // last, which is the same mistake as picking the newest row in the database.
  //
  // A host that refuses the subscription (an older one, or a capability it did not grant) must not
  // cost the panel its rendering: the 5 s poll still keeps it current.
  try {
    ctx.subscriptions.push(
      on('agent.status.changed', (event) => {
        const scope = agentEventScope(event, hint)
        if (scope === 'other') {
          return
        }
        // 'unknown' means Orca did not say which workspace this came from. The session id is then no
        // evidence about this panel, so it is not passed on: the worker answers from `agents.list`
        // for this workspace instead. The exception is a panel that knows nothing about itself yet
        // (no `workspace.changed` on this host): there is nothing to check against, and refusing the
        // only signal available would leave the panel permanently empty.
        const knowsItself = hint.workspaceId !== undefined || Array.isArray(hint.terminalIds)
        const named = typeof event?.sessionId === 'string' && event.sessionId !== '' ? event.sessionId : null
        // Only a session this panel can vouch for is passed down; otherwise the refresh says "no
        // session" and the worker answers from `agents.list` for this workspace.
        const sessionId = named !== null && (scope === 'mine' || !knowsItself) ? named : null
        // Orca's own id for that same conversation is in the event's `paneKey` and nowhere else. It
        // travels only with a session this panel can vouch for: an id that describes a conversation
        // the panel is *not* showing would be worse than a dash.
        const orcaSessionId =
          sessionId === null ? null : orcaSessionIdFromPaneKey(event?.paneKey)
        hint = {
          ...hint,
          sessionId: sessionId ?? undefined,
          orcaSessionId: orcaSessionId ?? undefined
        }
        refreshOnEvent(
          sessionId === null
            ? { ...hint, sessionId: null, orcaSessionId: null }
            : { ...hint, ...(orcaSessionId === null ? { orcaSessionId: null } : {}) }
        )
      })
    )
  } catch {
    // No agent events on this host: the poll carries the panel.
  }
}

/** A status tone as the panel's own tone vocabulary. `text` is the default colour, so it is absent. */
function panelTone(tone) {
  switch (tone) {
    case 'accent':
      return 'accent'
    case 'warning':
      return 'warning'
    case 'error':
      return 'danger'
    case 'muted':
      return 'neutral'
    default:
      return undefined
  }
}

/** One label/value line, the value flush against the right edge. */
function rowline(row) {
  return h(Row, { justify: 'between', align: 'start' }, [
    h(Text, { muted: true, size: 'xs' }, [row.label]),
    h(Text, { size: 'xs', tone: panelTone(row.tone) }, [row.value])
  ])
}

/** One section of the view, titled the way Magic Context titles it. */
function block(section) {
  return h(Stack, { gap: 'xs' }, [
    h(Text, { muted: true, size: 'xs', weight: 'medium' }, [section.title]),
    section.rows.map((row) => rowline(row))
  ])
}

/**
 * The token bar: one proportional cell per category, in Magic Context's order.
 *
 * Its colours identify a context category in Magic Context's own views, and Orca's components carry
 * theme tones rather than fixed colours, so the same split is drawn with tones and the exact amounts
 * stay in the rows below it. A category too small for a cell still gets one, as in Magic Context.
 */
function tokenBar(view) {
  if (view.bar.length === 0) {
    return null
  }
  return h(Row, { gap: 'xs', align: 'center' }, [
    h(Text, { muted: true, size: 'xs' }, [
      view.bar.map((segment) => `${segment.label} ${segment.percent}`).join(' · ')
    ])
  ])
}

function breakdown(rows) {
  return h(
    Stack,
    { gap: 'xs' },
    rows.map((row) =>
      h(Row, { key: row.label, justify: 'between', align: 'start' }, [
        h(Text, { size: 'xs' }, [row.label]),
        h(Text, { muted: true, size: 'xs' }, [row.value])
      ])
    )
  )
}

/** The session's own status body: headline, window, token bar, hygiene and its sections. */
function viewBody(view, contextPercent) {
  return h(Stack, { gap: 'md' }, [
    h(Stack, { gap: 'xs' }, [
      h(Row, { justify: 'between', align: 'center' }, [
        h(Text, { size: 'sm', tone: panelTone(view.headline.left.tone), weight: 'medium' }, [
          view.headline.left.text
        ]),
        h(Text, { size: 'sm', tone: panelTone(view.headline.right.tone) }, [view.headline.right.text])
      ]),
      view.windowLine === null ? null : h(Text, { muted: true, size: 'xs' }, [view.windowLine]),
      ui.has('Progress')
        ? h(Progress, {
            label: 'Context used',
            labelHidden: true,
            value: Math.max(0, Math.min(100, Math.round(contextPercent ?? 0)))
          })
        : null
    ]),
    view.bar.length === 0
      ? null
      : h(Stack, { gap: 'xs' }, [tokenBar(view), breakdown(view.breakdown)]),
    view.hygiene === null
      ? null
      : h(Row, { justify: 'between', align: 'center' }, [
          h(Text, { muted: true, size: 'xs' }, [view.hygiene.label]),
          h(Text, { size: 'xs', tone: panelTone(view.hygiene.tone) }, [view.hygiene.value])
        ]),
    ...view.sections.map((section) =>
      h(Stack, { key: section.title, gap: 'md' }, [h(Separator, null), block(section)])
    )
  ])
}

/**
 * The one source worth naming: the panel borrowed the focused agent's session because Orca does not
 * know this panel's workspace. `event`, `context` and `picked` all describe an agent of *this*
 * workspace, so labelling them on every read would be noise; this one is a caveat, not a channel.
 */
const QUIET_SOURCES = new Set(['event', 'context', 'picked'])

/**
 * The session these numbers describe — labelled by *whose* id it is, because there are two and they
 * look alike. `MC` is Magic Context's own key (what its database and its TUI use); `Orca` is the
 * conversation id Orca's tab reference shows (`structured-agent-session-<id>`). A person reading
 * "session 2d3f7393" has no way to know which one it is, which is what brought this line here.
 *
 * `Orca —` is not a gap to fill in: `agents.list` rows do not carry a `paneKey`, so for every session
 * that came from the list rather than an event there is nothing to show. Nor is the caveat: the id
 * came from the focused workspace, i.e. from a panel that does not know its own workspace.
 */
function sessionLine(data) {
  const shortId = data.session?.shortId
  if (shortId === undefined || shortId === null) {
    return null
  }
  const harness = data.session?.harness ? ` · ${data.session.harness}` : ''
  const orca = typeof data.orcaSessionId === 'string' ? data.orcaSessionId.slice(0, 8) : null
  const source = data.sessionSource ?? null
  const caveat =
    source === null || QUIET_SOURCES.has(source)
      ? ''
      : ' · from the focused agent'
  return h(Text, { muted: true, size: 'xs', truncate: true }, [
    `MC ${shortId}${harness} · Orca ${orca ?? '—'}${caveat}`
  ])
}

/** A listed session's tab name; no id ever stands in for a name the host did not provide. */
function sessionTitle(row) {
  return typeof row.title === 'string' && row.title !== '' ? row.title : 'Untitled session'
}

/** Under the tab name: whether it is current, harness, age, and why a name is missing. */
function sessionDescription(row) {
  const parts = []
  if (row.current) parts.push('current')
  parts.push(row.harness ?? 'unknown harness')
  parts.push(row.age)
  if (row.title === null) parts.push('tab name unavailable')
  return parts.join(' · ')
}

/** The status shown inside one session's fold. */
function sessionBody(row, data) {
  if (row.current) {
    return data.view === null ? null : viewBody(data.view, data.session?.contextPercent ?? 0)
  }
  const detail = (read(sessionDetails) ?? {})[row.id]
  if (detail === undefined || detail === null || detail.loading === true) {
    return h(Spinner, { label: 'Reading this session' })
  }
  if (detail.error !== null && detail.error !== undefined) {
    return h(Text, { tone: 'danger', size: 'xs' }, [detail.error])
  }
  if (detail.view === null || detail.view === undefined) {
    return null
  }
  return viewBody(detail.view, detail.contextPercent ?? 0)
}

/**
 * One session as its own fold. Opening another session expands it and switches the panel to it (the
 * list's click-to-switch gesture); opening or closing the current session only folds it. Returning to
 * live events while a session is pinned is the explicit `Follow live conversation` control above.
 */
function sessionFold(row, data) {
  const open = isSessionOpen(row)
  const body = h(Stack, { gap: 'xs' }, [
    row.current
      ? h(Row, { gap: 'xs', align: 'center' }, [
          h(Badge, { tone: 'accent' }, ['Current session']),
          h(Text, { muted: true, size: 'xs' }, [
            data.sessionSource === 'picked'
              ? 'Pinned session — follow the live conversation above to unpin it'
              : 'Following the active agent'
          ])
        ])
      : null,
    h(Text, { muted: true, size: 'xs', truncate: true }, [
      `Host: ${data.provenance?.label ?? 'unknown'} · title: ${
        row.titleSource === 'open'
          ? 'open tab'
          : row.titleSource === 'history'
            ? 'session history'
            : 'unavailable'
      }`
    ]),
    sessionBody(row, data)
  ])
  return h(
    'Collapsible',
    {
      key: row.id,
      title: sessionTitle(row),
      description: sessionDescription(row),
      open,
      onChange: (next) => toggleSession(row, next)
    },
    [body]
  )
}

/**
 * The workspace's project sessions, each its own fold. The project key is Magic Context's project
 * identity, so this list survives Orca having no agent for the pane.
 */
function provenanceText(data) {
  const provenance = data?.provenance
  if (provenance === null || provenance === undefined) {
    return null
  }
  const parts = [`Host: ${provenance.label}`]
  if (provenance.workspaceName) parts.push(`Workspace: ${provenance.workspaceName}`)
  if (provenance.branch) parts.push(`Branch: ${provenance.branch}`)
  if (provenance.path) parts.push(`Path: ${provenance.path}`)
  else if (provenance.project) parts.push(`Project: ${provenance.project}`)
  return parts.join(' · ')
}

function warningBlock(warning, data) {
  const log = data.log
  const error = read(openLogError)
  return h(Stack, { key: warning.text, gap: 'xs' }, [
    h(Text, { size: 'xs', tone: warning.tone === 'error' ? 'danger' : 'warning' }, [warning.text]),
    warning.detail ? h(Text, { muted: true, size: 'xs' }, [warning.detail]) : null,
    log
      ? h(Row, { gap: 'xs', align: 'center' }, [
          h(Button, { variant: 'ghost', onPress: () => void openLog() }, ['Open log']),
          h(Text, { muted: true, size: 'xs', truncate: true }, [log.path])
        ])
      : null,
    log ? h(Text, { muted: true, size: 'xs', truncate: true }, [log.command]) : null,
    error ? h(Text, { size: 'xs', tone: 'danger' }, [error]) : null
  ])
}

function sessionsBlock(data) {
  const sessions = data.sessions
  const provenance = provenanceText(data)
  return h(
    Card,
    {
      title: `Sessions in this workspace · last ${sessions.windowDays} days`,
      ...(provenance === null ? {} : { description: provenance })
    },
    [
      h(Stack, { gap: 'xs' }, [
        data.sessionSource === 'picked'
          ? h(Row, { justify: 'between', align: 'center' }, [
              h(Text, { muted: true, size: 'xs' }, ['Live events will not switch a pinned session.']),
              h(Button, { variant: 'ghost', onPress: () => void selectSession(null) }, [
                'Follow live conversation'
              ])
            ])
          : null,
        sessions.rows.length === 0
          ? h(Text, { muted: true, size: 'xs' }, ['No sessions recorded for this project in that window'])
          : sessions.rows.map((row) => sessionFold(row, data)),
        sessions.more > 0
          ? h(Text, { muted: true, size: 'xs' }, [`and ${sessions.more} more in this window`])
          : null
      ])
    ]
  )
}

/** Shown only when a current session is not one of the listed rows (or there is no list). */
function standaloneCurrent(data) {
  const explicit = expandedMap().__current__
  const open = typeof explicit === 'boolean' ? explicit : true
  const description = `${data.session?.harness ?? 'unknown harness'} · ${data.session?.lastResponseAge ?? ''}`
  return h(
    'Collapsible',
    {
      key: '__current__',
      title: 'Current session',
      description,
      open,
      onChange: (next) => setSessionOpen('__current__', next)
    },
    [data.view === null ? null : viewBody(data.view, data.session?.contextPercent ?? 0)]
  )
}

/** Project-wide Magic Context information, once at the bottom, outside every session's fold. */
function globalBlock(data) {
  const global = data.global
  if (global === null || global === undefined) {
    return null
  }
  const provenance = provenanceText(data)
  return h(
    Card,
    {
      title: global.title,
      ...(provenance === null ? {} : { description: provenance })
    },
    [
      h(Stack, { gap: 'xs' }, [
        ...global.rows.map((row) => rowline(row)),
        ...(global.warnings ?? []).map((warning) => warningBlock(warning, data))
      ])
    ]
  )
}

/** Project-wide Magic Context information, once at the bottom, outside every session's fold. */
function projectBlock(data) {
  const project = data.project
  const notice = data.projectNotice
  if ((project === null || project === undefined) && notice === null) {
    return null
  }
  const provenance = provenanceText(data)
  return h(Stack, { gap: 'sm' }, [
    h(Separator, null),
    h(
      Card,
      {
        title: 'Project shared (all sessions) · Magic Context',
        ...(provenance === null ? {} : { description: provenance })
      },
      [
        h(Stack, { gap: 'xs' }, [
          project === null || project === undefined
            ? h(Text, { size: 'xs', tone: 'warning' }, [
                notice?.message ?? 'Project-shared information is unknown.'
              ])
            : null,
          ...(project?.rows ?? []).map((row) => rowline(row)),
          ...(project?.warnings ?? []).map((warning) => warningBlock(warning, data))
        ])
      ]
    )
  ])
}

export default function Panel() {
  const data = read(snapshot)
  const failure = read(requestError)

  const header = h(Row, { justify: 'between', align: 'center' }, [
    h(Row, { gap: 'xs', align: 'center' }, [
      h(Heading, null, [data?.view?.title ?? 'Magic Context Status']),
      data?.view?.version ? h(Text, { muted: true, size: 'xs' }, [data.view.version]) : null
    ]),
    h(IconButton, {
      icon: 'refresh',
      label: 'Read context.db again',
      onPress: () => void load('mc.refresh')
    })
  ])

  if (failure !== null) {
    return h(Stack, { gap: 'md' }, [
      h(Heading, null, ["Magic Context Status"]),
      h(Card, { title: "The plugin's worker did not answer", description: failure })
    ])
  }

  if (data === null) {
    return h(Stack, { gap: 'md' }, [
      h(Heading, null, ['Magic Context Status']),
      h(Spinner, { label: 'Reading Magic Context' })
    ])
  }

  if (!data.ok) {
    const unavailable = data.projectNotice?.code === 'remote-unavailable'
    return h(Stack, { gap: 'md' }, [
      h(Heading, null, ['Magic Context Status']),
      h(Card, {
        title: unavailable ? 'Remote Magic Context is unavailable' : 'context.db could not be read',
        description: data.error ?? 'The database is missing or unreadable.'
      }),
      provenanceText(data) === null
        ? null
        : h(Text, { muted: true, size: 'xs', truncate: true }, [provenanceText(data)]),
      h(Text, { muted: true, size: 'xs', truncate: true }, [data.dbPath])
    ])
  }
  const hasCurrentInList =
    data.sessions !== null &&
    data.sessions !== undefined &&
    data.sessions.rows.some((row) => row.current === true)
  const standalone = data.view !== null && !hasCurrentInList
  const notice = data.notice

  return h(Stack, { gap: 'md' }, [
    header,
    provenanceText(data) === null
      ? null
      : h(Text, { muted: true, size: 'xs', truncate: true }, [provenanceText(data)]),
    globalBlock(data),
    // Which session these numbers are, said out loud: "nothing here" and "the wrong conversation"
    // look the same unless the id is on screen. The source says when the host did not name it itself.
    sessionLine(data),
    data.sessions === null || data.sessions === undefined ? null : sessionsBlock(data),
    standalone ? standaloneCurrent(data) : null,
    data.view === null
      ? h(EmptyState, {
          title:
            notice?.code === 'not-written-yet'
              ? 'Magic Context has no row for this session'
              : data.sessions !== null &&
                  data.sessions !== undefined &&
                  data.sessions.rows.length > 0
                ? 'No active session'
                : 'No session identified',
          description: notice?.message ?? 'Orca did not name the agent in this pane.'
        })
      : null,
    projectBlock(data),
    h(Separator, null),
    h(Row, { justify: 'between', align: 'center' }, [
      h(Text, { muted: true, size: 'xs', truncate: true }, [
        data.session === null
          ? `Read-only · ${data.dbPath}`
          : `session ${data.session.shortId} (${data.session.harness}) · read-only`
      ]),
      h(Row, { gap: 'xs', align: 'center' }, [
        data.session !== null && data.session.historianFailures > 0
          ? h(Badge, { tone: 'warning' }, [`${data.session.historianFailures} historian failures`])
          : null,
        h(Button, { variant: 'ghost', icon: 'refresh', onPress: () => void load('mc.refresh') }, [
          'Refresh'
        ])
      ])
    ])
  ])
}
