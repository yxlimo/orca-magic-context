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

/** Every optional table the reader counts; a test can drop some to pin the degradation path. */
export const ALL_TABLES = [
  'compartments',
  'memories',
  'notes',
  'pending_ops',
  'tags',
  'historian_runs',
  'tool_definition_measurements',
  'dream_runs',
  'session_facts',
  'project_state',
  'user_memories',
  'project_key_files',
  'project_key_files_version',
  'primers',
  'task_schedule_state',
  'schema_migrations_meta',
  'memory_verifications',
  'primer_candidates',
  'embedding_registrations',
  'embedding_identity_active',
  'memory_embeddings',
  'git_commits',
  'git_commit_embeddings'
]

/**
 * The cached m[0] text Magic Context writes: one tagged block per context category. The token
 * attribution is counted from these blocks, so their sizes are what a test pins.
 */
export function m0Text({ docs = 350, profile = 70, memories = 280, history = 1_400 } = {}) {
  const pad = (size) => 'x'.repeat(Math.round(size * 3.5))
  return [
    `<project-docs>${pad(docs)}</project-docs>`,
    `<user-profile>${pad(profile)}</user-profile>`,
    `<project-memory>${pad(memories)}</project-memory>`,
    `<session-history>${pad(history)}</session-history>`
  ].join('\n')
}

