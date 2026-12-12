#!/usr/bin/env node
// Production smoke reconciler, the I/O shell. All the decisions live in scripts/lib/prod-smoke.mjs (pure, tested);
// this file only wires the real gh / fetch / smoke spawn / clock into it and writes the GitHub Actions outputs.
//
// Runs from .github/workflows/prod-smoke.yml. GET-only against production (the health check is the vendored
// scripts/pipeline/smoke.mjs), comments on merged PRs, never rolls anything back.
// Inputs (env): GITHUB_REPOSITORY, GH_TOKEN, EVENT_NAME, EVENT_DEPLOYMENT_ID, DISPATCH_PR, GITHUB_RUN_ID,
// GITHUB_SERVER_URL, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, SUPABASE_PROBE_URL + SUPABASE_PROBE_ANON_KEY (optional: the Supabase project URL, https,
// and its PUBLIC anon key, for the direct backend-down check; without them a health 503 is always `failed`), and PIPELINE_SMOKE_BYPASS_KEY (optional: the firewall bypass header value,
// read by the spawned scripts/pipeline/smoke.mjs from the inherited environment; never printed).
// On the first healthy sample of a run the probe is also asked as a canary: if it reports Supabase down while production health was 200 and a
// confirmation (a health re-read that is not 503, then a second probe that is still down) agrees, it is misconfigured (issue 2125): the run says so (summary, detail, a ::warning:: annotation, output probe_misconfigured=true) and the probe counts
// as unconfigured for the rest of the run. It never changes a green run's outcome.
// Exit: 0 clear, green, backend-down (Supabase down, not red) or inconclusive (production answered 429), 1 a RED outcome or a crash. The outputs are written in a `finally`, so a crash still reports.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConfig } from './pipeline/lib/config.mjs';
import {
  DEPLOYMENT_PAGE_SIZE, MAX_DEPLOYMENT_PAGES, REPORT_WINDOW_MS,
  UsageError, crashResult, formatOutputs, isRed, parseSmokeResult, planBypass, probeSupabase, readHealthProbe, readIdentity, runReconcile,
} from './lib/prod-smoke.mjs';

const SMOKE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Every GitHub call goes through `gh api`; lists use --paginate --slurp (an array of pages) and are flattened.
 * @param {{ repo?: string, env?: NodeJS.ProcessEnv, exec?: (...args: any[]) => any, now?: () => number }} [opts]
 */
