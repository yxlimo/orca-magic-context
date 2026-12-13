// The panel draws one snapshot the worker sent; it never reads the database itself and never
// formats a number. Its body is Magic Context's own status view (title, headline, window line, token
// bar and sections), so what the panel shows is what `/ctx-status` shows; a value Magic Context keeps
// only in its running process arrives as `null` and prints as a dash.
//
// Why plain ESM and not `.tsx`: a plugin loads without a bundler, so nothing it imports may be a bare
// package name — and that applies to the test suite too, which runs inside the plugin. Written as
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
  List,
  ListItem,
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

/**
 * What this panel knows about itself: its workspace, its terminals, and the session an event named.
 *
 * It lives at module scope because the component reads the workspace id to send a choice with it;
 * `setup` is the only writer.
 */
let hint = {}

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
    // `null` is meaningful here ("this event named no Orca id I can vouch for"), so it is passed on
    // while an absent key stays absent: the worker must be able to tell "no news" from "forget it".
    if (hint.orcaSessionId !== undefined) {
      input.orcaSessionId = hint.orcaSessionId
    }
    set(snapshot, await plugin.request(name, input))
    set(requestError, null)
  } catch (error) {
    set(requestError, error instanceof Error ? error.message : String(error))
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
    set(snapshot, await plugin.request('mc.select', input))
    set(requestError, null)
  } catch (error) {
    set(requestError, error instanceof Error ? error.message : String(error))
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
  ctx.subscriptions.push(plugin.on('mc.snapshot', (next) => set(snapshot, next)))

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
        const workspaceId = typeof context?.workspaceId === 'string' ? context.workspaceId : undefined
        // A session seen in the old workspace is not this one's: it must not survive the move, or the
        // panel would show the previous project's numbers under the new project's name.
        const workspaceMoved = workspaceId !== hint.workspaceId
        const moved =
          workspaceMoved ||
          terminalIds.length !== (hint.terminalIds?.length ?? 0) ||
          terminalIds.some((id) => !(hint.terminalIds ?? []).includes(id))
        hint = workspaceMoved ? { workspaceId, terminalIds } : { ...hint, workspaceId, terminalIds }
        if (moved) {
          void load('mc.refresh', hint)
        }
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
        const knowsItself = typeof hint.workspaceId === 'string' || (hint.terminalIds ?? []).length > 0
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

/** A wall-clock time, because "12 seconds ago" in a 5-second poll just reads as noise. */
function clockTime(at) {
  const when = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}`
}

/** What a row says under its title: the id this database uses, its state, and whether it is there. */
function choiceDescription(row) {
  const parts = [row.shortId]
  if (row.state !== null) {
    parts.push(row.state)
  }
  // `null` is "could not ask", which must not read like "Magic Context has no such session".
  if (row.written === false) {
    parts.push('not in Magic Context yet')
  } else if (row.written === null) {
    parts.push('could not check')
  }
  return parts.join(' · ')
}

/**
 * The session list, when this workspace holds more than one session.
 *
 * Orca cannot say which one the person is looking at, so with several of them the panel would
 * otherwise have to guess — and a guess that silently changes to whoever ran last is worse than
 * asking. Choosing is therefore the person's job, and "Automatic" is its own row so the choice can
 * be undone without waiting for the picked session to disappear.
 */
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
  const caveat = source === null || QUIET_SOURCES.has(source) ? '' : ' · from the focused agent'
  return h(Text, { muted: true, size: 'xs', truncate: true }, [
    `MC ${shortId}${harness} · Orca ${orca ?? '—'}${caveat}`
  ])
}

function choicesBlock(choices) {
  const automaticRow = h(ListItem, {
    title: 'Automatic',
    description:
      choices.automatic === null
        ? 'the agent that is working, else the newest one'
        : `follow the agent that is working (${choices.automatic.slice(0, 8)})`,
    // Only one row may carry the marker: it says which session the numbers below describe. With no
    // pick that is a session row (the automatic answer), so marking this one too would point at two.
    current: choices.current === null,
    onPress: () => void selectSession(null)
  })
  return h(Stack, { gap: 'xs' }, [
    h(Text, { muted: true, size: 'xs', weight: 'medium' }, ['Sessions in this workspace']),
    // A failed `agents.list` falls back to the last answer it gave. Saying so is the point: a row that
    // was true a minute ago is not a row that is true now, and only the label can tell them apart.
    choices.staleAt === null
      ? null
      : h(Text, { size: 'xs', tone: 'warning' }, [
          `Agent list unavailable — these rows are from ${clockTime(choices.staleAt)}`
        ]),
    h(List, { label: 'Sessions' }, [
      automaticRow,
      ...choices.rows.map((row) =>
        h(ListItem, {
          key: row.id,
          title: row.title ?? row.shortId,
          description: choiceDescription(row),
          current: row.id === choices.current,
          onPress: () => void selectSession(row.id)
        })
      )
    ])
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
    return h(Stack, { gap: 'md' }, [
      h(Heading, null, ['Magic Context Status']),
      h(Card, {
        title: 'context.db could not be read',
        description: data.error ?? 'The database is missing or unreadable.'
      }),
      h(Text, { muted: true, size: 'xs', truncate: true }, [data.dbPath])
    ])
  }

  // Nothing to describe. The panel reports the agent Orca named for this pane — never another
  // session picked by recency — so this state says which of the two causes it is, instead of showing
  // some other conversation's numbers under this one's title.
  if (data.view === null) {
    const notice = data.notice
    return h(Stack, { gap: 'md' }, [
      header,
      // The list belongs here most of all: this is the state where the automatic answer found
      // nothing, and the workspace may still hold the session the person wants.
      data.choices === null ? null : choicesBlock(data.choices),
      h(EmptyState, {
        icon: 'info',
        title:
          notice?.code === 'not-written-yet'
            ? 'Magic Context has no row for this session'
            : 'No session identified',
        description: notice?.message ?? 'Orca did not name the agent in this pane.'
      }),
      h(Text, { muted: true, size: 'xs', truncate: true }, [data.dbPath])
    ])
  }

  const view = data.view
  return h(Stack, { gap: 'md' }, [
    header,
    // Which session these numbers are, said out loud: "nothing here" and "the wrong conversation"
    // look the same unless the id is on screen. The source says when the host did not name it itself.
    sessionLine(data),
    // When this workspace holds several sessions, which one these numbers describe is the person's
    // call: the list sits above them so it is obvious the numbers below belong to the marked row.
    data.choices === null ? null : choicesBlock(data.choices),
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
            value: Math.max(0, Math.min(100, Math.round(data.session?.contextPercent ?? 0)))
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
    view.sections.map((section) =>
      h(Stack, { key: section.title, gap: 'md' }, [h(Separator, null), block(section)])
    ),
    view.warnings.length === 0
      ? null
      : h(
          Stack,
          { gap: 'xs' },
          view.warnings.map((warning) =>
            h(Text, { key: warning.text, size: 'xs', tone: warning.tone === 'error' ? 'danger' : 'warning' }, [
              warning.text
            ])
          )
        ),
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
