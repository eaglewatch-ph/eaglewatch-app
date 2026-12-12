// Guards for scripts/race/option-lists-rename-race.mjs, kept free of any database or process state so they can be
// unit-tested (scripts/__tests__/option-lists-race-guard.test.ts). The script itself is the only caller.

// ── URL guard: local databases only ──────────────────────────────────────────
// libpq lets a URL (or the environment) point somewhere else than the hostname you can read: ?host=..., hostaddr,
// service, passfile, a comma-separated host list (first working one wins), a unix-socket path. Any of those
// would make a "localhost" URL write to another database, so they are refused rather than interpreted.
export const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]', '::1'];
export const REDIRECT_PARAMS = ['host', 'hostaddr', 'service', 'passfile'];
// The two ports of the shared e2e stack (project_id e2e-ci). A second layer only: the marker is the real gate.
export const SHARED_PORTS = ['55321', '55322'];
// Env vars that redirect libpq the same way; never inherited by any psql the script starts.
export const REDIRECT_ENV = ['PGHOST', 'PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE'];

export function checkDbUrl(raw, { allowShared = false } = {}) {
  let u;
  try { u = new URL(raw); } catch { return { ok: false, reason: 'not a valid URL' }; }
  if (u.protocol !== 'postgresql:' && u.protocol !== 'postgres:') return { ok: false, reason: 'must be a postgresql:// URL' };
  const redirect = [...u.searchParams.keys()].find((k) => REDIRECT_PARAMS.includes(k.toLowerCase()));
  if (redirect) return { ok: false, reason: `the "${redirect}" parameter can redirect libpq to another server` };
  // The authority is everything between // and the first / ? # (userinfo, host list, port list).
  const authority = raw.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0];
  if (authority.split('@').pop().includes(',')) return { ok: false, reason: 'comma-separated host lists are not allowed' };
  if (!LOCAL_HOSTS.includes(u.hostname)) return { ok: false, reason: `host "${u.hostname || '(none: unix socket)'}" is not 127.0.0.1 / localhost` };
  if (/[=]|:\/\//.test(decodeURIComponent(u.pathname))) return { ok: false, reason: 'the database name looks like a connection string' };
  if (!allowShared && SHARED_PORTS.includes(u.port)) return { ok: false, reason: `port ${u.port} is the SHARED local stack; use an isolated one (or pass --i-know-this-is-shared)` };
  return { ok: true };
}

// ── isolated-stack marker (the PRIMARY gate) ─────────────────────────────────
// A database may be written to only if it carries public._race_isolated, a one-row table that the operator put
// there on purpose with `--mark-isolated=<project_id>`. Neither the URL nor the server's address can tell which
// stack you are on (the shared e2e stack on a non-standard port looks identical, and every Docker-published
// stack reports a private container IP), so a positive opt-in stored IN the database is the only reliable gate.
// It is a table, not COMMENT ON DATABASE: on the local Supabase stack the `postgres` database is owned by
// supabase_admin, so the `postgres` role (the one this script connects as) cannot comment on it, but it owns
// schema public, where the script already creates and alters objects.
export const SHARED_PROJECT_IDS = ['e2e-ci'];
export const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
export const MARKER_EXISTS_SQL = "SELECT to_regclass('public._race_isolated') IS NOT NULL;";
export const MARKER_READ_SQL = 'SELECT project_id FROM public._race_isolated ORDER BY project_id;';
export const MARK_COMMAND = 'SUPABASE_DB_URL=<this stack\'s URL> node scripts/race/option-lists-rename-race.mjs --mark-isolated=<project_id>';

export function checkProjectId(id, { allowShared = false } = {}) {
  if (typeof id !== 'string' || !PROJECT_ID_RE.test(id)) return { ok: false, reason: `"${id ?? ''}" is not a valid project id (letters, digits, . _ -; the project_id of the isolated stack's supabase/config.toml)` };
  if (!allowShared && SHARED_PROJECT_IDS.includes(id.toLowerCase())) return { ok: false, reason: `"${id}" is the SHARED stack's project id; mark only an isolated stack (or pass --i-know-this-is-shared)` };
  return { ok: true };
}

// SQL that writes (or re-writes) the marker. The id is validated, then quoted.
export function markerSql(projectId) {
  const v = checkProjectId(projectId, { allowShared: true });
  if (!v.ok) throw new Error(v.reason);
  return `
    BEGIN;
    CREATE TABLE IF NOT EXISTS public._race_isolated (
      singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
      project_id text NOT NULL CHECK (project_id ~ '${PROJECT_ID_RE.source}'),
      marked_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE public._race_isolated ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON public._race_isolated FROM PUBLIC, anon, authenticated;
    INSERT INTO public._race_isolated (singleton, project_id) VALUES (true, '${projectId}')
      ON CONFLICT (singleton) DO UPDATE SET project_id = EXCLUDED.project_id, marked_at = now();
    COMMIT;
  `;
}

