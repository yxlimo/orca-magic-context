# Magic Context for Orca

**Status: in development.** Nothing installable yet — see [HANDOFF.md](HANDOFF.md) for the plan,
what is already known, and what the next step is.

An [Orca](https://orca.dev) plugin that shows [Magic Context](https://github.com/cortexkit/magic-context)
in the right sidebar: how full the current session's context is, its compartments, its memories, and
the state of the historian and dreamer, with a compact reading in the status bar.

## What it will show

- **Context**: percentage and `used / window` tokens for the current session, read from Magic Context's
  own numbers rather than estimated.
- **Compartments**: how many, and the most recent ones with their timestamps and titles.
- **Memories**: counts by category.
- **Historian and dreamer**: the last few runs and why any of them failed.
- **Status bar**: a one-line reading, such as `ctx 17%`.

## How it reads the data

The plugin reads Magic Context's own SQLite database at
`~/.local/share/cortexkit/magic-context/context.db`, **read-only**, over a short-lived connection with a
busy timeout, exactly as Magic Context's own tooling reads it. It never writes to that database, never
touches Magic Context's configuration, and never asks Magic Context to do anything.

## Privacy

- No network access, no telemetry, no analytics.
- Only counts and metadata reach the panel and the logs: category names, compartment titles, run
  statuses. Memory text, conversation text and the contents of compartments are never displayed or
  logged.
- The only file it opens is the Magic Context database above.

## Permissions

The plugin runs a `trusted-worker` — a separate Node process, because reading a local SQLite database
is a capability Magic Context does not expose over any API. Orca asks you to approve that on install,
and the approval names this plugin alone.

## Requirements

- Orca 1.4.248 or newer (desktop app).
- Magic Context installed for at least one harness; the first version reads `harness = 'pi'` sessions.

## Licence

MIT, once there is code to license.
