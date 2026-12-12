// Production smoke reconciler: the decision logic behind .github/workflows/prod-smoke.yml.
//
// Why it exists: an agent session ends at merge, long before Vercel finishes deploying, so nobody was left to smoke
// production. A GitHub Actions run does it instead, and it RECONCILES rather than reacts: every run (a Vercel
// deployment_status event, the daily schedule, or a manual dispatch) re-reads what production actually serves and
// what GitHub knows about recent Production deployments, then reports whatever has not been reported yet. A lost or
// delayed event therefore loses nothing; the next run catches up.
//
// Hard rules baked in here: GET-only and cookie-less (the health check is the vendored scripts/pipeline/smoke.mjs,
// the identity read below sends no cookie/authorization), the event payload never decides an outcome and its URLs are
// never fetched (the deployment is re-read from the GitHub API), results are append-only comments (never edited), and
// a rollback is only ever RECOMMENDED in text, never run.
//
// This module is I/O-free: every side effect (gh, fetch, the smoke spawn, sleep, the clock) is injected, so the tests
// never touch a network. scripts/prod-smoke-report.mjs is the shell that wires the real ones.

import { SMOKE_BYPASS_HEADER_RE } from '../pipeline/lib/config.mjs';

export const SENTRY_ORG = 'drmed';
export const SENTRY_ENVIRONMENT = 'vercel-production';
export const BOT_AUTHOR = 'github-actions[bot]';
export const VERCEL_BOT = 'vercel[bot]';

// 'backend-down' (issue 2055): the live deployment's only failing check is /api/public/health answering 503 because Supabase
// (db and/or auth) is down at every check. It says nothing about this deployment's code, so it is NOT red (see decideOutcome).
export const OUTCOMES = Object.freeze(['passed', 'failed', 'superseded', 'not-live', 'build-failed', 'unverified', 'untrusted', 'backend-down']);
export const RED_OUTCOMES = Object.freeze(['failed', 'not-live', 'build-failed', 'untrusted']);
export const GREEN_OUTCOMES = Object.freeze(['passed', 'superseded', 'unverified']);
export const isRed = (outcome) => RED_OUTCOMES.includes(outcome) || outcome === 'crashed';

export const IDENTITY_HEADERS = Object.freeze({ 'user-agent': 'claude-pipeline-smoke/1', 'cache-control': 'no-cache' });
export const IDENTITY_TIMEOUT_MS = 15_000;
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const REPORT_WINDOW_MS = 48 * 3600 * 1000;
export const ALERT_LABEL = 'prod-smoke-failed'; // the issue label the flag/clear jobs use; the clear job only runs while one is open
export const BACKEND_DOWN_LABEL = 'prod-smoke-backend-down'; // the issue label for "production reported Supabase down on N scheduled runs in a row" (issues 2178 / 2180); the clear-backend-down job only runs while one is open
export const BLIND_LABEL = 'prod-smoke-blind'; // the issue label for "production could not be checked for N runs"; the clear-blind job only runs while one is open
export const MAX_REPORTS_PER_RUN = 5; // a backlog is posted over several runs, newest first, never as a flood
export const RATE_LIMIT_BUDGET_MS = 5 * 60 * 1000; // total back-off spent on an HTTP 429 before the run says "could not check"
export const RATE_LIMIT_MIN_WAIT_MS = 30_000;
export const RATE_LIMIT_MAX_WAIT_MS = 120_000;
export const DEPLOYMENT_PAGE_SIZE = 20;
export const MAX_DEPLOYMENT_PAGES = 10; // hard cap on the reconciliation listing (one statuses call per deployment)
export const LIVE_GRACE_MS = 10 * 60 * 1000; // how long a fresh deployment may take to become the live alias
// How long after its OWN commit's committer date a deployment may be recorded and still count as an automatic build, for the
// "the live commit descends from this one" exception (a racing pair, PR 1689 / 1683 / 1638). Measured on GitHub's records of
// the newest 100 Production deployments: all have the same creator (vercel[bot]), task (deploy), payload ({}) and a null
// description, so no field says "this is a redeploy", and no sha repeats. Commit-to-deployment gap on the newest 40: min 68 s,
// median 92 s, max 137 s; this is about twice the maximum. A deployment's success status carries the SAME timestamp as the
// deployment record (GitHub records it once Vercel's build is done), so deployment gaps and status times say nothing; the age
// of the deployment relative to its own commit does. 2 of the 100 deployments were recorded in the opposite order of their
// commits (commit gaps 5 s and 6 s, deployment gaps 5 s and 12 s): those are the pairs this exception exists for. An ancestor
// DELIBERATELY redeployed later (an operator restoring an earlier version whose build never took the alias) is recorded long
// after its own commit, so it is outside the rule and stays not-live. Known limit: a deliberate redeploy made within this
// window of that ancestor's own commit cannot be told apart from a race, and reads superseded.
export const AUTO_DEPLOY_MAX_MS = 5 * 60 * 1000;
export const EVENT_POLL_MS = 30_000;
export const RESAMPLE_MS = 30_000;
export const UNHEALTHY_RECHECK_MS = 60_000;
export const CANARY_CONFIRM_MS = 5_000; // the wait before the canary's confirming second probe
export const HEALTH_PATH = '/api/public/health';
// Backend-down retry: see decideOutcome. The window (REPORT_WINDOW_MS) minus the longest gap to the next scheduled run (the
// daily cron in prod-smoke.yml, 24 h) minus 2 h of slack for GitHub's cron drift. A deployment younger than this stays undecided.
export const SCHEDULE_INTERVAL_MS = 24 * 3600 * 1000;
export const SCHEDULE_SLACK_MS = 2 * 3600 * 1000;
export const BACKEND_DOWN_RETRY_MS = REPORT_WINDOW_MS - SCHEDULE_INTERVAL_MS - SCHEDULE_SLACK_MS;
export const MAX_IDENTITY_ATTEMPTS = 3;

const NON_TERMINAL = new Set(['queued', 'in_progress', 'pending']);
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const SHORT_SHA_RE = /^[0-9a-f]{7,40}$/;
const ID_RE = /^\d{1,18}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const sha7 = (sha) => String(sha).slice(0, 7);
const ms = (iso) => Date.parse(iso);

// ---------------------------------------------------------------------------------------------------------------------
// Build marker: <meta name="ewi-build" content="<sha|unknown>:<vercel host|unknown>">
// ---------------------------------------------------------------------------------------------------------------------

