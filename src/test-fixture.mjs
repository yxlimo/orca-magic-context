// A throwaway SQLite database with the subset of Magic Context's schema this plugin reads, for
// tests. It is a stand-in for shape, not a copy of the real database: the real one is 200+ MB and
// must never be written to from a test. Column names and the tables' optionality follow the real
// schema so a query that works here works there.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const SESSION = '01a25f8c-c20b-7469-a451-9711a049fe42'
export const PROJECT = '/home/shay/extensions/orca-magic-context'

/** A temporary directory a test can build a database in and remove afterwards. */
export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-mc-'))
  return { dir, dbPath: join(dir, 'context.db'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * Builds the database. `seed: false` leaves it empty so a test can pin the "no session" state, and
 * `tables: []` skips the optional count tables so a test can pin the degradation path.
 */
export function fixtureDb(path, { seed = true, tables = ['compartments', 'memories', 'notes', 'pending_ops'] } = {}) {
  const db = new DatabaseSync(path)
  db.exec(`
    create table session_meta (
      session_id text primary key,
      harness text,
      last_response_time integer,
      last_context_percentage real,
      last_input_tokens integer,
      system_prompt_tokens integer,
      conversation_tokens integer,
      tool_call_tokens integer,
      memory_block_count integer,
      cache_ttl text,
      detected_context_limit integer,
      compartment_in_progress integer,
      historian_failure_count integer,
      historian_last_failure_at integer,
      historian_last_error text,
      last_transform_error text,
      is_subagent integer
    );
    create table session_projects (session_id text, harness text, project_path text, updated_at integer);
    ${tables.includes('compartments') ? 'create table compartments (id integer primary key, session_id text, sequence integer, title text);' : ''}
    ${tables.includes('memories') ? 'create table memories (id integer primary key, project_path text, category text, content text, status text);' : ''}
    ${tables.includes('notes') ? 'create table notes (id integer primary key, type text, status text, content text, session_id text, project_path text);' : ''}
    ${tables.includes('pending_ops') ? 'create table pending_ops (id integer primary key, session_id text, operation text);' : ''}
  `)
  if (!seed) {
    db.close()
    return
  }
  const insert = (sql, rows) => {
    const statement = db.prepare(sql)
    for (const row of rows) {
      statement.run(...row)
    }
  }

  insert(
    `insert into session_meta (
      session_id, harness, last_response_time, last_context_percentage, last_input_tokens,
      system_prompt_tokens, conversation_tokens, tool_call_tokens, memory_block_count, cache_ttl,
      detected_context_limit, compartment_in_progress, historian_failure_count,
      historian_last_failure_at, historian_last_error, last_transform_error, is_subagent
    ) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      [
        SESSION,
        'pi',
        1_700_000_000_000,
        42.5,
        90_100,
        12_000,
        7_400,
        2_300,
        3,
        '5m',
        200_000,
        0,
        0,
        0,
        null,
        null,
        0
      ]
    ]
  )
  insert('insert into session_projects values (?,?,?,?)', [[SESSION, 'pi', PROJECT, 1_700_000_000_000]])

  if (tables.includes('compartments')) {
    insert('insert into compartments values (?,?,?,?)', [
      [1, SESSION, 1, 'first'],
      [2, SESSION, 2, 'second']
    ])
  }
  if (tables.includes('memories')) {
    insert('insert into memories values (?,?,?,?,?)', [
      [1, PROJECT, 'PROJECT_RULES', 'a', 'active'],
      [2, PROJECT, 'CONSTRAINTS', 'b', 'active'],
      [3, PROJECT, 'CONSTRAINTS', 'c', 'archived']
    ])
  }
  if (tables.includes('notes')) {
    insert('insert into notes values (?,?,?,?,?,?)', [
      [1, 'session', 'active', 'a', SESSION, null],
      [2, 'session', 'active', 'b', SESSION, null],
      [3, 'session', 'dismissed', 'c', SESSION, null],
      [4, 'smart', 'ready', 'd', null, PROJECT],
      [5, 'smart', 'pending', 'e', null, PROJECT]
    ])
  }
  if (tables.includes('pending_ops')) {
    insert('insert into pending_ops values (?,?,?)', [[1, SESSION, 'drop']])
  }
  db.close()
}
