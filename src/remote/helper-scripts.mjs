// The scripts uploaded to a remote Orca environment. They carry the same query plan the local
// reader runs (`src/mc/query.mjs`) and speak one line protocol over a terminal:
//
//   request  (stdin)  MCREQ <base64 of a JSON request>
//   response (stdout) MC_RESP <id> <part> <parts> <base64 chunk of the JSON answer>
//
// A terminal is the only channel a plugin worker has to another Orca host: the worker runs on the
// local machine, while a remote workspace's Magic Context database lives on the host that runs the
// workspace. The helper opens that database read-only, computes the project identity from the
// remote workspace directory, runs the plan, and answers with rows — never the database file.
//
// Python is preferred because sqlite3 is part of its standard library on nearly every Linux host;
// Node with `node:sqlite` is the fallback.

import { SESSION_PAYLOAD_COLUMNS, queryBundle } from '../mc/query.mjs'

function queryPayload(queries) {
  return Buffer.from(JSON.stringify(queries), 'utf8').toString('base64')
}

function columnPayload(columns) {
  return Buffer.from(JSON.stringify(columns), 'utf8').toString('base64')
}

// The remote terminal keeps at most 256 KiB / 2000 lines of completed output; short lines made a
// 700 KiB answer 3963 lines and still overflowed the ring, so response chunks match the 2000-char
// upload chunks instead of wrapping every 180 characters.
const RESPONSE_CHUNK_SIZE = 2000