/** Returns { sha, host } (either may be null when the build said "unknown"), or null when there is no marker. */
export function parseBuildMarker(html) {
  const text = String(html ?? '');
  for (const tag of text.match(/<meta\b[^>]*>/gi) ?? []) {
    if (!/\bname\s*=\s*["']ewi-build["']/i.test(tag)) continue;
    const m = /\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i.exec(tag);
    if (!m) return null;
    const content = (m[1] ?? m[2]).trim();
    const i = content.indexOf(':');
    if (i < 0) return null;
    const rawSha = content.slice(0, i).toLowerCase();
    const rawHost = content.slice(i + 1).toLowerCase();
    return {
      sha: SHORT_SHA_RE.test(rawSha) ? rawSha : null,
      host: HOST_RE.test(rawHost) && rawHost !== 'unknown' ? rawHost : null,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Machine result line
// ---------------------------------------------------------------------------------------------------------------------

const MARKER_KEYS = ['sha', 'deployment', 'status', 'vercel', 'outcome', 'observed', 'run'];

function markerProblems(o) {
  const problems = [];
  if (!SHA_RE.test(String(o.sha))) problems.push('sha');
  for (const k of ['deployment', 'status', 'run']) if (!ID_RE.test(String(o[k]))) problems.push(k);
  if (!HOST_RE.test(String(o.vercel))) problems.push('vercel');
  if (!OUTCOMES.includes(o.outcome)) problems.push('outcome');
  if (!ISO_RE.test(String(o.observed)) || Number.isNaN(ms(String(o.observed)))) problems.push('observed');
  return problems;
}

export function formatResultMarker(o) {
  const problems = markerProblems(o ?? {});
  if (problems.length) throw new Error(`invalid prod-smoke result (${problems.join(', ')})`);
  return `<!-- prod-smoke-result v=1 ${MARKER_KEYS.map((k) => `${k}=${o[k]}`).join(' ')} -->`;
}

/**
 * Strict: a marker with an unknown/duplicate/missing key or a bad value is skipped, never partially read.
 * @returns {Array<Record<string, string>>}
 */
export function parseResultMarkers(commentBody) {
  const out = [];
  const re = /<!-- prod-smoke-result v=1 ([^<>]*?) -->/g;
  for (const m of String(commentBody ?? '').matchAll(re)) {
    const parts = m[1].split(' ');
    const o = {};
    let bad = false;
    for (const part of parts) {
      const eq = part.indexOf('=');
      const key = eq < 0 ? '' : part.slice(0, eq);
      if (!MARKER_KEYS.includes(key) || key in o) { bad = true; break; }
      o[key] = part.slice(eq + 1);
    }
    if (bad || MARKER_KEYS.some((k) => !(k in o)) || markerProblems(o).length) continue;
    out.push(o);
  }
  return out;
}

/** Markers from issue comments, trusting only github-actions[bot]; and only for `sha` when one is given. */
export function resultsFromComments(comments, sha) {
  const out = [];
  for (const c of comments ?? []) {
    if (c?.user?.login !== BOT_AUTHOR) continue;
    for (const r of parseResultMarkers(c.body)) if (!sha || r.sha === sha) out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Baseline marker: <!-- prod-smoke-baseline v=1 deployment=<id> created=<ISO-Z> run=<runId> -->
// A baseline run (no earlier result in the window) reports only the newest deployment and writes this line on every
// comment it posts, so that later runs know where the first run drew the line: deployments created BEFORE `created`
// were skipped on purpose and stay skipped. The line is pinned to the baseline DEPLOYMENT, not to the oldest result
// observed: reports the cap deferred are older than the posted ones but newer than the baseline, and must still go out.
// ---------------------------------------------------------------------------------------------------------------------

const BASELINE_KEYS = ['deployment', 'created', 'run'];

function baselineProblems(o) {
  const problems = [];
  for (const k of ['deployment', 'run']) if (!ID_RE.test(String(o[k]))) problems.push(k);
  if (!ISO_RE.test(String(o.created)) || Number.isNaN(ms(String(o.created)))) problems.push('created');
  return problems;
}

export function formatBaselineMarker(o) {
  const problems = baselineProblems(o ?? {});
  if (problems.length) throw new Error(`invalid prod-smoke baseline (${problems.join(', ')})`);
  return `<!-- prod-smoke-baseline v=1 ${BASELINE_KEYS.map((k) => `${k}=${o[k]}`).join(' ')} -->`;
}

/** Strict, like parseResultMarkers: an unknown/duplicate/missing key or a bad value skips the marker. */
export function parseBaselineMarkers(commentBody) {
  const out = [];
  const re = /<!-- prod-smoke-baseline v=1 ([^<>]*?) -->/g;
  for (const m of String(commentBody ?? '').matchAll(re)) {
    const o = {};
    let bad = false;
    for (const part of m[1].split(' ')) {
      const eq = part.indexOf('=');
      const key = eq < 0 ? '' : part.slice(0, eq);
      if (!BASELINE_KEYS.includes(key) || key in o) { bad = true; break; }
      o[key] = part.slice(eq + 1);
    }
    if (bad || BASELINE_KEYS.some((k) => !(k in o)) || baselineProblems(o).length) continue;
    out.push(o);
  }
  return out;
}

/** Baseline markers from issue comments, github-actions[bot] only. */
export function baselinesFromComments(comments) {
  const out = [];
  for (const c of comments ?? []) {
    if (c?.user?.login !== BOT_AUTHOR) continue;
    out.push(...parseBaselineMarkers(c.body));
  }
  return out;
}

export const newestByObserved = (results) =>
  results.reduce((best, r) => (best === null || ms(r.observed) > ms(best.observed) ? r : best), null);

// ---------------------------------------------------------------------------------------------------------------------
// Live identity + health sampling
// ---------------------------------------------------------------------------------------------------------------------

async function readCapped(res) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < MAX_BODY_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES));
}

// Header values end up in a markdown table and a push notification, so only a plain token survives.
const sanitizeHeader = (v) => String(v ?? '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) || null;
const parseRetryAfter = (v) => (/^\d{1,6}$/.test(String(v ?? '').trim()) ? Number(String(v).trim()) : null);

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const IDENTITY_NO_BYPASS = Object.freeze({ headersFor: () => ({}), scrub: (s) => s });

/**
 * The firewall bypass plan for requests this repo makes itself (the identity read), mirroring scripts/pipeline/smoke.mjs so
 * both sides of one run agree. bypass: { header, value, origins } = smoke_bypass_header, PIPELINE_SMOKE_BYPASS_KEY,
 * smoke_bypass_origins. No header name or an empty (trimmed) value means no header at all. Otherwise the name must match
 * SMOKE_BYPASS_HEADER_RE and the value be printable ASCII without spaces (the errors never quote it), and
 * `headersFor(url)` adds the header only when the request URL's origin is exactly one of the origins and not loopback.
 * `scrub` blanks the value out of any text that could reach an output. Throws UsageError on an invalid configuration.
 */
export function planBypass(bypass) {
  const name = bypass?.header;
  const value = typeof bypass?.value === 'string' ? bypass.value.trim() : '';
  if (!name || !value) return IDENTITY_NO_BYPASS;
  if (typeof name !== 'string' || !SMOKE_BYPASS_HEADER_RE.test(name)) {
    throw new UsageError('smoke_bypass_header must be a lowercase header name matching /^x-[a-z0-9-]{1,60}$/');
  }
  if (!/^[\x21-\x7e]+$/.test(value)) throw new UsageError('PIPELINE_SMOKE_BYPASS_KEY must be printable ASCII without spaces');
  const origins = Array.isArray(bypass.origins) ? bypass.origins : [];
  return {
    headersFor: (u) => (LOOPBACK.has(u.hostname) || !origins.includes(u.origin) ? {} : { [name]: value }),
    scrub: (s) => (s === null || s === undefined ? s : String(s).split(value).join('[redacted]')),
  };
}

/**
 * The ONE identity read: GET <base>/login, no cookie, no authorization. Any HTTP answer returns
 * { sha, host, status, mitigated, retryAfter }: sha/host are null unless it was a 200 carrying the build marker,
 * `mitigated` is the sanitized x-vercel-mitigated header and `retryAfter` the integer-seconds retry-after (a 429's
 * evidence). No answer at all (network error, timeout) returns null. `bypass` (planBypass) adds the firewall bypass header
 * for the configured origins only; the value is scrubbed from everything returned.
 */
export async function readIdentity(base, { fetch: fetchFn = globalThis.fetch, bypass = IDENTITY_NO_BYPASS } = {}) {
  try {
    const url = `${String(base).replace(/\/+$/, '')}/login`;
    const res = await fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { ...IDENTITY_HEADERS, ...bypass.headersFor(new URL(url)) },
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    });
    const info = {
      status: res.status,
      mitigated: sanitizeHeader(bypass.scrub(res.headers?.get?.('x-vercel-mitigated'))),
      retryAfter: parseRetryAfter(res.headers?.get?.('retry-after')),
    };
    if (res.status !== 200) {
      await res.body?.cancel?.().catch(() => {});
      return { sha: null, host: null, ...info };
    }
    const marker = parseBuildMarker(await readCapped(res));
    return { sha: marker?.sha ?? null, host: marker?.host ?? null, ...info };
  } catch {
    return null;
  }
}

/**
 * Turns the vendored smoke.mjs exit code + stdout into { healthy, checks, bypassHeader }. 2 (usage) counts as unhealthy.
 * `bypassHeader` is smoke.mjs's own flag for "the firewall bypass header was sent on at least one request" (the value
 * itself is never in its output); anything but a real true, including an unreadable result, is false.
 */
export function parseSmokeResult({ code, stdout }) {
  let json = null;
  try { json = JSON.parse(stdout); } catch { /* reported below */ }
  const bypassHeader = json?.bypassHeader === true;
  if (code === 0 && json?.ok === true) return { healthy: true, checks: json.checks ?? [], bypassHeader };
  if (code === 1 && Array.isArray(json?.checks)) return { healthy: false, checks: json.checks, bypassHeader };
  const reason = code === 2 ? `smoke usage error: ${json?.message ?? 'unknown'}` : `smoke exited ${code} without a readable result`;
  return { healthy: false, checks: [{ path: '(smoke)', status: null, ok: false, reason, ms: 0, vercelId: null }], bypassHeader };
}

/**
 * One direct GET of <base>/api/public/health, for the body the vendored smoke.mjs never keeps (it reads bodies of 2xx answers
 * only). Same rules as the identity read: cookie-less, manual redirects, a timeout, the firewall bypass header for the
 * configured origins only. Returns { status, json } (json only for a 503 whose body parses, else null), or null when there
 * was no HTTP answer at all. The body only ever carries the fixed words 'ok' | 'fail' per check (see the route).
 */
export async function readHealthProbe(base, { fetch: fetchFn = globalThis.fetch, bypass = IDENTITY_NO_BYPASS } = {}) {
  try {
    const url = `${String(base).replace(/\/+$/, '')}${HEALTH_PATH}`;
    const res = await fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { ...IDENTITY_HEADERS, ...bypass.headersFor(new URL(url)) },
      signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
    });
    if (res.status !== 503) {
      await res.body?.cancel?.().catch(() => {});
      return { status: res.status, json: null };
    }
    let json = null;
    try { json = JSON.parse(await readCapped(res)); } catch { /* an unreadable body is not evidence */ }
    return { status: res.status, json };
  } catch {
    return null;
  }
}

export const SUPABASE_PROBE_TIMEOUT_MS = 10_000;
// A real table the anon role may not read (the one the deployment's own health check reads): Postgres itself refuses it with a
// 401/403 permission-denied, so any answer below 500 proves the database round trip; 5xx or a timeout means it is down. An unknown
// table is not enough: current PostgREST answers that 404 (PGRST205) from its schema cache without asking Postgres anything.
// Expected noise (item 41): this probe is anonymous, so PostgREST answers 42501 "permission denied for table payroll_batches"
// (UA `claude-pipeline-smoke/1`). That 42501 line in the logs is the probe working, not an outage; deploy and Sentry
// checks must exclude it.
export const SUPABASE_DB_PROBE_PATH = '/rest/v1/payroll_batches?select=id&limit=1';
const SUPABASE_PROBE_KEY_RE = /^[A-Za-z0-9._-]{16,4096}$/;

/** Pure. The probe's config, or null: an https origin with no credentials, path, query or fragment, and a plain token key. */
function parseSupabaseProbeConfig({ url, anonKey }) {
  const key = String(anonKey ?? '').trim();
  if (!SUPABASE_PROBE_KEY_RE.test(key)) return null;
  try {
    const u = new URL(String(url ?? '').trim());
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !/^\/?$/.test(u.pathname) || !u.hostname) return null;
    return { origin: u.origin, key };
  } catch {
    return null;
  }
}

