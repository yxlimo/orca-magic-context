// The panel draws one snapshot the worker sent; it never reads the database itself and never
// formats a number. Everything it shows is already a label in the snapshot, so what the panel
// displays is exactly what the worker's tests pin.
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
import type { Snapshot, Tone } from './protocol'

/** The last snapshot the worker sent, or null before the first answer. */
const snapshot = atom<Snapshot | null>('snapshot')
/** Set only when the worker could not be reached at all, which is not the same as a bad read. */
const requestError = atom<string | null>('requestError')

async function load(name: 'mc.snapshot' | 'mc.refresh'): Promise<void> {
  try {
    set(snapshot, await plugin.request(name, {}))
    set(requestError, null)
  } catch (error) {
    set(requestError, error instanceof Error ? error.message : String(error))
  }
}

/** Runs once before the first render; whatever it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  void load('mc.snapshot')
  ctx.subscriptions.push(plugin.on('mc.snapshot', (next) => set(snapshot, next)))
}

/** One figure with its caption, the panel's unit of layout. */
function Metric({ label, value, tone }: { label: string; value: string; tone?: Tone }) {
  return (
    <Stack gap="none">
      <Text muted size="xs">
        {label}
      </Text>
      <Text weight="medium" tone={tone}>
        {value}
      </Text>
    </Stack>
  )
}

/** Label/value rows such as the token breakdown. */
function Rows({ rows }: { rows: { label: string; value: string }[] }) {
  return (
    <Stack gap="xs">
      {rows.map((row) => (
        <Row key={row.label} justify="between">
          <Text muted size="xs">
            {row.label}
          </Text>
          <Text size="xs">{row.value}</Text>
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
      <Heading>Magic Context</Heading>
      <Row gap="xs" align="center">
        {data?.ok && data.session !== null ? (
          <Badge tone={data.tone}>{data.session.contextLabel}</Badge>
        ) : (
          <Badge tone={data?.ok === false ? 'danger' : 'neutral'}>
            {data?.ok === false ? 'unavailable' : 'no session'}
          </Badge>
        )}
        <IconButton
          icon="refresh"
          label="Read context.db again"
          onPress={() => void load('mc.refresh')}
        />
      </Row>
    </Row>
  )

  if (failure !== null) {
    return (
      <Stack gap="md">
        <Heading>Magic Context</Heading>
        <Card title="The plugin's worker did not answer" description={failure} />
      </Stack>
    )
  }

  if (data === null) {
    return (
      <Stack gap="md">
        <Heading>Magic Context</Heading>
        <Spinner label="Reading Magic Context" />
      </Stack>
    )
  }

  if (!data.ok) {
    return (
      <Stack gap="md">
        {header}
        <Card
          title="context.db could not be read"
          description={data.error ?? 'The database is missing or unreadable.'}
        />
        <Text muted size="xs" truncate>
          {data.dbPath}
        </Text>
        <Text muted size="xs">
          The panel reads the file read-only and tries again on every refresh. Magic Context writing
          to it, or a moved database, is the usual cause.
        </Text>
      </Stack>
    )
  }

  if (data.session === null || data.counts === null) {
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

  const session = data.session
  const counts = data.counts
  return (
    <Stack gap="md">
      {header}
      {ui.has('Progress') ? (
        <Progress
          label="Context used"
          labelHidden
          value={Math.max(0, Math.min(100, session.contextPercent))}
        />
      ) : null}
      <Text muted size="xs">
        {session.inputTokens}
        {session.contextLimit === '' ? '' : ` of ${session.contextLimit}`} input tokens ·{' '}
        {session.lastResponseAge} · session {session.shortId} ({session.harness})
      </Text>

      <Row gap="xs" wrap>
        <Badge tone={session.historian.startsWith('⚠') ? 'warning' : 'neutral'}>
          {session.historian}
        </Badge>
        {session.historianFailures > 0 ? (
          <Badge tone="warning">{session.historianFailures} historian failures</Badge>
        ) : null}
        {counts.pendingOps > 0 ? <Badge tone="accent">{counts.pendingOps} pending</Badge> : null}
        <Badge tone={session.source === 'agent' ? 'success' : 'neutral'}>
          {session.source === 'agent' ? 'focused agent' : 'newest session'}
        </Badge>
        <Badge tone="neutral">cache TTL {session.cacheTtl}</Badge>
      </Row>

      <Row gap="lg" wrap>
        <Metric label="Compartments" value={String(counts.compartments)} />
        <Metric label="Memories" value={String(counts.memories)} />
        <Metric label="Session notes" value={String(counts.sessionNotes)} />
        <Metric label="Smart notes" value={String(counts.smartNotes)} />
      </Row>

      <Separator />

      <Rows
        rows={[
          { label: 'System prompt', value: session.systemPromptTokens },
          { label: 'Conversation', value: session.conversationTokens },
          { label: 'Tool calls', value: session.toolCallTokens },
          { label: 'Memory block', value: `${session.memoryBlockCount} memories` }
        ]}
      />

      {session.historianLastError === null ? null : (
        <Text tone="danger" size="xs">
          Historian: {session.historianLastError}
        </Text>
      )}
      {session.lastTransformError === null ? null : (
        <Text tone="danger" size="xs">
          Transform: {session.lastTransformError}
        </Text>
      )}

      <Row justify="between" align="center">
        <Text muted size="xs" truncate>
          Read-only · {data.dbPath}
        </Text>
        <Button variant="ghost" icon="refresh" onPress={() => void load('mc.refresh')}>
          Refresh
        </Button>
      </Row>
    </Stack>
  )
}