/** The Python helper: stdlib only, sqlite3 opened with mode=ro. */
export function pythonHelperSource(queries = queryBundle(), columns = SESSION_PAYLOAD_COLUMNS) {
  const queryB64 = queryPayload(queries)
  const columnB64 = columnPayload(columns)
  return `import sys, os, json, base64, math, re, sqlite3, hashlib, subprocess, urllib.parse, tempfile

QUERIES = json.loads(base64.b64decode('${queryB64}').decode('utf-8'))
SESSION_COLUMNS = json.loads(base64.b64decode('${columnB64}').decode('utf-8'))


def utf16_len(text):
    return len(text.encode('utf-16-le', 'surrogatepass')) // 2


def estimate_tokens(text):
    if not isinstance(text, str) or text == '':
        return 0
    return math.ceil(utf16_len(text) / 3.5)


def extract_block(text, tag):
    if not isinstance(text, str) or text == '':
        return None
    match = re.search(r'<' + re.escape(tag) + r'>[\\s\\S]*?</' + re.escape(tag) + r'>', text)
    return match.group(0) if match else None


def decode_bytes(value):
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode('utf-8', 'replace')
    if isinstance(value, str):
        return value
    return ''


def m0_tokens(m0, m1):
    text = decode_bytes(m0)
    if text == '':
        return None
    docs = extract_block(text, 'project-docs')
    profile = extract_block(text, 'user-profile')
    memories = extract_block(text, 'project-memory')
    history = extract_block(text, 'session-history')
    compartments = 0 if history is None else estimate_tokens(history)
    new_compartments = extract_block(decode_bytes(m1), 'new-compartments')
    if new_compartments is not None:
        compartments += estimate_tokens(new_compartments)
    return {
        'docs': 0 if docs is None else estimate_tokens(docs),
        'profile': 0 if profile is None else estimate_tokens(profile),
        'memories': 0 if memories is None else estimate_tokens(memories),
        'compartments': compartments,
        'facts': 0
    }


def json_value(value):
    if isinstance(value, (bytes, bytearray)):
        return base64.b64encode(bytes(value)).decode('ascii')
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


def project_identity(directory):
    path = os.path.abspath(os.path.expanduser(directory))
    root = None
    current = path
    while True:
        if os.path.exists(os.path.join(current, '.git')):
            root = current
            break
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent
    if root is not None:
        try:
            completed = subprocess.run(
                ['git', 'rev-list', '--max-parents=0', 'HEAD'],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=5,
                env=dict(os.environ, GIT_TERMINAL_PROMPT='0')
            )
            if completed.returncode == 0:
                roots = sorted(
                    line.strip().lower()
                    for line in completed.stdout.splitlines()
                    if re.fullmatch(r'[0-9a-fA-F]{40}', line.strip())
                )
                if roots:
                    return 'git:' + roots[0]
        except Exception:
            pass
    return 'dir:' + hashlib.md5(path.encode('utf-8')).hexdigest()[:12]


def read_text_file(path):
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            return {'exists': True, 'text': handle.read(), 'error': None}
    except FileNotFoundError:
        return {'exists': False, 'text': None, 'error': None}
    except Exception as error:
        return {'exists': True, 'text': None, 'error': str(error)}


def run_plan(conn, params):
    results = {}
    for qid, query in QUERIES.items():
        values = {}
        for name in query.get('paramNames', []):
            values[name] = params.get(name)
        try:
            cursor = conn.execute(query['sql'], values)
            columns = [item[0] for item in cursor.description] if cursor.description else []
            rows = []
            for row in cursor.fetchall():
                if qid == 'sessionRow':
                    data = {}
                    for index, column in enumerate(columns):
                        if column not in SESSION_COLUMNS:
                            continue
                        data[column] = json_value(row[index])
                    m0 = row[columns.index('cached_m0_bytes')] if 'cached_m0_bytes' in columns else None
                    m1 = row[columns.index('cached_m1_bytes')] if 'cached_m1_bytes' in columns else None
                    data['__m0Tokens'] = m0_tokens(m0, m1)
                    rows.append(data)
                else:
                    rows.append({columns[index]: json_value(row[index]) for index in range(len(columns))})
            results[qid] = {'rows': rows}
        except Exception as error:
            results[qid] = {'error': str(error)}
    return results


def handle(req):
    home = os.path.expanduser('~')
    db_path = req.get('dbPath') or os.path.join(home, '.local/share/cortexkit/magic-context/context.db')
    config_path = req.get('configPath') or os.path.join(home, '.config/cortexkit/magic-context.jsonc')
    version_path = req.get('versionPath') or os.path.join(
        home, '.pi/agent/npm/node_modules/@cortexkit/pi-magic-context/package.json'
    )
    files = {
        'config': read_text_file(config_path),
        'version': read_text_file(version_path),
        'tmpdir': tempfile.gettempdir()
    }
    params = dict(req.get('params') or {})
    workspace_path = req.get('workspacePath') or ''
    project_path = project_identity(workspace_path) if workspace_path else ''
    project_from = 'workspace' if workspace_path else None
    try:
        uri = 'file:' + urllib.parse.quote(db_path, safe='/') + '?mode=ro'
        conn = sqlite3.connect(uri, uri=True, timeout=3)
        conn.execute('pragma busy_timeout = 3000')
        conn.execute('pragma query_only = 1')
    except Exception as error:
        return {
            'ok': False,
            'dbPath': db_path,
            'error': str(error),
            'files': files,
            'projectPath': project_path or None,
            'projectFrom': project_from
        }
    try:
        if not project_path:
            probe_params = dict(params)
            probe_params['projectPath'] = ''
            probe = run_plan(conn, probe_params)
            binding_rows = probe.get('projectBinding', {}).get('rows', [])
            binding = binding_rows[0].get('project_path') if binding_rows else None
            if isinstance(binding, str) and binding:
                project_path = binding
                project_from = 'session'
        params['projectPath'] = project_path
        queries = run_plan(conn, params)
        rows = queries.get('sessionRow', {}).get('rows', [])
        candidates = [params.get('c0'), params.get('c1'), params.get('c2')]
        chosen = None
        for candidate in candidates:
            if not isinstance(candidate, str) or candidate == '':
                continue
            lower = candidate.lower()
            for row in rows:
                value = row.get('session_id')
                if isinstance(value, str) and value.lower() == lower:
                    chosen = row
                    break
            if chosen is not None:
                break
        harness = 'pi'
        if chosen is not None and isinstance(chosen.get('harness'), str) and chosen['harness']:
            harness = chosen['harness']
        catalog_path = os.path.join(os.path.dirname(db_path), 'model-context-limits-' + harness + '.json')
        files['catalog'] = read_text_file(catalog_path)
        return {
            'ok': True,
            'dbPath': db_path,
            'queries': queries,
            'projectPath': project_path or None,
            'projectFrom': project_from,
            'files': files
        }
    finally:
        try:
            conn.close()
        except Exception:
            pass


def emit(rid, obj):
    payload = base64.b64encode(
        json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    ).decode('ascii')
    chunks = [payload[i:i + ${RESPONSE_CHUNK_SIZE}] for i in range(0, len(payload), ${RESPONSE_CHUNK_SIZE})]
    if not chunks:
        chunks = ['']
    total = len(chunks)
    for index, chunk in enumerate(chunks, 1):
        sys.stdout.write('MC_RESP ' + str(rid) + ' ' + str(index) + ' ' + str(total) + ' ' + chunk + '\\n')
    sys.stdout.flush()


sys.stdout.write('MC_READY python\\n')
sys.stdout.flush()
for raw in sys.stdin:
    line = raw.strip()
    if not line or not line.startswith('MCREQ '):
        continue
    rid = '?'
    try:
        req = json.loads(base64.b64decode(line[6:].strip()).decode('utf-8'))
        rid = str(req.get('id', '?'))
        response = handle(req)
    except Exception as error:
        response = {'ok': False, 'error': str(error)}
    response['id'] = rid
    emit(rid, response)
`
}

