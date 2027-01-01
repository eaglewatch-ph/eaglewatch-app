// scripts/lib/catalog-query.mjs
//
// Read-only catalog access for the RLS guards, shaped like check-relation-grants.mjs: psql via
// `docker exec <supabase_db_*>` (local replay) or psql against DATABASE_URL (prod, weekly job), or a
// JSON file saved from execute_sql (--from-json, for a prod read through the MCP). No npm deps.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// Decides which container a bare `--docker` means. Pure so it is testable without docker. The shared
// e2e-ci stack (every worktree's project_id) is refused locally: it holds whatever branch last reset it, and
// the self-test runs ALTER/CREATE POLICY on it. In GitHub Actions it is the only stack and is allowed.
export const SHARED_STACK = 'supabase_db_e2e-ci'
// ONE check for both ways of naming a container (a bare --docker that picks one, and an explicit
// --docker=<name>): a hand-typed shared-stack name must not slip past the refusal the picker applies.
/** @param {string} name @param {Record<string, string | undefined>} [env] */
export function checkDockerContainer(name, env = process.env) {
  if (name === SHARED_STACK && env.GITHUB_ACTIONS !== 'true') {
    return { error: 'refusing the shared e2e-ci stack locally — pass --docker=<container> (your private stack, e.g. supabase_db_<project_id>)' }
  }
  return { name }
}
/** @param {string[]} names @param {Record<string, string | undefined>} [env] */
export function pickDockerContainer(names, env = process.env) {
  if (names.length !== 1) return { error: `--docker found ${names.length} supabase_db_* containers (${names.join(', ')}); pass --docker=<name>` }
  return checkDockerContainer(names[0], env)
}

/** @param {string[]} argv @param {Record<string, string | undefined>} [env] */
export function connectionFromArgv(argv, env = process.env) {
  // The LAST occurrence wins: npm appends `-- --docker=<name>` after the script's own bare `--docker`.
  const get = (name) => {
    const hit = argv.filter((a) => a === `--${name}` || a.startsWith(`--${name}=`)).pop()
    return hit === undefined ? undefined : hit.includes('=') ? hit.split('=').slice(1).join('=') : true
  }
  const json = get('from-json')
  if (json) return { kind: 'json', target: String(json) }
  const docker = get('docker')
  if (docker) {
    let pick
    if (docker !== true) pick = checkDockerContainer(docker, env)
    else {
      const names = execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' })
        .split('\n').filter((n) => /^supabase_db_/.test(n))
      pick = pickDockerContainer(names, env)
    }
    if (pick.error) {
      console.error(pick.error)
      process.exit(2)
    }
    return { kind: 'docker', target: pick.name }
  }
  const url = get('database-url') || (get('prod') ? process.env.DATABASE_URL : undefined)
  if (url && url !== true) return { kind: 'url', target: url }
  return { kind: 'none', target: null }
}

// Defence in depth for the prod arm (weekly job, a live database): only a local docker replay may run a script
// that writes. A url connection refuses any setup / write script outright, and its reads open BEGIN READ ONLY, so a
// self-test that ever leaked onto prod would be refused by the code AND by Postgres.
export function assertDockerForWrites(conn, what) {
  if (conn.kind !== 'docker') throw new Error(`${what} writes to the database; refused on a ${conn.kind} connection (local docker replay only)`)
}
export const beginStatement = (conn, setup = '') => (conn.kind === 'docker' && setup.trim() ? 'BEGIN;' : 'BEGIN READ ONLY;')

// Every psql call goes through here, and its errors never include the command line (do not rethrow execFileSync's own error).
// A url connection shows psql's text only for a failed script (exit 3, the server's own words) and otherwise only the server's
// FATAL line: client-side connection errors can quote their arguments. A docker replay is local, so its output is shown whole.
export function execPsql(command, args, sql, { url = false } = {}) {
  try {
    return execFileSync(command, args, { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 })
  } catch (e) {
    const out = `${e.stdout ?? ''}${e.stderr ?? ''}`.trim()
    const failed = `${command} failed (${e.code ?? e.signal ?? `exit ${e.status}`})`
    if (!url || e.status === 3) throw new Error(out || failed)
    throw new Error([failed, /FATAL:.*/.exec(out)?.[0]].filter(Boolean).join(': '))
  }
}

export function runScript(conn, sql, { write = false } = {}) {
  if (write) assertDockerForWrites(conn, 'runScript')
  const args = ['-qAt', '-v', 'ON_ERROR_STOP=1', '-f', '-']
  if (conn.kind === 'docker') return execPsql('docker', ['exec', '-i', conn.target, 'psql', '-U', 'postgres', '-d', 'postgres', ...args], sql)
  if (conn.kind === 'url') return execPsql('psql', [conn.target, ...args], sql, { url: true })
  throw new Error(`runScript: no live connection (${conn.kind})`)
}

// json_agg pretty-prints across lines, and setup statements (SELECT set_config …) print rows of their own,
// so the payload is delimited explicitly and everything outside the markers is ignored.
export const JSON_START = '<<<JSON'
export const JSON_END = 'JSON>>>'
export function extractDelimited(stdout) {
  const a = stdout.indexOf(JSON_START)
  const b = stdout.lastIndexOf(JSON_END)
  if (a === -1 || b === -1 || b < a) throw new Error(`catalog query printed no delimited result:\n${stdout.slice(0, 2000)}`)
  return stdout.slice(a + JSON_START.length, b).trim()
}
export const delimited = (selectSql) => `\\echo ${JSON_START}\n${selectSql};\n\\echo ${JSON_END}\n`

// Runs `sql` inside BEGIN … ROLLBACK after `setup`, returns the rows. With --from-json the file holds
// { "<key>": rows } and `key` picks the rows (the SQL is ignored).
export function queryJson(conn, sql, { setup = '', key } = {}) {
  if (conn.kind === 'json') {
    const data = JSON.parse(readFileSync(conn.target, 'utf8'))
    if (!key || !(key in data)) throw new Error(`--from-json file lacks "${key}"`)
    return data[key]
  }
  if (setup.trim()) assertDockerForWrites(conn, 'queryJson setup')
  const out = runScript(conn, `${beginStatement(conn, setup)}\n${setup}\n${delimited(`SELECT coalesce(json_agg(t), '[]'::json)::text FROM (${sql}) t`)}ROLLBACK;\n`)
  return JSON.parse(extractDelimited(out))
}
