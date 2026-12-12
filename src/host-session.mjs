// What Orca means by `sessionId`, turned into the id the Magic Context database keys on.
//
// The two are not the same string, and for pi they are not even the same kind of string. Orca's
// `agent.status.changed.sessionId` is "the id `agent.resume` takes", and for pi that is the path of
// the session's transcript file:
//
//   C:\Users\shay\.pi\agent\sessions\--C--Users-shay--\2026-12-12T13-00-32-205Z_01a26a57-3e4b-….jsonl
//
// What Magic Context stores in `session_meta.session_id` is the tail of that name:
// `01a26a57-3e4b-727c-805b-cac56780cf2c`. Comparing the two verbatim never matches, so the panel used
// to answer "Magic Context has no row for this session yet" for a session it was actively writing.
//
// A path is only ever an envelope around the id, so the envelope is stripped: the last path segment,
// then the extension, then the timestamp prefix pi puts in front of the id. Both forms are kept as
// candidates — the raw value is still tried first for hosts whose `sessionId` already is the db id —
// and the caller looks each one up in order. No candidate is invented: they are all read off the
// single value the host reported.

/** A UUID, or the UUID-shaped tail pi names a transcript with. */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/** pi names a transcript `<iso timestamp>_<id>.jsonl`; other harnesses use a plain id. */
const TRANSCRIPT_EXTENSION = /\.(jsonl|json|ndjson)(\.gz)?$/i

/**
 * The timestamp pi puts in front of a transcript's id. Only this exact prefix is removed — splitting
 * on the last `_` instead would cut a real id in half (`ses_01xYz` → `01xYz`), which is a fabricated
 * id that can never be in the database.
 */
const TIMESTAMP_PREFIX = /^\d{4}-\d{2}-\d{2}T[\d.:-]+Z_/i

/** Trimmed only: the lookup compares case-insensitively, so the id's own casing is preserved. */
const normalise = (id) => id.trim()
/**
 * The last path segment of a value that is a path, with its extension removed. Anything that is not a
 * path is returned as it stands — a Windows path uses `\`, a POSIX path `/`, and both count.
 */
function stem(value) {
  const trimmed = value.trim()
  const cut = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  const base = cut === -1 ? trimmed : trimmed.slice(cut + 1)
  return base.replace(TRANSCRIPT_EXTENSION, '')
}

/**
 * The ids to look up for one reported `sessionId`, most specific first. Empty for a value that names
 * nothing, so a missing id stays missing instead of matching every row.
 */
export function sessionIdsFor(reported) {
  if (typeof reported !== 'string' || reported.trim() === '') {
    return []
  }
  const name = stem(reported)
  const candidates = []
  const add = (id) => {
    const clean = normalise(id)
    if (clean !== '' && !candidates.includes(clean)) {
      candidates.push(clean)
    }
  }
  // The id inside the name: the uuid pi names a transcript with, or whatever follows the timestamp
  // prefix. Neither invents anything; both are read off the reported value.
  const id = name.match(UUID)?.[0] ?? name.replace(TIMESTAMP_PREFIX, '')
  add(id)
  // The name itself, for an id that is not uuid-shaped and carries no timestamp prefix.
  add(name)
  // The reported value, for a host that already hands over the database id and a session id that
  // happens to contain a slash for some other reason.
  add(reported)
  return candidates
}
