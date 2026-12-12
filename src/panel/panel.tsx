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
import type { BreakdownRow, Section, Snapshot, StatusRow, Tone, View } from '../protocol'

/** The last snapshot the worker sent, or null before the first answer. */
const snapshot = atom<Snapshot | null>('snapshot')
/** Set only when the worker could not be reached at all, which is not the same as a bad read. */
const requestError = atom<string | null>('requestError')

/**
 * Asks the worker for a snapshot.
 *
 * `workspaceId` travels with the request because the worker cannot see which project this panel is
 * in: Orca tells the frame through the workspace events, not through `plugin.request`.
 */
async function load(
  name: 'mc.snapshot' | 'mc.refresh',
  workspaceId: string | null = null
): Promise<void> {
  try {
    set(snapshot, await plugin.request(name, workspaceId === null ? {} : { workspaceId }))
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

function refreshOnEvent(workspaceId: string | null): void {
  const wait = Math.max(0, THROTTLE_MS - (Date.now() - lastEventRefresh))
  if (wait > 0) {
    if (trailing === null) {
      trailing = setTimeout(() => {
        trailing = null
        lastEventRefresh = Date.now()
        void load('mc.refresh', workspaceId)
      }, wait)
    }
    return
  }
  lastEventRefresh = Date.now()
  void load('mc.refresh', workspaceId)
}

/** Runs once before the first render; whatever it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  void load('mc.snapshot')
  ctx.subscriptions.push(plugin.on('mc.snapshot', (next) => set(snapshot, next)))

  // The workspace this panel lives in, and every move to another one. Orca delivers the current
  // answer as soon as this subscription exists, so the first read is never for another project's
  // session — and switching projects in Orca reads again instead of keeping the old row on screen.
  let workspaceId: string | null = null
  try {
    ctx.subscriptions.push(
      on('workspace.changed', ({ workspaceId: next }) => {
        const changed = typeof next === 'string' && next !== workspaceId
        workspaceId = typeof next === 'string' ? next : null
        if (changed) {
          void load('mc.refresh', workspaceId)
        }
      })
    )
  } catch {
    // No workspace events on this host: the worker answers for the focused workspace instead.
  }

  // A turn starting, a tool finishing, an agent going idle: every one of them moves the numbers.
  //
  // A host that refuses the subscription (an older one, or a capability it did not grant) must not
  // cost the panel its rendering: the 5 s poll still keeps it current.
  try {
    ctx.subscriptions.push(
      on('agent.status.changed', ({ workspaceId: from }) => {
        if (typeof from === 'string' && workspaceId === null) {
          workspaceId = from
        }
        refreshOnEvent(workspaceId)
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

  // A read that failed inside a readable database shows as `—` in its row and nothing else: the
  // worker logs which field failed, so one bad field never costs the panel its other sections.
  if (data.view === null) {
    return (
      <Stack gap="md">
        {header}
        <EmptyState
          icon="info"
          title="No session yet"
          description="Magic Context has not recorded a session on this machine. Start an agent and it appears here."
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
            : `session ${data.session.shortId} (${data.session.harness}) · ${
                data.session.source === 'agent' ? 'focused agent' : 'newest session'
              } · read-only`}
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