export function createGh({ repo, env = process.env, exec = execFileSync, now = () => Date.now() } = {}) {
  const call = (args) => exec('gh', ['api', ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const get = (path) => JSON.parse(call([path]));
  const list = (path) => JSON.parse(call(['--paginate', '--slurp', path])).flat();
  const r = `repos/${repo}`;
  /**
   * Production deployments, newest first, page by page until a page's oldest one is outside the report window (or a
   * short page ends the list). Hard-capped: each deployment costs one statuses call later, so no --paginate. Hitting
   * the cap with the window still unreached returns truncated: true, which the run reports in its summary.
   */
  const listDeployments = () => {
    const deployments = [];
    for (let page = 1; page <= MAX_DEPLOYMENT_PAGES; page++) {
      const rows = get(`${r}/deployments?environment=Production&per_page=${DEPLOYMENT_PAGE_SIZE}&page=${page}`);
      deployments.push(...rows);
      if (rows.length < DEPLOYMENT_PAGE_SIZE) return { deployments, truncated: false };
      const oldest = Math.min(...rows.map((d) => Date.parse(d.created_at)));
      if (oldest < now() - REPORT_WINDOW_MS) return { deployments, truncated: false };
    }
    return { deployments, truncated: true };
  };
  return {
    listDeployments,
    getDeployment: (id) => get(`${r}/deployments/${id}`),
    listDeploymentsForSha: (sha) => get(`${r}/deployments?environment=Production&sha=${sha}&per_page=${DEPLOYMENT_PAGE_SIZE}`),
    listStatuses: (id) => get(`${r}/deployments/${id}/statuses?per_page=30`),
    compareStatus: (sha) => get(`${r}/compare/${sha}...main`).status,
    // base...head: status 'ahead' = head strictly descends from base (the live commit passed a deployment's commit), plus the
    // base commit's committer date (how old that commit was when its deployment was recorded)
    compareCommits: (base, head) => {
      const res = get(`${r}/compare/${base}...${head}`);
      return { status: res.status, baseCommitDate: res.base_commit?.commit?.committer?.date };
    },
    commitPulls: (sha) => list(`${r}/commits/${sha}/pulls?per_page=100`),
    getPull: (n) => get(`${r}/pulls/${n}`),
    listIssueComments: (n) => list(`${r}/issues/${n}/comments?per_page=100`),
    // every comment in the repo since the window start (bot results are filtered out of it by the caller)
    listRecentResultComments: (sinceIso) => list(`${r}/issues/comments?since=${sinceIso}&per_page=100`),
    // how many open issues carry the label (one row is enough to know): the `clear` job has nothing to close when 0
    openAlertCount: (label) => get(`${r}/issues?labels=${encodeURIComponent(label)}&state=open&per_page=1`).length,
    // the same question for any label (the blind-production issue): the clear-blind job has nothing to close when 0
    openLabelCount: (label) => get(`${r}/issues?labels=${encodeURIComponent(label)}&state=open&per_page=1`).length,
    postComment: (n, body) => { call(['-X', 'POST', `${r}/issues/${n}/comments`, '-f', `body=${body}`]); },
  };
}

/** The vendored smoke, run as a child process so its exit-code contract (0 / 1 / 2) is used as-is. */
export function spawnHealth(base, { cwd = process.cwd(), spawn = spawnSync } = {}) {
  const res = spawn(process.execPath, ['scripts/pipeline/smoke.mjs', '--base', base, '--production'], {
    cwd, encoding: 'utf8', timeout: SMOKE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
  });
  return parseSmokeResult({ code: res.status ?? 2, stdout: res.stdout ?? '' });
}

/** Appends the result to $GITHUB_OUTPUT and $GITHUB_STEP_SUMMARY when those exist. Returns what it wrote. */
export function writeOutputs(result, { env = process.env, append = appendFileSync, uuid = randomUUID } = {}) {
  const text = formatOutputs(result, `EOF_${uuid()}`);
  if (env.GITHUB_OUTPUT) append(env.GITHUB_OUTPUT, text);
  if (env.GITHUB_STEP_SUMMARY) append(env.GITHUB_STEP_SUMMARY, `${result.detail}\n`);
  return text;
}

export async function main({ env = process.env, cwd = process.cwd(), deps = {} } = {}) {
  let result;
  try {
    const loaded = await loadConfig(cwd);
    if (!loaded.ok) throw new UsageError(`invalid .claude/pipeline.yml: ${loaded.errors.join('; ')}`);
    const production = loaded.config.production;
    if (!production?.url) throw new UsageError('production.url is missing from .claude/pipeline.yml');
    const base = production.url.replace(/\/+$/, '');
    // The same firewall bypass the spawned smoke.mjs applies, for this process's own identity reads (/login). An invalid
    // header name or key throws here (a loud crash that never quotes the key) rather than silently reading without it.
    const bypass = planBypass({ header: loaded.config.smoke_bypass_header, origins: loaded.config.smoke_bypass_origins, value: env.PIPELINE_SMOKE_BYPASS_KEY });
    result = await runReconcile({
      env,
      production,
      gh: deps.gh ?? createGh({ repo: env.GITHUB_REPOSITORY, env }),
      identity: deps.identity ?? (() => readIdentity(base, { bypass })),
      health: deps.health ?? (async () => spawnHealth(base, { cwd })),
      // The 503 body of /api/public/health (which smoke.mjs does not keep), to tell "Supabase is down" from a broken deploy.
      healthBody: deps.healthBody ?? (() => readHealthProbe(base, { bypass })),
      // The independent check straight to the Supabase project (public anon key only, never the bypass key): a health 503 counts as
      // Supabase being down only when this confirms it. Without a valid SUPABASE_PROBE_URL / SUPABASE_PROBE_ANON_KEY it fails closed.
      supabaseProbe: deps.supabaseProbe ?? ((names) => probeSupabase(names, { url: env.SUPABASE_PROBE_URL, anonKey: env.SUPABASE_PROBE_ANON_KEY })),
      sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      now: deps.now ?? (() => Date.now()),
    });
  } catch (err) {
    console.error('[prod-smoke] reconcile crashed', { error: err });
    result = crashResult(err);
  }
  // Reached on every path (a crash became `result` above), so the outputs and the exit code never depend on success.
  try {
    writeOutputs(result, { env, ...(deps.writeDeps ?? {}) });
  } catch (err) {
    console.error('[prod-smoke] writing outputs failed', { error: err });
    return 1;
  }
  // The canary found the direct Supabase probe wrong (issue 2125): a workflow annotation on the run. The line is fixed words (no URL, no key).
  if (result.probeMisconfigured && result.probeLine) process.stdout.write(`::warning::${result.probeLine}\n`);
  process.stdout.write(`${result.summary}\n`);
  return isRed(result.outcome) ? 1 : 0;
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMain()) {
  main().then((code) => { process.exitCode = code; });
}