/** A temporary directory a test can build a database in and remove afterwards. */
export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-mc-'))
  return { dir, dbPath: join(dir, 'context.db'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * Builds the database. `seed: false` leaves it empty so a test can pin the "no session" state, and
 * `tables: []` skips the optional tables so a test can pin the degradation path.
 */
export function fixtureDb(path, { seed = true, tables = ALL_TABLES, project = PROJECT } = {}) {
  const db = new DatabaseSync(path)
  const has = (name) => tables.includes(name)
  db.exec(`
    create table session_meta (
      session_id text primary key,
      harness text,
      last_response_time integer,
      last_context_percentage real,
      last_input_tokens integer,
      detected_context_limit integer,
      last_usage_context_limit integer,
      detected_context_limit_provenance text,
      last_observed_model_key text,
      system_prompt_tokens integer,
      conversation_tokens integer,
      tool_call_tokens integer,
      memory_block_count integer,
      new_work_tokens integer,
      total_input_tokens integer,
      protected_tokens_effective integer,
      prior_boundary_ordinal integer,
      times_execute_threshold_reached integer,
      cache_ttl text,
      compartment_in_progress integer,
      historian_failure_count integer,
      historian_last_failure_at integer,
      historian_last_error text,
      last_transform_error text,
      cached_m0_project_user_profile_version integer,
      is_subagent integer,
      last_nudge_tokens integer,
      pending_compaction_marker_state text,
      cached_m0_bytes blob,
      cached_m1_bytes blob,
      trailing_blank_decisions text,
      auto_search_hint_decisions text,
      deferred_execute_state text,
      memory_block_cache text
    );
    create table session_projects (session_id text, harness text, project_path text, updated_at integer);
    ${has('compartments') ? 'create table compartments (id integer primary key, session_id text, sequence integer, title text, created_at integer);' : ''}
    ${has('memories') ? 'create table memories (id integer primary key, project_path text, category text, content text, status text, importance integer, classified_at integer, expires_at integer, normalized_hash text, metadata_json text, updated_at integer);' : ''}
    ${has('notes') ? 'create table notes (id integer primary key, type text, status text, content text, session_id text, project_path text);' : ''}
    ${has('pending_ops') ? 'create table pending_ops (id integer primary key, session_id text, operation text);' : ''}
    ${has('tags') ? 'create table tags (id integer primary key, session_id text, type text, status text, token_count integer, byte_size integer);' : ''}
    ${has('historian_runs') ? 'create table historian_runs (id integer primary key, session_id text, status text, failure_reason text, compartments_produced integer, created_at integer);' : ''}
    ${has('tool_definition_measurements') ? 'create table tool_definition_measurements (provider_id text, model_id text, agent_name text, tool_id text, token_count integer, recorded_at integer);' : ''}
    ${has('dream_runs') ? 'create table dream_runs (id integer primary key, project_path text, started_at integer, finished_at integer, tasks_succeeded integer, tasks_failed integer, smart_notes_surfaced integer, smart_notes_pending integer, tasks_json text);' : ''}
    ${has('session_facts') ? 'create table session_facts (id integer primary key, session_id text, category text, content text);' : ''}
    ${has('project_state') ? 'create table project_state (project_path text primary key, project_memory_epoch integer, project_user_profile_version integer, updated_at integer);' : ''}
    ${has('user_memories') ? 'create table user_memories (id integer primary key, status text, content text);' : ''}
    ${has('project_key_files') ? 'create table project_key_files (project_path text, path text, content text, content_hash text, local_token_estimate integer, generated_at integer, generated_by_model text, generation_config_hash text, stale_reason text, primary key (project_path, path));' : ''}
    ${has('project_key_files_version') ? 'create table project_key_files_version (project_path text primary key, version integer);' : ''}
    ${has('primers') ? 'create table primers (id integer primary key, project_path text, question text, answer text, status text, last_observed_at integer, answer_refreshed_at integer);' : ''}
    ${has('memory_verifications') ? 'create table memory_verifications (memory_id integer, file_path text, verified_at integer);' : ''}
    ${has('primer_candidates') ? 'create table primer_candidates (id integer primary key, project_path text);' : ''}
    ${has('embedding_registrations') ? 'create table embedding_registrations (project_path text primary key, provider_identity text, model_id text, chunk_model_id text, generation integer, updated_at integer);' : ''}
    ${has('embedding_identity_active') ? 'create table embedding_identity_active (project_path text, scope text, model_id text, last_active_at integer);' : ''}
    ${has('memory_embeddings') ? 'create table memory_embeddings (memory_id integer, embedding blob, model_id text);' : ''}
    ${has('git_commits') ? 'create table git_commits (sha text primary key, project_path text);' : ''}
    ${has('git_commit_embeddings') ? 'create table git_commit_embeddings (sha text primary key, embedding blob, model_id text, created_at integer);' : ''}
    ${has('task_schedule_state') ? 'create table task_schedule_state (project_path text, task text, last_run_at integer, next_due_at integer, schedule text, last_status text, last_error text, retry_count integer, primary key (project_path, task));' : ''}
    ${has('schema_migrations_meta') ? 'create table schema_migrations_meta (key text primary key, value text);' : ''}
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
      detected_context_limit, last_usage_context_limit,
      detected_context_limit_provenance, last_observed_model_key,
      system_prompt_tokens, conversation_tokens, tool_call_tokens, memory_block_count,
      new_work_tokens, total_input_tokens, protected_tokens_effective, prior_boundary_ordinal,
      times_execute_threshold_reached, cache_ttl, compartment_in_progress, historian_failure_count,
      historian_last_failure_at, historian_last_error, last_transform_error,
      cached_m0_project_user_profile_version, is_subagent, last_nudge_tokens,
      pending_compaction_marker_state, cached_m0_bytes, cached_m1_bytes
    ) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      [
        SESSION,
        'pi',
        1_700_000_000_000,
        42.5,
        90_100,
        200_000,
        // The provider-reported limit: the fixture's catalog names a window, so this stays unused.
        0,
        'observed',
        'buddy/coder-b',
        12_000,
        7_400,
        2_300,
        3,
        4_100,
        90_100,
        18_000,
        4,
        2,
        '5m',
        0,
        0,
        0,
        null,
        null,
        19,
        0,
        // The view rows: the last reduce anchor, no pending marker, and the cached m[0] the token
        // attribution is counted from. Each block is padded so the bucket sizes are distinguishable.
        175_000,
        null,
        m0Text(),
        null
      ]
    ]
  )
  insert('insert into session_projects values (?,?,?,?)', [[SESSION, 'pi', project, 1_700_000_000_000]])
  if (has('project_state')) {
    // Global, as Magic Context stores it: the cached m0 version matches, so nothing is stale.
    insert('insert into project_state values (?,?,?,?)', [
      ['__global__', 0, 19, 1_699_000_000_000],
      [project, 42, 7, 1_699_000_000_000]
    ])
  }

  if (has('compartments')) {
    insert('insert into compartments values (?,?,?,?,?)', [
      [1, SESSION, 1, 'first', 1_699_999_000_000],
      [2, SESSION, 2, 'second', 1_700_000_000_000]
    ])
  }
  if (has('memories')) {
    insert('insert into memories values (?,?,?,?,?,?,?,?,?,?,?)', [
      [1, project, 'PROJECT_RULES', 'a', 'active', 80, 1_699_000_000_000, null, 'h1', '{}', 1_699_000_000_000],
      [2, project, 'CONSTRAINTS', 'b', 'active', null, null, null, 'h2', '{}', 1_699_000_000_000],
      [3, project, 'CONSTRAINTS', 'c', 'archived', 10, 1_699_000_000_000, null, 'h3', '{}', 1_699_000_000_000]
    ])
  }
  if (has('notes')) {
    insert('insert into notes values (?,?,?,?,?,?)', [
      [1, 'session', 'active', 'a', SESSION, null],
      [2, 'session', 'active', 'b', SESSION, null],
      [3, 'session', 'dismissed', 'c', SESSION, null],
      [4, 'smart', 'ready', 'd', null, project],
      [5, 'smart', 'pending', 'e', null, project]
    ])
  }
  if (has('pending_ops')) {
    insert('insert into pending_ops values (?,?,?)', [
      [1, SESSION, 'drop'],
      [2, SESSION, 'drop'],
      [3, SESSION, 'merge']
    ])
  }
  if (has('tags')) {
    insert('insert into tags values (?,?,?,?,?,?)', [
      [1, SESSION, 'message', 'active', 500, 2_000],
      [2, SESSION, 'tool', 'active', 700, 3_000],
      [3, SESSION, 'tool', 'dropped', 2_000, 8_000],
      [4, SESSION, 'message', 'compacted', 300, 1_200]
    ])
  }
  if (has('primers')) {
    insert('insert into primers values (?,?,?,?,?,?,?)', [
      [1, project, 'q1', 'a1', 'active', 1_699_000_000_000, 1_699_000_000_000],
      [2, project, 'q2', 'a2', 'active', 1_699_000_000_000, 1_698_000_000_000],
      [3, project, 'q3', 'a3', 'archived', 1_699_000_000_000, 1_699_000_000_000],
      [4, '/elsewhere', 'q4', 'a4', 'active', 1_699_000_000_000, 1_699_000_000_000]
    ])
  }
  if (has('memory_verifications')) {
    insert('insert into memory_verifications values (?,?,?)', [
      [1, 'src/a.ts', 0]
    ])
  }
  if (has('primer_candidates')) {
    insert('insert into primer_candidates values (?,?)', [
      [1, project],
      [2, '/elsewhere']
    ])
  }
  if (has('embedding_registrations')) {
    insert('insert into embedding_registrations values (?,?,?,?,?,?)', [
      [project, 'provider-a', 'test-model', 'test-chunk', 1, 1_699_000_000_000],
      ['/elsewhere', 'provider-b', 'other-model', 'other-chunk', 1, 1_699_000_000_000]
    ])
  }
  if (has('embedding_identity_active')) {
    insert('insert into embedding_identity_active values (?,?,?,?)', [
      [project, 'memory', 'test-model', 1_699_000_000_000]
    ])
  }
  if (has('memory_embeddings')) {
    insert('insert into memory_embeddings values (?,?,?)', [
      [1, null, 'test-model']
    ])
  }
  if (has('git_commits')) {
    insert('insert into git_commits values (?,?)', [
      ['sha-a', project],
      ['sha-b', project],
      ['sha-c', '/elsewhere']
    ])
  }
  if (has('git_commit_embeddings')) {
    insert('insert into git_commit_embeddings values (?,?,?,?)', [
      ['sha-a', null, 'test-model', 1_699_000_000_000]
    ])
  }
  if (has('historian_runs')) {
    insert('insert into historian_runs values (?,?,?,?,?,?)', [
      [1, SESSION, 'success', null, 2, 1_699_999_000_000],
      [2, SESSION, 'failed', 'provider 429', 0, 1_700_000_000_000],
      [3, SESSION, 'success', null, 1, 1_699_998_000_000]
    ])
  }
  if (has('tool_definition_measurements')) {
    insert('insert into tool_definition_measurements values (?,?,?,?,?,?)', [
      ['buddy', 'coder-b', 'build', 'read', 1_200, 1_700_000_000_000],
      ['buddy', 'coder-b', 'build', 'bash', 2_800, 1_700_000_000_000],
      ['old', 'model', 'build', 'read', 9_999, 1_699_000_000_000]
    ])
  }
  if (has('dream_runs')) {
    // A retired run log row, newer than any schedule row and carrying a different failure task: the
    // status read must use `task_schedule_state`, never this historical JSON.
    insert('insert into dream_runs values (?,?,?,?,?,?,?,?,?)', [
      [
        1,
        project,
        1_699_000_000_000,
        1_700_000_000_000,
        3,
        1,
        2,
        1,
        JSON.stringify([{ name: 'legacy-dream-run', status: 'failed', error: 'legacy error' }])
      ]
    ])
  }
  if (has('session_facts')) {
    insert('insert into session_facts values (?,?,?,?)', [
      [1, SESSION, 'CONSTRAINTS', 'fact a'],
      [2, SESSION, 'PROJECT_RULES', 'fact b']
    ])
  }
  if (has('user_memories')) {
    insert('insert into user_memories values (?,?,?)', [
      [1, 'active', 'global user preference a'],
      [2, 'active', 'global user preference b'],
      [3, 'archived', 'old preference']
    ])
  }
  if (has('project_key_files')) {
    insert('insert into project_key_files values (?,?,?,?,?,?,?,?,?)', [
      [project, 'docs/architecture.md', '# Architecture', 'h1', 120, 1_699_000_000_000, 'model-a', 'cfg', null],
      [project, 'README.md', '# Readme', 'h2', 80, 1_699_000_100_000, 'model-a', 'cfg', null],
      ['/elsewhere', 'docs/other.md', '# Other', 'h3', 50, 1_699_000_000_000, 'model-a', 'cfg', null]
    ])
  }
  if (has('project_key_files_version')) {
    insert('insert into project_key_files_version values (?,?)', [
      [project, 3],
      ['/elsewhere', 99]
    ])
  }
  if (has('task_schedule_state')) {
    insert('insert into task_schedule_state values (?,?,?,?,?,?,?,?)', [
      [project, 'curate', 1_699_500_000_000, null, 'cron', 'failed', 'provider 429', 2],
      [project, 'verify', 1_699_400_000_000, null, 'cron', 'completed', null, 0],
      [project, 'evaluate-smart-notes', 1_699_300_000_000, null, 'cron', 'skipped', 'smart notes disabled', 0],
      ['/elsewhere', 'curate', 1_700_000_100_000, null, 'cron', 'failed', 'other project error', 1]
    ])
  }
  db.close()
}