/**
 * The independent check from the runner straight to the Supabase project (R1-B1): the deployment's own health body cannot
 * tell "Supabase is down" from its own broken backend config, so a component it reports down counts only when this says the
 * same. auth: GET <url>/auth/v1/health; db: GET <url>/rest/v1/payroll_batches?select=id&limit=1 (anon is denied, 401/403 = up). Both send only the PUBLIC anon key
 * (apikey + Authorization), never the firewall bypass header or any other secret. Down = network error, timeout, or status
 * >= 500; anything below 500 is up. Only the fixed names 'db' / 'auth' are probed and returned (no response text, never the key).
 * Returns { configured: false } when url / anonKey are missing or invalid (nothing is sent), else { configured: true, down: [names] }.
 * @param {string[]} names
 * @param {{ url?: string, anonKey?: string, fetch?: typeof fetch, timeoutMs?: number }} [opts]
 * @returns {Promise<{ configured: boolean, down?: string[] }>}
 */
export async function probeSupabase(names, { url, anonKey, fetch: fetchFn = globalThis.fetch, timeoutMs = SUPABASE_PROBE_TIMEOUT_MS } = {}) {
  const cfg = parseSupabaseProbeConfig({ url, anonKey });
  if (!cfg) return { configured: false };
  const targets = { auth: '/auth/v1/health', db: SUPABASE_DB_PROBE_PATH };
  const isDown = async (path) => {
    try {
      const res = await fetchFn(`${cfg.origin}${path}`, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': IDENTITY_HEADERS['user-agent'], apikey: cfg.key, authorization: `Bearer ${cfg.key}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      await res.body?.cancel?.().catch(() => {});
      return res.status >= 500;
    } catch {
      return true;
    }
  };
  const asked = ['db', 'auth'].filter((k) => (names ?? []).includes(k));
  const down = [];
  for (const k of asked) if (await isDown(targets[k])) down.push(k);
  return { configured: true, down };
}

/**
 * Pure. Is this unhealthy sample really "Supabase is down"? Only when ALL hold: something failed; every failing check is
 * the /api/public/health check answering 503; the probe (readHealthProbe) also answers 503; and its JSON body reports
 * checks.db or checks.auth as a string other than 'ok' (both must be strings). Every other check passed by construction.
 * Returns the names of the down checks (['db'], ['auth'] or ['db', 'auth']), or null: anything else stays 'failed'.
 */
export function classifyBackendDown(checks, probe) {
  const failing = (checks ?? []).filter((c) => !c.ok);
  if (failing.length === 0 || !failing.every((c) => c.path === HEALTH_PATH && c.status === 503)) return null;
  if (probe?.status !== 503) return null;
  const body = probe.json?.checks;
  if (typeof body?.db !== 'string' || typeof body?.auth !== 'string') return null;
  const down = ['db', 'auth'].filter((k) => body[k] !== 'ok');
  return down.length ? down : null;
}

/**
 * identity read A -> health smoke -> identity read B. A != B means the alias moved mid-sample: wait and resample (max
 * 3 attempts), still disagreeing -> live identity null. An unhealthy answer is rechecked once after 60 s (CDN
 * propagation) before it is believed.
 *
 * HTTP 429 (a rate limit or Vercel's firewall, from the runner's address) is NOT unhealthy, it is "could not check": a
 * sample where identity A or B or any health check answered 429 backs off clamp(Retry-After ?? 30, 30, 120) seconds and
 * resamples, within RATE_LIMIT_BUDGET_MS of elapsed time in total (sample time included). Still 429 when the budget is spent -> { rateLimited: true, live:
 * null, healthy: false, limitInfo } and the caller must decide nothing about production.
 * An unhealthy sample is also classified (classifyBackendDown) with one healthBody() probe per sample, and each component
 * it names down is confirmed by supabaseProbe(names) (the direct check, probeSupabase): the result carries `backendDown`
 * (the down names) only when BOTH the first and the rechecked sample were Supabase-down AND the probe confirmed EVERY name
 * the health body claimed. A claimed component the direct probe does not confirm is a deployment-side problem (stays unhealthy,
 * with `backendNote` { kind: 'supabase-up', names: the unconfirmed ones, confirmed?: the confirmed-down ones }); an absent / unconfigured / throwing probe fails closed the same way
 * (`backendNote` { kind: 'unconfigured', names }).
 * CANARY (issue 2125): backend-down is silent, so a wrong probe URL (mistyped, stale, a paused project) that "confirms" every health-body
 * claim would hide a real deployment break. So the FIRST healthy sample of a run also calls supabaseProbe(['db', 'auth']): anything
 * down while the deployment's own health answered 200 (or a probe that throws) is CONFIRMED before it is believed (R1-F1): healthBody() is
 * re-read, and a 503 there means Supabase really is going down (nothing is latched, the next healthy sample asks again); a health that is
 * still up gets one more probe after CANARY_CONFIRM_MS, and only a second down answer (or throw) means the probe is misconfigured. From then on the probe
 * counts as unconfigured for the rest of the run (an unhealthy sample fails closed, never backend-down) and every returned sample carries
 * `probeMisconfigured` (the names reported down). An unconfigured probe skips the canary silently. It never changes a sample's health.
 * deps: { identity(), health(), healthBody?() -> { status, json } | null, supabaseProbe?(names) -> { configured, down }, sleep(ms),
 * now() -> ms, probeState?: {} (the run's canary state, shared across calls so the canary runs once per run; defaults to a fresh one) }.
 * Without healthBody nothing is ever backend-down.
 * Returns { live: {sha, host} | null, healthy, checks, rateLimited, limitInfo?, backendDown?, backendNote?, probeMisconfigured? }.
 */
export async function sampleLive(deps) {
  const { identity, health, healthBody, supabaseProbe, sleep, now } = deps;
  const state = deps.probeState ?? {};
  let note = null;
  // The canary: once per run, on a healthy sample, and believed only after a confirmation (R1-F1). A probe that throws or times out counts as down
  // (fail closed, like the probe itself). A down answer is NOT latched at once: the health is re-read, and a 503 there means Supabase really is
  // going down (not a misconfigured probe): nothing is latched and the flag is cleared so a later healthy sample asks again. A health that is
  // still up gets one more probe after CANARY_CONFIRM_MS; only a second down answer (or throw) latches.
  const probeDown = async () => {
    try {
      const probed = await supabaseProbe(['db', 'auth']);
      if (!probed?.configured) return null; // no secrets (or invalid ones): nothing to verify, nothing to say
      return ['db', 'auth'].filter((k) => (Array.isArray(probed.down) ? probed.down : []).includes(k));
    } catch {
      return ['db', 'auth'];
    }
  };
  const canary = async () => {
    if (state.checked || typeof supabaseProbe !== 'function') return;
    state.checked = true;
    const first = await probeDown();
    if (!first?.length) return;
    let body = null;
    try {
      if (typeof healthBody === 'function') body = await healthBody();
    } catch { /* no re-read: fall through to the second probe */ }
    if (body?.status === 503) {
      state.checked = false;
      return;
    }
    await sleep(CANARY_CONFIRM_MS);
    const second = await probeDown();
    if (second?.length) state.misconfigured = second;
  };
  const finish = (sample) => (state.misconfigured ? { ...sample, probeMisconfigured: state.misconfigured } : sample);
  // The confirmed down names for this unhealthy sample, or null (and `note` says why when the health body claimed a component down).
  const classify = async (sample) => {
    if (typeof healthBody !== 'function') return null;
    let claimed;
    try {
      claimed = classifyBackendDown(sample.checks, await healthBody());
    } catch {
      return null;
    }
    if (!claimed) return null;
    // A probe the canary caught misconfigured is unconfigured for the rest of this run: it confirms nothing (fails closed).
    if (state.misconfigured) return null;
    let probed = { configured: false };
    try {
      if (typeof supabaseProbe === 'function') probed = (await supabaseProbe(claimed)) ?? probed;
    } catch { /* fail closed below */ }
    if (!probed.configured) {
      note = { kind: 'unconfigured', names: claimed };
      return null;
    }
    // Every claimed component must be confirmed (R2-B1): an unconfirmed one is a deployment-side failure that an outage elsewhere must not hide.
    const unconfirmed = claimed.filter((k) => !(probed.down ?? []).includes(k));
    if (unconfirmed.length > 0) {
      const confirmed = claimed.filter((k) => !unconfirmed.includes(k));
      note = confirmed.length > 0 ? { kind: 'supabase-up', names: unconfirmed, confirmed } : { kind: 'supabase-up', names: unconfirmed };
      return null;
    }
    return claimed;
  };
  const withNote = (sample) => (note && !sample.healthy && !sample.backendDown ? { ...sample, backendNote: note } : sample);
  const limitOf = (a, b, h) => {
    const id = [a, b].find((x) => x?.status === 429);
    if (!id && !h.checks.some((c) => c.status === 429)) return null;
    return { status: 429, mitigated: id?.mitigated ?? null, retryAfter: id?.retryAfter ?? null };
  };
  const stableSample = async () => {
    let last = null;
    for (let attempt = 1; attempt <= MAX_IDENTITY_ATTEMPTS; attempt++) {
      const a = await identity();
      const h = await health();
      const b = await identity();
      const limitInfo = limitOf(a, b, h);
      if (limitInfo) return { live: null, healthy: false, checks: h.checks, bypassHeader: h.bypassHeader, rateLimited: true, limitInfo };
      last = h;
      if ((a?.host ?? null) === (b?.host ?? null)) return { live: a?.host ? { sha: a.sha ?? null, host: a.host } : null, ...h, rateLimited: false };
      if (attempt < MAX_IDENTITY_ATTEMPTS) await sleep(RESAMPLE_MS);
    }
    return { live: null, ...last, rateLimited: false };
  };
  // The budget is ELAPSED time from the first sample (a health spawn can take minutes: counting only sleeps let ~11
  // samples outrun the job's timeout, which then wrote no outputs). `backoffSpent` is a floor so a clock that does not
  // advance still ends the loop.
  const start = now();
  let backoffSpent = 0;
  let rechecked = false;
  let firstDown = null;
  for (;;) {
    const sample = await stableSample();
    if (sample.rateLimited) {
      const wait = Math.min(Math.max((sample.limitInfo.retryAfter ?? 30) * 1000, RATE_LIMIT_MIN_WAIT_MS), RATE_LIMIT_MAX_WAIT_MS);
      if (Math.max(now() - start, backoffSpent) + wait > RATE_LIMIT_BUDGET_MS) return finish(sample);
      backoffSpent += wait;
      await sleep(wait);
      continue;
    }
    if (!sample.healthy && !rechecked) {
      rechecked = true;
      firstDown = await classify(sample);
      await sleep(UNHEALTHY_RECHECK_MS);
      continue;
    }
    if (!sample.healthy && firstDown) {
      const down = await classify(sample);
      if (down) return { ...sample, backendDown: ['db', 'auth'].filter((k) => firstDown.includes(k) || down.includes(k)) };
    }
    if (sample.healthy) await canary();
    return finish(withNote(sample));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Candidates (Production deployments as GitHub knows them)
// ---------------------------------------------------------------------------------------------------------------------

export function hostOfStatus(status) {
  for (const raw of [status?.environment_url, status?.target_url]) {
    if (!raw) continue;
    try {
      const h = new URL(raw).hostname.toLowerCase();
      if (HOST_RE.test(h)) return h;
    } catch { /* try the next one */ }
  }
  return null;
}

/**
 * One candidate from a raw deployment + its raw statuses (newest first). Only vercel[bot] deployments/statuses count.
 * A non-terminal newest status (the deploy is still running) -> null, it is reconciled later. `inactive` statuses
 * (GitHub marks an old deployment inactive once a newer one succeeds) are looked through to the success/failure under
 * them, so a replaced deployment still reads as what it was.
 */
export function buildCandidate(deployment, statuses) {
  if (deployment?.creator?.login !== VERCEL_BOT) return null;
  // The listings ask GitHub for environment=Production, but a deployment fetched by id (the deployment_status event) is not
  // filtered: a Preview build of a merge-queue ref (gh-readonly-queue/main/pr-<n>-<sha>) is never a production candidate.
  if (typeof deployment.environment === 'string' && deployment.environment !== 'Production') return null;
  if (String(deployment.ref ?? '').startsWith('gh-readonly-queue/')) return null;
  for (const s of statuses ?? []) {
    if (s?.creator?.login !== VERCEL_BOT) continue;
    if (NON_TERMINAL.has(s.state)) return null;
    if (!['success', 'failure', 'error'].includes(s.state)) continue;
    const host = hostOfStatus(s);
    if (!host || !SHA_RE.test(String(deployment.sha))) return null;
    return {
      id: String(deployment.id),
      sha: deployment.sha,
      createdAt: deployment.created_at,
      host,
      status: { id: String(s.id), state: s.state, createdAt: s.created_at },
    };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Outcome decision + report selection
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Pure. deployment: candidate; live: {sha, host} | null; healthy: bool; deploymentsByHost: Map|object host -> candidate;
 * now: ms; rateLimited: production answered 429 so it was not checked; isNewest: this is the newest candidate;
 * liveContainsDeployment: the live commit strictly descends from this deployment's commit (a GitHub compare of the two
 * says "ahead"; computed by the caller because it needs the network); backendDown: the unhealthy sample was Supabase being
 * down at every check (sampleLive's `backendDown`), not this deployment's code.
 * Returns an outcome, or null when it cannot be decided (yet).
 * Attribution is by HOST, never by sha: two deployments can share one sha (a redeploy) with different hosts.
 * Health belongs to the deployment that is LIVE: an unhealthy site never marks another deployment failed. With the live
 * host unknown, only the newest candidate is judged (it is the one that should be serving); the rest wait for a sample
 * that can tell them apart.
 * Superseded = another host is live and either its deployment was created after this one OR its commit contains this
 * one. The createdAt rule alone is not enough: GitHub can record deployments of two commits seconds apart in the
 * opposite order of the commits (PR 1689 / 1683: the ancestor's deployment was created last), and production then
 * correctly serves the descendant while the ancestor would read as never live. The commit rule is deliberately narrow: the
 * caller only sets liveContainsDeployment when ALL hold: the live host's own deployment is known; the live commit strictly
 * descends from this one; AND this deployment was recorded within AUTO_DEPLOY_MAX_MS of its own commit (an automatic build,
 * not a deliberate redeploy of an ancestor; see runReconcile).
 *
 * Backend-down (issue 2055): an unhealthy sample that was Supabase (db/auth) being down says nothing about this deployment's
 * code, so it is not 'failed'. It must not be locked in either: a result comment is append-only and the deployment would keep
 * "backend down" although a later run could judge it. So while a later run can still pick the candidate up it stays undecided
 * (null: no comment, no alert). A later run is guaranteed only while the candidate is inside the report window (selectReports
 * only opens a first result for a candidate created within REPORT_WINDOW_MS), and runs come at least daily (the cron in
 * prod-smoke.yml) plus one per deploy. So the rule is age: younger than BACKEND_DOWN_RETRY_MS = REPORT_WINDOW_MS - one daily
 * run interval - 2 h of cron slack (22 h) -> null, the next run (at most ~24 h later, still inside the window) judges it;
 * older -> the final 'backend-down' is recorded now, while this run can still post it, so the PR never ends with nothing.
 * If production recovers meanwhile, the live deployment's next health verdict ('passed') is posted by the existing
 * health-changed rule. A dispatched backfill of an older PR follows the same age rule.
 */
export function decideOutcome({ deployment, latestStatus, live, healthy, deploymentsByHost, now, rateLimited = false, isNewest = false, liveContainsDeployment = false, backendDown = false }) {
  const status = latestStatus ?? deployment.status;
  if (status.state === 'failure' || status.state === 'error') return 'build-failed';
  if (rateLimited) return null;
  const unhealthy = () => (!backendDown ? 'failed' : now - ms(deployment.createdAt) < BACKEND_DOWN_RETRY_MS ? null : 'backend-down');
  if (live?.host) {
    if (live.host === deployment.host) return healthy ? 'passed' : unhealthy();
    const byHost = deploymentsByHost instanceof Map ? deploymentsByHost : new Map(Object.entries(deploymentsByHost ?? {}));
    const other = byHost.get(live.host);
    if ((other && ms(other.createdAt) > ms(deployment.createdAt)) || liveContainsDeployment) return 'superseded';
    return now - ms(status.createdAt) < LIVE_GRACE_MS ? null : 'not-live';
  }
  if (!isNewest) return null;
  return healthy ? 'unverified' : unhealthy();
}

/**
 * Pure. Which decided candidates get a new (append-only) comment. items: [{ cand, outcome, existing, isLive,
 * presumedLive, isDispatch }] where `existing` are the parsed bot results already on that PR.
 *  - a candidate created in the last 48 hours with no result for its latest status id;
 *  - the live deployment when its newest result's outcome differs from the new one (health changed). `presumedLive` is
 *    the same rule for the newest candidate while the live host could not be read (a login outage): without it an
 *    earlier `passed` would stand on the PR through the whole outage;
 *  - a dispatched PR's deployments, whatever their age (backfill), unless that exact outcome is already recorded.
 * The (deployment, status, outcome) triple is never posted twice in a row: the health-changed rule compares against
 * the NEWEST result, so passed -> failed -> passed still records the recovery.
 */
export function selectReports(items, { now }) {
  return items.filter(({ cand, outcome, existing, isLive, presumedLive = false, isDispatch }) => {
    if (!outcome) return false;
    const mine = existing.filter((r) => r.deployment === cand.id);
    const sameStatus = mine.filter((r) => r.status === cand.status.id);
    // The live/newest-result rule comes first, also for a dispatched PR: an earlier result with the same outcome further
    // back in the history must not hide a recovery or a recurring failure (issue 1476).
    if (isDispatch) {
      if (isLive || presumedLive) {
        const newest = newestByObserved(mine);
        if (newest !== null && newest.outcome !== outcome) return true;
      }
      return !sameStatus.some((r) => r.outcome === outcome);
    }
    if (now - ms(cand.createdAt) <= REPORT_WINDOW_MS && sameStatus.length === 0) return true;
    if (isLive || presumedLive) {
      const newest = newestByObserved(mine);
      return newest !== null && newest.outcome !== outcome;
    }
    return false;
  });
}

/**
 * Pure. The most recent Production deployment, other than the live one, whose NEWEST health verdict (`passed` or
 * `failed` among `results`, by observed time; other outcomes say nothing about health) is `passed`, matched by
 * deployment host. A deployment that passed once and failed later is not a rollback target (issue 1477).
 * Returns its host or null.
 */
export function chooseRollbackTarget({ candidates, results, liveHost }) {
  const newestVerdict = new Map();
  for (const r of results) {
    if (r.outcome !== 'passed' && r.outcome !== 'failed') continue;
    const prev = newestVerdict.get(r.vercel);
    // A later entry wins a tie (or a missing time), so a verdict appended after the history is the newer one.
    if (!prev || !(ms(r.observed) < ms(prev.observed))) newestVerdict.set(r.vercel, r);
  }
  const passed = new Set([...newestVerdict].filter(([, r]) => r.outcome === 'passed').map(([host]) => host));
  const eligible = candidates
    .filter((c) => c.host !== liveHost && passed.has(c.host))
    .sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
  return eligible[0]?.host ?? null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------------------------------

const cell = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const sentryLinks = (sha) => ({
  release: `https://${SENTRY_ORG}.sentry.io/releases/${sha}/`,
  issues: `https://${SENTRY_ORG}.sentry.io/issues/?query=release%3A${sha}&environment=${SENTRY_ENVIRONMENT}`,
});

export function checksTable(checks) {
  const rows = (checks ?? []).map((c) => `| ${cell(c.path)} | ${cell(c.status ?? '-')} | ${c.ok ? 'yes' : 'NO'} | ${cell(c.reason ?? '')} | ${cell(c.ms ?? '')} |`);
  return ['| Path | Status | OK | Reason | ms |', '| --- | --- | --- | --- | --- |', ...rows].join('\n');
}

export function recommendation({ rollbackTarget, productionHost, notes }) {
  const lines = ['**Recommended (NOT run):**'];
  if (rollbackTarget) {
    lines.push(`- \`vercel rollback https://${rollbackTarget} --yes\``);
  } else {
    lines.push('- `vercel rollback <known-good-deployment-url> --yes` (no earlier deployment has a recorded passing smoke here: pick a deployment whose smoke passed)');
  }
  lines.push(`- Check what is live first: \`vercel inspect ${productionHost}\``);
  if (notes) lines.push(`- ${String(notes).trim()}`);
  return lines.join('\n');
}

const HEADLINES = {
  passed: 'passed: the live site is this deployment and healthy',
  failed: 'FAILED: production is unhealthy',
  superseded: 'superseded: a newer deployment is live',
  'not-live': 'NOT LIVE: this deployment never became the live site',
  'build-failed': 'BUILD FAILED: Vercel could not deploy this commit',
  unverified: 'unverified: the live deployment could not be identified',
  untrusted: 'UNTRUSTED: this commit is not in main history',
  'backend-down': 'BACKEND DOWN: Supabase was down at every check, so this deployment was not judged',
};

/** "Supabase (db) was down at every check" / "(db and auth)": the names come from the health body's fixed words. */
export const backendDownText = (names) => `Supabase (${(names?.length ? names : ['db', 'auth']).join(' and ')}) was down at every check`;

/** The canary's line (issue 2125). Fixed words only: never the URL or the key. */
export const probeMisconfiguredText = (names) =>
  `Supabase probe misconfigured: ${(names?.length ? names : ['db', 'auth']).join(' and ')} reported down while production health was 200 — check secrets NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY`;

export function backendNoteText(note) {
  const names = (note?.names?.length ? note.names : ['db', 'auth']).join(' and ');
  if (note?.kind === 'supabase-up' && note.confirmed?.length) {
    // Partial confirmation (R3-F1): do not say Supabase answers while a component is confirmed down.
    return `Supabase ${note.confirmed.join(' and ')} is down, but ${names} answers directly, so the deployment's own ${names} config also looks broken`;
  }
  return note?.kind === 'supabase-up'
    ? `Supabase answers directly: the deployment's own backend config looks broken (its health check reported ${names} down)`
    : `the GitHub secrets NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY are not set (or invalid), so a Supabase outage cannot be told apart from a broken deployment (its health check reported ${names} down)`;
}

export function renderComment({ outcome, cand, live, checks, runUrl, marker, baselineMarker = null, recommend, backendDown = null }) {
  const headline = outcome === 'backend-down' ? `BACKEND DOWN: ${backendDownText(backendDown)}, so this deployment was not judged` : HEADLINES[outcome] ?? outcome;
  const lines = [
    `### Production smoke ${headline}`,
    '',
    `- Deployment: \`${cand.host}\` (\`${sha7(cand.sha)}\`), Vercel status \`${cand.status.state}\``,
    `- Live now: ${live?.host ? `\`${live.host}\`${live.sha ? ` (\`${sha7(live.sha)}\`)` : ''}` : 'unknown (could not read the build marker)'}`,
    '',
    checksTable(checks),
    '',
    `Sentry: [release](${sentryLinks(cand.sha).release}) · [issues](${sentryLinks(cand.sha).issues})`,
    `Run: ${runUrl}`,
  ];
  if (recommend) lines.push('', recommend);
  lines.push('', marker);
  if (baselineMarker) lines.push(baselineMarker);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------------
// GitHub Actions outputs
// ---------------------------------------------------------------------------------------------------------------------

/** Formats the $GITHUB_OUTPUT text. `detail` is multi-line, so it goes through a heredoc delimiter it cannot contain. */
export function formatOutputs({ outcome, clear, inconclusive = false, alertOpen = true, blindOpen = false, backendDownOpen = false, probeMisconfigured = false, backendDown = false, rateLimited = false, summary, detail }, delimiter) {
  let d = delimiter;
  while (String(detail).includes(d)) d += '_';
  const one = String(summary).replace(/[\r\n]+/g, ' ').trim();
  return `outcome=${outcome}\nclear=${clear ? 'true' : 'false'}\ninconclusive=${inconclusive ? 'true' : 'false'}\nalert_open=${alertOpen ? 'true' : 'false'}\nblind_open=${blindOpen ? 'true' : 'false'}\nbackend_down_open=${backendDownOpen ? 'true' : 'false'}\nprobe_misconfigured=${probeMisconfigured ? 'true' : 'false'}\nsummary=${one}\ndetail<<${d}\n${detail}\n${d}\nbackend_down=${backendDown ? 'true' : 'false'}\nrate_limited=${rateLimited ? 'true' : 'false'}\n`;
}

// ---------------------------------------------------------------------------------------------------------------------
// The reconciliation run
// ---------------------------------------------------------------------------------------------------------------------

export class UsageError extends Error {}

/**
 * deps: {
 *   env, production ({url, rollback:{notes}}), gh, identity(), health(), sleep(ms), now() -> ms,
 *   gh: { listDeployments() -> { deployments, truncated }, getDeployment(id), listDeploymentsForSha(sha), listStatuses(id), compareStatus(sha),
 *         compareCommits(base, head) -> { status, baseCommitDate }: the compare status of base...head ('ahead' = head strictly
 *           descends from base) and the committer date (ISO) of the base commit, when the response carries one,
 *         commitPulls(sha), getPull(n), listIssueComments(n), listRecentResultComments(sinceIso), postComment(n, body),
 *         openAlertCount(label) (optional), openLabelCount(label) (optional; the blind and backend-down issue lookups) }
 * }
 * Returns { outcome, clear, summary, detail, reports: [...] } and posts the new result comments.
 */
export async function runReconcile(deps) {
  const { env, production, gh, sleep, now } = deps;
  const repo = env.GITHUB_REPOSITORY;
  if (!repo || !env.GH_TOKEN) throw new UsageError('GITHUB_REPOSITORY and GH_TOKEN are required');
  if (!production?.url) throw new UsageError('production.url is missing from .claude/pipeline.yml');
  const eventName = env.EVENT_NAME || 'workflow_dispatch';
  if (!['deployment_status', 'schedule', 'workflow_dispatch'].includes(eventName)) throw new UsageError(`unknown EVENT_NAME: ${eventName}`);
  const productionHost = new URL(production.url).hostname;
  const runId = String(env.GITHUB_RUN_ID || '0');
  const runUrl = `${env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/actions/runs/${runId}`;
  // One canary state for the whole run (the poll loop samples many times): the probe is checked once, and a verdict sticks (issue 2125).
  const probeState = {};
  const sample = () => sampleLive({ identity: deps.identity, health: deps.health, healthBody: deps.healthBody, supabaseProbe: deps.supabaseProbe, probeState, sleep, now });

  // 1. What production serves right now.
  let sampled = await sample();

  // 2. Candidates: recent Production deployments as GitHub records them (never the event payload's own URLs).
  const loadCandidate = async (dep) => buildCandidate(dep, await gh.listStatuses(dep.id));
  const byId = new Map();
  const listing = await gh.listDeployments();
  for (const dep of listing.deployments) {
    const c = await loadCandidate(dep);
    if (c) byId.set(c.id, c);
  }
  const addById = async (id) => {
    if (byId.has(String(id))) return byId.get(String(id));
    const c = await loadCandidate(await gh.getDeployment(id));
    if (c) byId.set(c.id, c);
    return c ?? null;
  };

  const dispatchIds = new Set();
  const dispatchPr = env.DISPATCH_PR ? String(env.DISPATCH_PR).trim() : '';
  if (dispatchPr) {
    if (!/^\d+$/.test(dispatchPr)) throw new UsageError('DISPATCH_PR must be a pull request number');
    const pull = await gh.getPull(dispatchPr);
    if (pull?.merged_at && pull.merge_commit_sha) {
      for (const dep of await gh.listDeploymentsForSha(pull.merge_commit_sha)) {
        const c = await loadCandidate(dep);
        if (c) { byId.set(c.id, c); dispatchIds.add(c.id); }
      }
    }
  }

  let eventCand = null;
  if (eventName === 'deployment_status' && env.EVENT_DEPLOYMENT_ID) eventCand = await addById(env.EVENT_DEPLOYMENT_ID);

  const hostsMap = () => new Map([...byId.values()].map((c) => [c.host, c]));

  // Is the live commit a strict descendant of this candidate's commit, with this candidate's deployment an automatic build of
  // its own commit? Both are required. Only asked in the narrow case where the createdAt rule says nothing and the answer can
  // change the outcome: another host is live, with a known, different sha, whose own deployment is in the listing. Anything
  // else means no compare call at all. One compare answers both questions: its status ('ahead') and the base commit's
  // committer date, which must be at most AUTO_DEPLOY_MAX_MS before this deployment's createdAt (and not after it: clock
  // skew, a missing or unparseable date is "no"). A deliberate redeploy of an ancestor comes later than that and stays
  // not-live; known limit: one made within AUTO_DEPLOY_MAX_MS of that ancestor's own commit reads superseded (see the
  // constant). Any error (or a missing compareCommits) is "no", which leaves the outcome exactly as it was.
  const ancestryCache = new Map();
  const liveDescendsFrom = async (cand, live) => {
    if (!live?.host || live.host === cand.host || !live.sha || live.sha === cand.sha) return false;
    const other = hostsMap().get(live.host);
    if (!other) return false; // the live deployment is not in the listing: nothing says these two were recorded together
    if (ms(other.createdAt) > ms(cand.createdAt)) return false; // already superseded by createdAt
    // the compare is cached per sha pair; the age is judged per candidate (two deployments can share a sha)
    const key = `${cand.sha}...${live.sha}`;
    if (!ancestryCache.has(key)) {
      try {
        const { status, baseCommitDate } = await gh.compareCommits(cand.sha, live.sha);
        ancestryCache.set(key, { status, baseCommitDate });
      } catch {
        ancestryCache.set(key, null);
      }
    }
    const compared = ancestryCache.get(key);
    if (compared?.status !== 'ahead') return false;
    const age = ms(cand.createdAt) - Date.parse(compared.baseCommitDate ?? '');
    return age >= 0 && age <= AUTO_DEPLOY_MAX_MS; // NaN (missing / unparseable date) fails both
  };

  // Baseline: no bot result anywhere in the report window means this is the first run (or the history is gone). Reporting
  // every recent deployment then would be a flood of comments for things nobody asked about, so only the newest one (plus
  // anything explicitly asked for) is considered.
  const recentComments = await gh.listRecentResultComments(new Date(now() - REPORT_WINDOW_MS).toISOString().replace(/\.\d{3}Z$/, 'Z'));
  const recentResults = resultsFromComments(recentComments);
  const baseline = recentResults.length === 0;
  // The run AFTER a baseline run is not a baseline run (its comment is a result now), so the line the baseline drew is
  // remembered in a marker: the newest one is the cutoff. Without one (none in the window) behaviour is as before.
  const baselineMarks = baselinesFromComments(recentComments);
  const cutoffIso = baselineMarks.reduce((best, b) => (best === null || ms(b.created) > ms(best) ? b.created : best), null);
  const cutoffMs = cutoffIso === null ? null : ms(cutoffIso);
  let beforeBaseline = 0;

  // 3. A fresh successful deployment: give the alias up to 10 minutes (from its status) to switch over.
  if (eventCand && eventCand.status.state === 'success') {
    for (;;) {
      const liveCand = sampled.live?.host ? hostsMap().get(sampled.live.host) : null;
      const arrived = sampled.live?.host === eventCand.host;
      const passedBy = (liveCand && ms(liveCand.createdAt) > ms(eventCand.createdAt)) || (!arrived && await liveDescendsFrom(eventCand, sampled.live));
      // a rate-limited sample says nothing about the alias: polling on cannot help (the back-off already ran)
      if (sampled.rateLimited || arrived || passedBy || now() - ms(eventCand.status.createdAt) >= LIVE_GRACE_MS) break;
      await sleep(EVENT_POLL_MS);
      sampled = await sample();
    }
  }

  // 4. Decide, then resolve trust / PR / existing results for the candidates that matter this run.
  const t = now();
  const candidates = [...byId.values()].sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
  const newestId = candidates[0]?.id;
  const deploymentsByHost = hostsMap();
  const pullCache = new Map();
  const resolvePr = async (sha) => {
    if (!pullCache.has(sha)) {
      const pulls = await gh.commitPulls(sha);
      const pr = (pulls ?? []).find((p) => p.merged_at && p.merge_commit_sha === sha) ?? null;
      pullCache.set(sha, pr ? { number: String(pr.number), existing: resultsFromComments(await gh.listIssueComments(pr.number), sha) } : null);
    }
    return pullCache.get(sha);
  };
  const trusted = async (sha) => {
    try {
      return ['ahead', 'identical'].includes(await gh.compareStatus(sha));
    } catch {
      return false;
    }
  };

  const items = [];
  for (const cand of candidates) {
    const isEvent = eventCand?.id === cand.id;
    const isDispatch = dispatchIds.has(cand.id);
    const isLive = sampled.live?.host === cand.host;
    const isNewest = cand.id === newestId;
    // The live host is unknown (e.g. /login answers 500, so the build marker cannot be read) and production WAS reached:
    // the newest candidate is the one that should be serving, so it is reported like the live one. Never when the sample
    // was rate-limited (nothing is known then), and `isLive` stays false: nothing else treats it as proven live.
    const presumedLive = isNewest && !sampled.live?.host && !sampled.rateLimited;
    // The newest deployment is the current state, never history: it stays in whatever its age (issue 1481), or a build
    // failure / never-live deployment would age out of the window and `clear` would close its alert with no recovery.
    if (!(isEvent || isDispatch || isLive || isNewest || t - ms(cand.createdAt) <= REPORT_WINDOW_MS)) continue;
    if (baseline && !(isEvent || isDispatch || isLive || isNewest)) continue;
    if (cutoffMs !== null && !(isEvent || isDispatch || isLive || presumedLive) && ms(cand.createdAt) < cutoffMs) { beforeBaseline++; continue; }
    const liveContainsDeployment = !sampled.rateLimited && await liveDescendsFrom(cand, sampled.live);
    let outcome = decideOutcome({ deployment: cand, latestStatus: cand.status, live: sampled.live, healthy: sampled.healthy, deploymentsByHost, now: t, rateLimited: sampled.rateLimited, isNewest, liveContainsDeployment, backendDown: Boolean(sampled.backendDown) });
    // An undecided outcome (backend-down inside the retry window) defers the health verdict, never the trust check: a live
    // deployment outside main history is still untrusted, whatever its own health body says (R1-B2).
    if (!outcome && !(isLive || presumedLive)) continue;
    const isTrusted = await trusted(cand.sha);
    if (!outcome && isTrusted) continue;
    let pr = null;
    if (isTrusted) pr = await resolvePr(cand.sha);
    else outcome = 'untrusted';
    items.push({ cand, outcome, pr, existing: pr?.existing ?? [], isLive, presumedLive, isDispatch, isEvent, isNewest });
  }

  // 5. Report what is new (PR comments); direct pushes and untrusted commits only reach the summary.
  // At most MAX_REPORTS_PER_RUN per run, most important first: the event's own deployment, a dispatched PR's, the live one,
  // then newest first. The rest wait for the next run (they are still unreported, so nothing is lost) and still count
  // toward the verdict below.
  const priority = (i) => (i.isEvent ? 0 : i.isDispatch ? 1 : i.isLive || i.presumedLive ? 2 : 3);
  const selected = selectReports(items.filter((i) => i.pr && i.outcome !== 'untrusted'), { now: t })
    .sort((a, b) => priority(a) - priority(b) || ms(b.cand.createdAt) - ms(a.cand.createdAt));
  const toPost = new Set(selected.slice(0, MAX_REPORTS_PER_RUN));
  const deferred = selected.slice(MAX_REPORTS_PER_RUN);
  const allResults = [...items.flatMap((i) => i.existing), ...recentResults];
  // Verdicts decided in this run are the newest of all: stamped with the run's time.
  const nowIso = new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const newResults = items.filter((i) => i.outcome === 'passed' || i.outcome === 'failed').map((i) => ({ vercel: i.cand.host, outcome: i.outcome, observed: nowIso }));
  const rollbackTarget = chooseRollbackTarget({ candidates, results: [...allResults, ...newResults], liveHost: sampled.live?.host ?? null });
  const recommend = recommendation({ rollbackTarget, productionHost, notes: production.rollback?.notes });

  // A baseline run stamps the deployment it drew the line at on every comment it posts (the newest candidate: the only one
  // a baseline run considers besides the forced ones).
  const baselineMarker = baseline && candidates[0]
    ? formatBaselineMarker({ deployment: candidates[0].id, created: new Date(ms(candidates[0].createdAt)).toISOString().replace(/\.\d{3}Z$/, 'Z'), run: runId })
    : null;
  const reports = [];
  for (const item of selected) {
    if (!toPost.has(item)) continue;
    const marker = formatResultMarker({
      sha: item.cand.sha, deployment: item.cand.id, status: item.cand.status.id, vercel: item.cand.host,
      outcome: item.outcome, observed: new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z'), run: runId,
    });
    const body = renderComment({
      outcome: item.outcome, cand: item.cand, live: sampled.live, checks: sampled.checks, runUrl, marker, baselineMarker, backendDown: sampled.backendDown,
      recommend: ['failed', 'not-live'].includes(item.outcome) ? recommend : null,
    });
    await gh.postComment(item.pr.number, body);
    reports.push({ outcome: item.outcome, host: item.cand.host, sha: item.cand.sha, pr: item.pr.number });
  }

  // 6. The run's verdict.
  const summaryOnly = items.filter((i) => !toPost.has(i) && (!i.pr || i.outcome === 'untrusted') && i.isNewest);
  // A red outcome that is still CURRENT stays red whether or not this run posted it (it may already have a comment):
  // red, and no newer deployment has passed since. Reporting is once; the alert lasts until the state changes.
  // "No newer deployment has passed" counts a pass recorded EARLIER too (matched to its candidate by deployment id, else
  // host): a rate-limited run decides no `passed` item, and without the recorded ones an old build failure would be
  // revived as current by a 429.
  const passedAt = [
    ...items.filter((o) => o.outcome === 'passed').map((o) => ms(o.cand.createdAt)),
    ...allResults.filter((r) => r.outcome === 'passed').map((r) => ms((byId.get(r.deployment) ?? deploymentsByHost.get(r.vercel))?.createdAt ?? '')).filter((n) => !Number.isNaN(n)),
  ];
  const unresolved = items.filter((i) => i.outcome !== 'untrusted' && isRed(i.outcome)
    && !passedAt.some((at) => at > ms(i.cand.createdAt)));
  // The verdict is the CURRENT state only (issue 1480): the unresolved failures, plus the newest deployment when it only
  // reaches the summary (untrusted, or no PR). A late event, a dispatched backfill or a newly posted report for a failure
  // that a newer passing deployment already resolved is still reported on its PR, but never turns the run red.
  const current = [...summaryOnly, ...unresolved];
  const named = current.find((i) => i.isEvent || i.isDispatch);
  // 'inconclusive' is a RUN outcome only (never a marker, never red): production could not be checked. A red outcome
  // that does not depend on production (a failed build) still wins.
  let outcome = 'passed';
  if (sampled.rateLimited) outcome = 'inconclusive';
  else if (!sampled.healthy) outcome = sampled.backendDown ? 'backend-down' : 'failed';
  // backend-down (Supabase down, not red) yields to a red outcome that does not depend on this sample, like passed does
  if (outcome === 'passed' || outcome === 'inconclusive' || outcome === 'backend-down') {
    const red = [named, ...current].find((i) => i && isRed(i.outcome));
    if (red) outcome = red.outcome;
  }
  const inconclusive = outcome === 'inconclusive';
  const clear = !sampled.rateLimited && sampled.healthy && !isRed(outcome);

  const liveText = sampled.live?.host ? `${sampled.live.host}${sampled.live.sha ? ` (${sha7(sampled.live.sha)})` : ''}` : 'unknown';
  const failing = sampled.checks.filter((c) => !c.ok).map((c) => `${c.path}: ${c.reason}`);
  const limit = sampled.limitInfo;
  // Backend down is shown prominently but is not red: it names which Supabase check was down and says the deployment was not judged.
  // The parenthesis follows the real state of this run: a red outcome is red whatever the backend did, and a deployment at the end of its retry
  // window has its final backend-down result decided: the wording says THIS run recorded it only when this run actually posted
  // that report (a later daily run, a direct push with no PR, or an item deferred by the report cap posts nothing).
  const finalDecided = items.some((i) => i.outcome === 'backend-down');
  const finalPosted = reports.some((r) => r.outcome === 'backend-down');
  const backendTail = isRed(outcome)
    ? ' (this run is red for another reason: the result below does not depend on the Supabase outage)'
    : finalPosted
      ? ' (not a red result: no rollback recommendation; the retry window is over, so this run recorded the final backend-down result for it)'
      : finalDecided
        ? ' (not a red result: no rollback recommendation; the retry window is over and the final backend-down result stands)'
        : ' (not a red result: no alert, no rollback recommendation; a later run judges it)';
  const backendLine = sampled.backendDown ? `BACKEND DOWN: ${backendDownText(sampled.backendDown)}, so the live deployment was not judged${backendTail}` : null;
  // The health body claimed Supabase down but the direct probe did not confirm it (or could not run): a deployment-side problem, failed.
  const noteLine = sampled.backendNote ? backendNoteText(sampled.backendNote) : null;
  // The canary found the direct probe wrong (it said down while production health was 200): loud, never changes the outcome (issue 2125).
  const probeMisconfigured = Boolean(probeState.misconfigured);
  const probeLine = probeMisconfigured ? probeMisconfiguredText(probeState.misconfigured) : null;
  const summaryHead = sampled.rateLimited
    ? `Production smoke ${outcome}: production could not be checked (HTTP 429)${probeLine ? `; ${probeLine}` : ''}`
    : `Production smoke ${outcome}: ${backendLine ? `${backendLine}; ` : ''}${noteLine ? `${noteLine}; ` : ''}${probeLine ? `${probeLine}; ` : ''}live ${liveText}${failing.length ? `, failing ${failing.join('; ')}` : ''}`;
  const summary = `${summaryHead}${reports.length ? `, ${reports.length} new result(s)` : ''}${deferred.length ? `, ${deferred.length} deferred` : ''}${listing.truncated ? `, deployment list truncated at ${MAX_DEPLOYMENT_PAGES} pages` : ''}`;
  // Whether smoke.mjs attached the firewall bypass header (its `bypassHeader` flag). The key itself is only ever tested for
  // emptiness here, never printed, and never put in the result.
  const bypassHeader = sampled.bypassHeader === true;
  const keySet = String(env.PIPELINE_SMOKE_BYPASS_KEY ?? '').trim() !== '';
  const bypassLine = bypassHeader
    ? 'Firewall bypass header: sent'
    : `Firewall bypass header: not sent (${keySet ? 'smoke_bypass_header / smoke_bypass_origins in .claude/pipeline.yml do not cover this origin' : 'SMOKE_BYPASS_KEY not set'})`;
  const productionLines = sampled.rateLimited
    ? [
      ...(probeLine ? [`**${probeLine}**`] : []), // the canary can latch on an earlier healthy sample of the same run
      'Production could not be checked (HTTP 429).',
      `Limit info: x-vercel-mitigated: ${limit?.mitigated ?? 'not set'}, retry-after: ${limit?.retryAfter ?? 'not set'}`,
      `${reports.length ? 'Only results that do not depend on production (build failures) were reported' : 'Nothing was reported'}; production was NOT verified. If x-vercel-mitigated is set, Vercel's firewall/bot protection blocked the runner: the owner decides a bypass rule.`,
      ...(bypassHeader ? ['Production still answered HTTP 429 although the bypass header was sent: check that the Vercel Firewall bypass rule exists, matches the header name and the SMOKE_BYPASS_KEY secret value, and covers this host.'] : []),
    ]
    : [...(backendLine ? [`**${backendLine}**`] : []), ...(noteLine ? [`**${noteLine}**`] : []), ...(probeLine ? [`**${probeLine}**`] : []), `Live now: ${liveText} - ${sampled.healthy ? 'healthy' : 'UNHEALTHY'}`];
  const detail = [
    `**Production smoke: ${outcome}** (${eventName}, [run ${runId}](${runUrl}))`,
    '',
    ...productionLines,
    bypassLine,
    '',
    checksTable(sampled.checks),
    '',
    ...(listing.truncated ? [`WARNING: the deployment list hit the ${MAX_DEPLOYMENT_PAGES}-page cap inside the ${REPORT_WINDOW_MS / 3_600_000}-hour window, so older deployments were not reconsidered.`, ''] : []),
    ...(baseline ? ['Baseline: no earlier results, reporting only the newest deployment.', ''] : []),
    ...(beforeBaseline ? [`${beforeBaseline} deployments older than the baseline (${cutoffIso}) skipped.`, ''] : []),
    reports.length ? `New results:\n${reports.map((r) => `- PR #${r.pr} ${r.host} (${sha7(r.sha)}): ${r.outcome}`).join('\n')}` : 'No new results to report.',
    ...(deferred.length ? ['', `Deferred to the next run (cap of ${MAX_REPORTS_PER_RUN} per run):\n${deferred.map((i) => `- PR #${i.pr.number} ${i.cand.host} (${sha7(i.cand.sha)}): ${i.outcome}`).join('\n')}`] : []),
    ...(unresolved.length ? ['', `Unresolved (already reported or summary only):\n${unresolved.map((i) => `- ${i.cand.host} (${sha7(i.cand.sha)}): ${i.outcome}`).join('\n')}`] : []),
    ...(summaryOnly.length ? ['', `Summary only (no PR comment):\n${summaryOnly.map((i) => `- ${i.cand.host} (${sha7(i.cand.sha)}): ${i.outcome}${i.outcome === 'untrusted' ? ' - commit is not in main history' : ' - no merged PR (direct push)'}`).join('\n')}`] : []),
    ...(isRed(outcome) && ['failed', 'not-live'].includes(outcome) ? ['', recommend] : []),
  ].join('\n');

  // Is there an alert issue for the `clear` job to close? Only asked on a clear run (any other run never clears). Every
  // failure to find out answers true: running `clear` for nothing costs a minute, skipping it would leave a stale alert open.
  let alertOpen = true;
  if (clear && typeof gh.openAlertCount === 'function') {
    try {
      alertOpen = (await gh.openAlertCount(ALERT_LABEL)) > 0;
    } catch (err) {
      console.error('[prod-smoke] open-alert lookup failed', { error: err });
    }
  }

  // Is there a "production could not be checked" issue for the clear-blind job to close? Only when production WAS checked
  // this run (not rate-limited: a run that checked nothing proves nothing, even when a build failure makes it red). A
  // failure to find out answers true, like alertOpen: clearing for nothing costs a minute, skipping would leave it open.
  let blindOpen = false;
  if (!sampled.rateLimited) {
    blindOpen = true;
    if (typeof gh.openLabelCount === 'function') {
      try {
        blindOpen = (await gh.openLabelCount(BLIND_LABEL)) > 0;
      } catch (err) {
        console.error('[prod-smoke] open-blind-issue lookup failed', { error: err });
      }
    }
  }

  // The same for the backend-down streak issue (issues 2178 / 2180): production WAS checked and did NOT report Supabase down
  // (green or red). A backend-down run proves the outage goes on, so it never clears; an inconclusive one checked nothing.
  let backendDownOpen = false;
  // The sample decides, not only the outcome: a red outcome (build-failed, not-live, untrusted) can replace 'backend-down' while
  // Supabase is still confirmed down, and that run must not close the outage issue either. A sample that carries `backendNote`
  // (the health check claimed Supabase down but the probe was unconfigured, or confirmed only some of it, or answered up) proves
  // nothing about the outage ending (issue 2207): the issue stays open until a run reports neither.
  if (!sampled.rateLimited && outcome !== 'backend-down' && !sampled.backendDown && !sampled.backendNote) {
    backendDownOpen = true;
    if (typeof gh.openLabelCount === 'function') {
      try {
        backendDownOpen = (await gh.openLabelCount(BACKEND_DOWN_LABEL)) > 0;
      } catch (err) {
        console.error('[prod-smoke] open-backend-down-issue lookup failed', { error: err });
      }
    }
  }

  // backendDown: this run's sample confirmed Supabase down, whatever the outcome (a red outcome can replace 'backend-down'): the
  // smoke job's last step reads it so the backend-down streak count can tell such a run from one that checked production.
  // rateLimited: the same for a run whose sample was rate limited (HTTP 429 for the whole budget: nothing was checked) that a
  // build failure turned red, so 'inconclusive' (and the blind job) is lost (issue 2329).
  return { outcome, clear, inconclusive, alertOpen, blindOpen, backendDownOpen, backendDown: Boolean(sampled.backendDown), rateLimited: Boolean(sampled.rateLimited), probeMisconfigured, probeLine, bypassHeader, summary, detail, reports };
}

/** What the shell writes when runReconcile threw. */
export function crashResult(err) {
  const message = String(err?.message ?? err).replace(/[\r\n]+/g, ' ').slice(0, 300);
  return {
    outcome: 'crashed',
    clear: false,
    inconclusive: false,
    alertOpen: true,
    blindOpen: false, // a crash checked nothing: it must never close the blind-production issue
    backendDownOpen: false, // nor the backend-down streak issue
    summary: `Production smoke crashed: ${message}`,
    detail: `**Production smoke crashed**\n\n\`\`\`\n${message}\n\`\`\`\n\nThe smoke could not run; production was NOT verified.`,
    reports: [],
  };
}
