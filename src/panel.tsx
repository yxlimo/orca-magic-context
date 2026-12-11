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
import type { Section, Snapshot, Tone } from './protocol'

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

/** Label/value lines such as the token breakdown of one section. */
function Rows({ rows }: { rows: Section['rows'] }) {
  return (
    <Stack gap="xs">
      {rows.map((row) => (
        <Row key={row.label} justify="between" align="start">
          <Text muted size="xs">
            {row.label}
          </Text>
          <Stack gap="none" align="end">
            <Text size="xs">{row.value}</Text>
            {row.note === undefined ? null : (
              <Text muted size="xs">
                {row.note}
              </Text>
            )}
          </Stack>
        </Row>
      ))}
    </Stack>
  )
}

/** One section of the snapshot, titled the way Magic Context titles it. */
function Block({ section }: { section: Section }) {
  return (
    <Stack gap="xs">
      <Text muted size="xs" weight="medium">
        {section.title.toUpperCase()}
      </Text>
      <Rows rows={section.rows} />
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
      </Stack>
    )
  }

  // Reads that failed inside a readable database. Shown before the numbers, because a `—` below is
  // one of these.
  const errors =
    data.errors.length === 0 ? null : (
      <Card title={`${data.errors.length} read${data.errors.length === 1 ? '' : 's'} failed`}>
        <Stack gap="xs">
          {data.errors.map((error) => (
            <Text key={error.field} tone="danger" size="xs">
              {error.field}: {error.message}
            </Text>
          ))}
        </Stack>
      </Card>
    )

  if (data.session === null) {
    return (
      <Stack gap="md">
        {header}
        <EmptyState
          icon="info"
          title="No session yet"
          description="Magic Context has not recorded a session on this machine. Start an agent and it appears here."
        />
        {errors}
        <Text muted size="xs" truncate>
          {data.dbPath}
        </Text>
      </Stack>
    )
  }

  const session = data.session
  return (
    <Stack gap="md">
      {header}
      {ui.has('Progress') ? (
        <Progress label="Context used" labelHidden value={Math.max(0, Math.min(100, session.contextPercent))} />
      ) : null}
      <Text muted size="xs">
        session {session.shortId} ({session.harness}) · {session.lastResponseAge} ·{' '}
        {session.source === 'agent' ? 'focused agent' : 'newest session'}
      </Text>

      <Row gap="xs" wrap>
        <Badge tone={session.historian.startsWith('⚠') ? 'warning' : 'neutral'}>{session.historian}</Badge>
        {session.historianFailures > 0 ? (
          <Badge tone="warning">{session.historianFailures} historian failures</Badge>
        ) : null}
        {session.projectPath === null ? <Badge tone="warning">no project binding</Badge> : null}
      </Row>

      {errors}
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

      {data.sections.map((section, index) => (
        <Stack key={section.title} gap="md">
          {index === 0 ? null : <Separator />}
          <Block section={section} />
        </Stack>
      ))}

      <Separator />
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