/** The Node helper: needs a Node with `node:sqlite` (22.5+ with the flag, unflagged newer). */
export function nodeHelperSource(queries = queryBundle(), columns = SESSION_PAYLOAD_COLUMNS) {
  const queryB64 = queryPayload(queries)
  const columnB64 = columnPayload(columns)
  return `import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir, tmpdir as osTmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'

let DatabaseSync
try {
  ({ DatabaseSync } = await import('node:sqlite'))
} catch (error) {
  process.stdout.write('MC_HELPER_ERROR node:sqlite unavailable: ' + (error && error.message ? error.message : String(error)) + '\\n')
  process.exit(1)
}

const QUERIES = JSON.parse(Buffer.from('${queryB64}', 'base64').toString('utf8'))
const SESSION_COLUMNS = JSON.parse(Buffer.from('${columnB64}', 'base64').toString('utf8'))
const CHARS_PER_TOKEN = 3.5

function extractBlock(text, tag) {
  if (typeof text !== 'string' || text === '') return null
  const match = text.match(new RegExp('<' + tag + '>[\\\\s\\\\S]*?</' + tag + '>'))
  return match ? match[0] : null
}

function estimateTokens(text) {
  if (typeof text !== 'string' || text === '') return 0
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

function decodeBytes(bytes) {
  if (bytes instanceof Uint8Array) return Buffer.from(bytes).toString('utf8')
  return typeof bytes === 'string' ? bytes : ''
}

function m0BlockTokens(m0, m1) {
  const text = decodeBytes(m0)
  if (text === '') return null
  const docs = extractBlock(text, 'project-docs')
  const profile = extractBlock(text, 'user-profile')
  const memories = extractBlock(text, 'project-memory')
  const history = extractBlock(text, 'session-history')
  let compartments = history === null ? 0 : estimateTokens(history)
  const newCompartments = extractBlock(decodeBytes(m1), 'new-compartments')
  if (newCompartments !== null) compartments += estimateTokens(newCompartments)
  return {
    docs: docs === null ? 0 : estimateTokens(docs),
    profile: profile === null ? 0 : estimateTokens(profile),
    memories: memories === null ? 0 : estimateTokens(memories),
    compartments,
    facts: 0
  }
}

function jsonValue(value) {
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  if (typeof value === 'bigint') return Number(value)
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  return String(value)
}

function projectIdentity(directory) {
  const path = resolve(directory)
  let root = null
  let current = path
  for (;;) {
    if (existsSync(join(current, '.git'))) {
      root = current
      break
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  if (root !== null) {
    try {
      const result = spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
      })
      if (!result.error && result.status === 0) {
        const roots = String(result.stdout || '')
          .split(/\\r?\\n/)
          .map((line) => line.trim())
          .filter((line) => /^[0-9a-f]{40}$/i.test(line))
          .map((line) => line.toLowerCase())
          .sort()
        if (roots.length > 0) return 'git:' + roots[0]
      }
    } catch {
      // fall through to the directory hash
    }
  }
  return 'dir:' + createHash('md5').update(path, 'utf8').digest('hex').slice(0, 12)
}

function readTextFile(path) {
  try {
    return { exists: true, text: readFileSync(path, 'utf8'), error: null }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false, text: null, error: null }
    return { exists: true, text: null, error: error && error.message ? error.message : String(error) }
  }
}

function runPlan(db, params) {
  const results = {}
  for (const [qid, query] of Object.entries(QUERIES)) {
    const values = {}
    for (const name of query.paramNames || []) values[name] = params[name]
    try {
      const rows = db.prepare(query.sql).all(values)
      if (qid === 'sessionRow') {
        results[qid] = {
          rows: rows.map((row) => {
            const copy = {}
            for (const column of SESSION_COLUMNS) {
              if (!Object.prototype.hasOwnProperty.call(row, column)) continue
              copy[column] = jsonValue(row[column])
            }
            copy.__m0Tokens = m0BlockTokens(row.cached_m0_bytes, row.cached_m1_bytes)
            return copy
          })
        }
      } else {
        results[qid] = {
          rows: rows.map((row) => {
            const copy = {}
            for (const [key, value] of Object.entries(row)) copy[key] = jsonValue(value)
            return copy
          })
        }
      }
    } catch (error) {
      results[qid] = { error: error && error.message ? error.message : String(error) }
    }
  }
  return results
}

function handle(req) {
  const home = homedir()
  const dbPath = req.dbPath || join(home, '.local/share/cortexkit/magic-context/context.db')
  const configPath = req.configPath || join(home, '.config/cortexkit/magic-context.jsonc')
  const versionPath = req.versionPath || join(home, '.pi/agent/npm/node_modules/@cortexkit/pi-magic-context/package.json')
  const files = {
    config: readTextFile(configPath),
    version: readTextFile(versionPath),
    tmpdir: osTmpdir()
  }
  const params = { ...(req.params || {}) }
  const workspacePath = req.workspacePath || ''
  let projectPath = workspacePath ? projectIdentity(workspacePath) : ''
  let projectFrom = workspacePath ? 'workspace' : null
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('pragma busy_timeout = 3000')
    db.exec('pragma query_only = 1')
  } catch (error) {
    return {
      ok: false,
      dbPath,
      error: error && error.message ? error.message : String(error),
      files,
      projectPath: projectPath || null,
      projectFrom
    }
  }
  try {
    if (!projectPath) {
      const probeParams = { ...params, projectPath: '' }
      const probe = runPlan(db, probeParams)
      const bindingRow = probe.projectBinding && probe.projectBinding.rows ? probe.projectBinding.rows[0] : null
      const binding = bindingRow ? bindingRow.project_path : null
      if (typeof binding === 'string' && binding !== '') {
        projectPath = binding
        projectFrom = 'session'
      }
    }
    params.projectPath = projectPath
    const queries = runPlan(db, params)
    const rows = queries.sessionRow && queries.sessionRow.rows ? queries.sessionRow.rows : []
    const candidates = [params.c0, params.c1, params.c2]
    let chosen = null
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || candidate === '') continue
      const lower = candidate.toLowerCase()
      chosen = rows.find((row) => typeof row.session_id === 'string' && row.session_id.toLowerCase() === lower) || null
      if (chosen) break
    }
    let harness = 'pi'
    if (chosen && typeof chosen.harness === 'string' && chosen.harness !== '') harness = chosen.harness
    const catalogPath = join(dirname(dbPath), 'model-context-limits-' + harness + '.json')
    files.catalog = readTextFile(catalogPath)
    return {
      ok: true,
      dbPath,
      queries,
      projectPath: projectPath || null,
      projectFrom,
      files
    }
  } finally {
    try {
      db.close()
    } catch {
      // The helper is exiting or reusing the connection.
    }
  }
}

function emit(rid, obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64')
  const chunks = []
  for (let index = 0; index < payload.length; index += ${RESPONSE_CHUNK_SIZE}) chunks.push(payload.slice(index, index + ${RESPONSE_CHUNK_SIZE}))
  if (chunks.length === 0) chunks.push('')
  for (let index = 0; index < chunks.length; index += 1) {
    process.stdout.write('MC_RESP ' + rid + ' ' + (index + 1) + ' ' + chunks.length + ' ' + chunks[index] + '\\n')
  }
}

process.stdout.write('MC_READY node\\n')
const rl = createInterface({ input: process.stdin })
for await (const raw of rl) {
  const line = String(raw).trim()
  if (!line.startsWith('MCREQ ')) continue
  let rid = '?'
  let response
  try {
    const req = JSON.parse(Buffer.from(line.slice(6).trim(), 'base64').toString('utf8'))
    rid = String(req.id === undefined ? '?' : req.id)
    response = handle(req)
  } catch (error) {
    response = { ok: false, error: error && error.message ? error.message : String(error) }
  }
  response.id = rid
  emit(rid, response)
}
`
}

/** The helper source for one backend, as named by the probe (`python` or `node`). */
export function helperSource(backend, queries = queryBundle()) {
  return backend === 'node' ? nodeHelperSource(queries) : pythonHelperSource(queries)
}
