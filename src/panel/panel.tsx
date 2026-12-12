// The panel draws one snapshot the worker sent; it never reads the database itself and never
// formats a number. Its body is Magic Context's own status view (title, headline, window line, token
// bar and sections), so what the panel shows is what `/ctx-status` shows; a value Magic Context keeps
// only in its running process arrives as `null` and prints as a dash.
import {
  atom,
  Badge,
  Button,
  Card,
  EmptyState,
  Heading,
  IconButton,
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
  ui,
  type PanelContext
} from 'orca'
import { agentEventScope } from '../event-scope.mjs'
import type { BreakdownRow, Section, Snapshot, StatusRow, Tone, View } from '../protocol'

/** The last snapshot the worker sent, or null before the first answer. */
const snapshot = atom<Snapshot | null>('snapshot')
/** Set only when the worker could not be reached at all, which is not the same as a bad read. */
const requestError = atom<string | null>('requestError')

/**
 * What this panel knows about itself, sent with every request because the worker cannot see any of
 * it: `plugin.request` carries no workspace and Orca never tells a frame which workspace it is in
 * (the `workspace.changed` payload is stripped of the raw id, which encodes the path).
 *
 * The panel is where the exact answer comes from instead: `agent.status.changed` names the agent's
 * own `sessionId`, and the workspace payload names this workspace's `terminals`, which is how the
 * worker can tell an answer about this workspace from one about another.
 */
type PanelHint = {
  workspaceId?: string
  /** `null` tells the worker to forget the session it had: the event named none it could vouch for. */
  sessionId?: string | null
  terminalIds?: string[]
}

/** Asks the worker for a snapshot, telling it what this panel is looking at. */
async function load(name: 'mc.snapshot' | 'mc.refresh', hint: PanelHint = {}): Promise<void> {
  try {
    // A request input crosses the same JSON boundary a snapshot answer does, which has no undefined:
    // a key with no value must be absent, not present-and-undefined.
    const input: PanelHint = {}
    if (hint.workspaceId !== undefined) {
      input.workspaceId = hint.workspaceId
    }
    if (hint.sessionId !== undefined) {
      input.sessionId = hint.sessionId
    }
    if (hint.terminalIds !== undefined) {
      input.terminalIds = hint.terminalIds
    }
    set(snapshot, await plugin.request(name, input))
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
let trailing: ReturnType<typeof setTimeout> | null = null
/** What the newest event said, so the deferred refresh is sent with the latest hint, not a stale one. */
let pendingHint: PanelHint = {}

function refreshOnEvent(hint: PanelHint): void {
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
export function setup(ctx: PanelContext): void {
  void load('mc.snapshot')
  ctx.subscriptions.push(plugin.on('mc.snapshot', (next) => set(snapshot, next)))

  // What this panel knows: its workspace and, from the agent events, the session id itself.
  let hint: PanelHint = {}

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
          .filter((id): id is string => typeof id === 'string' && id !== '')
        const workspaceId = typeof context?.workspaceId === 'string' ? context.workspaceId : undefined
        // A session seen in the old workspace is not this one's: it must not survive the move, or the
        // panel would show the previous project's numbers under the new project's name.
        const workspaceMoved = workspaceId !== hint.workspaceId
        const moved =
          workspaceMoved ||
          terminalIds.length !== (hint.terminalIds?.length ?? 0) ||
          terminalIds.some((id) => !(hint.terminalIds ?? []).includes(id))
        hint = workspaceMoved
          ? { workspaceId, terminalIds }
          : { ...hint, workspaceId, terminalIds }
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
        hint = { ...hint, sessionId: sessionId ?? undefined }
        refreshOnEvent({ ...hint, ...(sessionId === null ? { sessionId: null } : {}) })
      })
    )
  } catch {
    // No agent events on this host: the poll carries the panel.
  }
}