// Verdict on what the two marker queries returned: exists = 't' | 'f' (psql -At), projectIds = the rows.
export function evaluateMarker({ exists, projectIds }) {
  if (exists !== 't') {
    return {
      ok: false,
      reason: 'this database carries no isolated-stack marker (public._race_isolated does not exist; `supabase db reset` removes it). '
        + `If this really is your ISOLATED stack, mark it once with: ${MARK_COMMAND}`,
    };
  }
  if (projectIds.length !== 1) {
    return { ok: false, reason: `expected exactly one isolated-stack marker row, found ${projectIds.length}. Re-mark with: ${MARK_COMMAND}` };
  }
  const projectId = projectIds[0];
  const v = checkProjectId(projectId);
  if (!v.ok) return { ok: false, reason: `the isolated-stack marker is not usable: ${v.reason}` };
  return { ok: true, projectId };
}

// ── fail-fast plan loop ──────────────────────────────────────────────────────
// runOne(scenario) -> { recorded: boolean (a PASS/FAIL line was produced), cleanupOk: boolean }.
// A failed per-scenario cleanup leaves stale fixtures, so the next scenario would run on poisoned state: stop.
/**
 * @param {{ id: string }[]} plan
 * @param {(s: any) => Promise<{ recorded: boolean, cleanupOk: boolean }>} runOne
 * @param {{ interrupted?: () => boolean }} [opts]
 */
export async function runPlan(plan, runOne, { interrupted = () => false } = {}) {
  let ran = 0;
  let aborted = null;
  for (const s of plan) {
    if (interrupted()) { aborted = 'interrupted'; break; }
    const r = await runOne(s);
    if (r.recorded) ran++;
    if (!r.cleanupOk) { aborted = 'cleanup'; break; }
  }
  return { ran, total: plan.length, aborted };
}

// null when the run was complete; otherwise the line that says how far it got.
export function describeRun({ ran, total, aborted }) {
  if (aborted === 'cleanup') return `ran ${ran} of ${total} (aborted after cleanup failure)`;
  if (aborted === 'interrupted') return `ran ${ran} of ${total} (interrupted)`;
  if (ran !== total) return `ran ${ran} of ${total}`;
  return null;
}

// ── SIGINT / SIGTERM ─────────────────────────────────────────────────────────
// First signal: kill the children, then a best-effort, time-bounded fixture cleanup, then exit 130. A second signal
// exits at once. shouldCleanup() is false until the guards have passed: a signal that lands before the target
// database is proven isolated must never send it a DELETE.
export const INTERRUPT_EXIT_CODE = 130;
/**
 * @param {{ kill: () => void, cleanup: (timeoutMs: number) => Promise<unknown>, shouldCleanup?: () => boolean,
 *           timeoutMs?: number, exit?: (code: number) => void, log?: (msg: string) => void }} o
 */
export function createInterruptHandler({ kill, cleanup, shouldCleanup = () => true, timeoutMs = 8000, exit = (c) => process.exit(c), log = (m) => console.error(m) }) {
  let signals = 0;
  let interrupted = false;
  async function onSignal(sig) {
    signals++;
    if (signals > 1) {
      log(`${sig} again: exiting without waiting for the cleanup`);
      exit(INTERRUPT_EXIT_CODE);
      return;
    }
    interrupted = true;
    log(`${sig}: stopping the sessions and removing the Race fixtures (up to ${Math.round(timeoutMs / 1000)} s; signal again to skip)`);
    try { kill(); } catch { /* already gone */ }
    if (shouldCleanup()) {
      let timer;
      const timeout = new Promise((r) => { timer = setTimeout(() => r('timed out'), timeoutMs); });
      const attempt = Promise.resolve().then(() => cleanup(timeoutMs)).then(() => 'done', (e) => `failed: ${e?.message ?? e}`);
      const outcome = await Promise.race([attempt, timeout]);
      clearTimeout(timer);
      log(outcome === 'done' ? 'fixture cleanup done' : `fixture cleanup ${outcome}: the next run's pre-run cleanup will remove any leftovers`);
    }
    exit(INTERRUPT_EXIT_CODE);
  }
  return { onSignal, get interrupted() { return interrupted; } };
}
