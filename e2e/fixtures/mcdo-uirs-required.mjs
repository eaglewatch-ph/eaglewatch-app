// e2e/fixtures/mcdo-uirs-required.mjs
//
// Switch the McDonalds client's "UIRs required" ON with NO start date, as production has it (#202).
//
// Why a database session and not the API: the BEFORE trigger clients_uirs_required_since_guard
// (20270113100600_uir_required_switch.sql) stamps since = today on every insert or flag change with the flag ON and ignores a
// direct write of the date, so no PostgREST write can produce "ON, since NULL". The seed's past duty days would then not count
// as required. The one statement below runs in a psql session inside the LOCAL stack's db container with
// session_replication_role = replica (this session only, no table lock beyond the row), and only touches rows that are not
// already ON / NULL, so a re-run changes nothing.
//
// Local stacks only (127.0.0.1 / localhost), including the shared e2e-ci stack. A hosted / preview target keeps the switch OFF
// (the log line says so). Missing docker or container: logged, never fatal. The container is found by the stack's API port with
// a read-only `docker ps`: the Kong container publishing that port names the stack (supabase_kong_<stack>) and its db container is
// supabase_db_<stack>.
import { spawnSync } from 'node:child_process'
import { isLocalSupabaseUrl } from './local-url.mjs'

export const SKIP_HOSTED_MESSAGE = '[seed] McDonalds uirs_required stays OFF on a hosted / preview target (a trigger-bypassing write is local-only)'

export const SWITCH_ON_SQL = `set session_replication_role = replica;
with u as (
  update public.clients set uirs_required = true, uirs_required_since = null
   where name = 'McDonalds' and (uirs_required is distinct from true or uirs_required_since is not null)
  returning 1)
select count(*) from u;
`

/**
 * The db container of the local stack whose API (Kong) is published on the URL's port, from `docker ps --format '{{.Names}}\t{{.Ports}}'`
 * output. Null when no Kong container publishes that port, or when the stack has no db container in the list.
 * @param {string} apiUrl
 * @param {string} psOutput
 */
export function dbContainerForApiUrl(apiUrl, psOutput) {
  let port
  try { port = new URL(apiUrl).port } catch { return null }
  if (!port) return null
  const rows = psOutput.split('\n').map((l) => l.split('\t')).filter((r) => r.length >= 2)
  const kong = rows.find(([name, ports]) => /^supabase_kong_/.test(name) && new RegExp(`(^|[ ,])(0\\.0\\.0\\.0|127\\.0\\.0\\.1|\\[::\\]):${port}->`).test(ports))
  if (!kong) return null
  const db = `supabase_db_${kong[0].slice('supabase_kong_'.length)}`
  return rows.some(([name]) => name === db) ? db : null
}

/**
 * @param {string} apiUrl  the seed's Supabase URL
 * @param {{ log?: (m: string) => void, spawn?: typeof spawnSync }} [opts]
 * @returns {'skipped-hosted' | 'skipped-no-docker' | 'skipped-no-container' | 'failed' | 'done'}
 */
export function ensureMcdoUirsRequired(apiUrl, { log = console.log, spawn = spawnSync } = {}) {
  if (!isLocalSupabaseUrl(apiUrl)) { log(SKIP_HOSTED_MESSAGE); return 'skipped-hosted' }
  const ps = spawn('docker', ['ps', '--format', '{{.Names}}\t{{.Ports}}'], { encoding: 'utf8' })
  if (ps.error || ps.status !== 0) { log('[seed] McDonalds uirs_required not switched on: docker is not available'); return 'skipped-no-docker' }
  const container = dbContainerForApiUrl(apiUrl, String(ps.stdout ?? ''))
  if (!container) { log(`[seed] McDonalds uirs_required not switched on: no local db container serves ${apiUrl}`); return 'skipped-no-container' }
  const r = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-X', '-qtA', '-v', 'ON_ERROR_STOP=1', '-f', '-'], { input: SWITCH_ON_SQL, encoding: 'utf8' })
  if (r.error || r.status !== 0) { log(`[seed] McDonalds uirs_required not switched on: ${String(r.stderr ?? r.error?.message ?? '').trim().split('\n')[0]}`); return 'failed' }
  log(`[seed] McDonalds uirs_required ON, since NULL (${container}; rows changed: ${String(r.stdout ?? '').trim().split('\n').pop() || '?'})`)
  return 'done'
}