/** A status tone as the panel's own tone vocabulary. `text` is the default colour, so it is absent. */
function panelTone(tone: Tone): 'accent' | 'warning' | 'danger' | 'neutral' | undefined {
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
function Rowline({ row }: { row: StatusRow }) {
  return (
    <Row justify="between" align="start">
      <Text muted size="xs">
        {row.label}
      </Text>
      <Text size="xs" tone={panelTone(row.tone)}>
        {row.value}
      </Text>
    </Row>
  )
}

/** One section of the view, titled the way Magic Context titles it. */
function Block({ section }: { section: Section }) {
  return (
    <Stack gap="xs">
      <Text muted size="xs" weight="medium">
        {section.title}
      </Text>
      {section.rows.map((row) => (
        <Rowline key={row.label} row={row} />
      ))}
    </Stack>
  )
}

/**
 * The token bar: one proportional cell per category, in Magic Context's order.
 *
 * Its colours identify a context category in Magic Context's own views, and Orca's components carry
 * theme tones rather than fixed colours, so the same split is drawn with tones and the exact amounts
 * stay in the rows below it. A category too small for a cell still gets one, as in Magic Context.
 */
function TokenBar({ view }: { view: View }) {
  if (view.bar.length === 0) {
    return null
  }
  return (
    <Row gap="xs" align="center">
      <Text muted size="xs">
        {view.bar.map((segment) => `${segment.label} ${segment.percent}`).join(' · ')}
      </Text>
    </Row>
  )
}

function Breakdown({ rows }: { rows: BreakdownRow[] }) {
  return (
    <Stack gap="xs">
      {rows.map((row) => (
        <Row key={row.label} justify="between" align="start">
          <Text size="xs">{row.label}</Text>
          <Text muted size="xs">
            {row.value}
          </Text>
        </Row>
      ))}
    </Stack>
  )
}

export default function Panel() {
  const data = read(snapshot)
  const failure = read(requestError)

  const header = (
    <Row justify="between" align="center">
      <Row gap="xs" align="center">
        <Heading>{data?.view?.title ?? 'Magic Context Status'}</Heading>
        {data?.view?.version ? (
          <Text muted size="xs">
            {data.view.version}
          </Text>
        ) : null}
      </Row>
      <IconButton icon="refresh" label="Read context.db again" onPress={() => void load('mc.refresh')} />
    </Row>
  )

  if (failure !== null) {
    return (
      <Stack gap="md">
        <Heading>Magic Context Status</Heading>
        <Card title="The plugin's worker did not answer" description={failure} />
      </Stack>
    )
  }

  if (data === null) {
    return (
      <Stack gap="md">
        <Heading>Magic Context Status</Heading>
        <Spinner label="Reading Magic Context" />
      </Stack>
    )
  }

  if (!data.ok) {
    return (
      <Stack gap="md">
        <Heading>Magic Context Status</Heading>
        <Card
          title="context.db could not be read"
          description={data.error ?? 'The database is missing or unreadable.'}
        />
        <Text muted size="xs" truncate>
          {data.dbPath}
        </Text>
      </Stack>
    )
  }

  // Nothing to describe. The panel reports the agent Orca named for this pane — never another
  // session picked by recency — so this state says which of the two causes it is, instead of showing
  // some other conversation's numbers under this one's title.
  if (data.view === null) {
    const notice = data.notice
    return (
      <Stack gap="md">
        {header}
        <EmptyState
          icon="info"
          title={notice?.code === 'not-written-yet' ? 'Magic Context has no row for this session' : 'No session identified'}
          description={notice?.message ?? 'Orca did not name the agent in this pane.'}
        />
        <Text muted size="xs" truncate>
          {data.dbPath}
        </Text>
      </Stack>
    )
  }

  const view = data.view
  return (
    <Stack gap="md">
      {header}

      <Stack gap="xs">
        <Row justify="between" align="center">
          <Text size="sm" tone={panelTone(view.headline.left.tone)} weight="medium">
            {view.headline.left.text}
          </Text>
          <Text size="sm" tone={panelTone(view.headline.right.tone)}>
            {view.headline.right.text}
          </Text>
        </Row>
        {view.windowLine === null ? null : (
          <Text muted size="xs">
            {view.windowLine}
          </Text>
        )}
        {ui.has('Progress') ? (
          <Progress
            label="Context used"
            labelHidden
            value={Math.max(0, Math.min(100, Math.round(data.session?.contextPercent ?? 0)))}
          />
        ) : null}
      </Stack>

      {view.bar.length === 0 ? null : (
        <Stack gap="xs">
          <TokenBar view={view} />
          <Breakdown rows={view.breakdown} />
        </Stack>
      )}

      {view.hygiene === null ? null : (
        <Row justify="between" align="center">
          <Text muted size="xs">
            {view.hygiene.label}
          </Text>
          <Text size="xs" tone={panelTone(view.hygiene.tone)}>
            {view.hygiene.value}
          </Text>
        </Row>
      )}

      {view.sections.map((section) => (
        <Stack key={section.title} gap="md">
          <Separator />
          <Block section={section} />
        </Stack>
      ))}

      {view.warnings.length === 0 ? null : (
        <Stack gap="xs">
          {view.warnings.map((warning) => (
            <Text key={warning.text} size="xs" tone={warning.tone === 'error' ? 'danger' : 'warning'}>
              {warning.text}
            </Text>
          ))}
        </Stack>
      )}

      <Separator />
      <Row justify="between" align="center">
        <Text muted size="xs" truncate>
          {data.session === null
            ? `Read-only · ${data.dbPath}`
            : `session ${data.session.shortId} (${data.session.harness}) · read-only`}
        </Text>
        <Row gap="xs" align="center">
          {data.session !== null && data.session.historianFailures > 0 ? (
            <Badge tone="warning">{data.session.historianFailures} historian failures</Badge>
          ) : null}
          <Button variant="ghost" icon="refresh" onPress={() => void load('mc.refresh')}>
            Refresh
          </Button>
        </Row>
      </Row>
    </Stack>
  )
}
