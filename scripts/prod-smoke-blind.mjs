#!/usr/bin/env node
// "Production could not be checked for N runs in a row", the I/O shell. The rule is in scripts/lib/prod-smoke-blind.mjs
// (pure, tested); this file wires `gh api`, the clock and the GitHub Actions outputs into it.
//
// Runs from the `blind` job of .github/workflows/prod-smoke.yml, which itself only runs after an inconclusive smoke.
// Read-only: it lists this workflow's recent runs and their jobs (permission `actions: read`).
// Inputs (env): GITHUB_REPOSITORY, GH_TOKEN, GITHUB_RUN_ID, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY.
// The same shell counts the backend-down streak (issues 2178 / 2180): scripts/prod-smoke-backend-down.mjs calls main() with
// STREAKS['backend-down'] (another marker job, other wording); the default streak is the blind one.
// Exit: ALWAYS 0. A failure to count (the API is down, a missing env value) logs, outputs alert=false and still exits 0:
// this job having run is what marks the run as blind for the next run's count (a failure would too, see classifyRun),
// but a red job on every API hiccup would be noise, so it does not fail with the lookup.
import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  RUN_LIST_SIZE, STREAKS, WORKFLOW_FILE, computeBlindStreak, formatBlindOutputs,
} from './lib/prod-smoke-blind.mjs';

/**
 * Every call goes through `gh api`, as in scripts/prod-smoke-report.mjs.
 * @param {{ repo?: string, env?: NodeJS.ProcessEnv, exec?: (...args: any[]) => any }} [opts]
 */
export function createGh({ repo, env = process.env, exec = execFileSync } = {}) {
  const call = (args) => exec('gh', ['api', ...args], { encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const get = (path) => JSON.parse(call([path]));
  const r = `repos/${repo}`;
  return {
    // SCHEDULED, completed runs only (the current one is still running), newest first. Scheduled runs always run the smoke
    // job, so Preview deployment_status runs (smoke skipped, many per day) cannot crowd the page and hide the streak.
    listRuns: () => get(`${r}/actions/workflows/${WORKFLOW_FILE}/runs?event=schedule&status=completed&per_page=${RUN_LIST_SIZE}`).workflow_runs
      .map(({ id, created_at }) => ({ id, created_at })),
    listJobs: (runId) => get(`${r}/actions/runs/${runId}/jobs?per_page=100`).jobs.map(({ name, conclusion, steps }) => ({ name, conclusion, steps: (steps ?? []).map((st) => ({ name: st.name, conclusion: st.conclusion })) })),
  };
}

/** Appends to $GITHUB_OUTPUT and $GITHUB_STEP_SUMMARY when those exist. */
export function writeOutputs(result, line, { env = process.env, append = appendFileSync, streak = STREAKS.blind } = {}) {
  const text = formatBlindOutputs(result, streak.summary);
  if (env.GITHUB_OUTPUT) append(env.GITHUB_OUTPUT, text);
  if (env.GITHUB_STEP_SUMMARY) append(env.GITHUB_STEP_SUMMARY, `${line}\n`);
  return text;
}

export async function main({ env = process.env, deps = {}, streak: kind = STREAKS.blind } = {}) {
  const now = deps.now ?? (() => Date.now());
  let result;
  let line;
  try {
    if (!deps.gh && (!env.GITHUB_REPOSITORY || !env.GH_TOKEN || !env.GITHUB_RUN_ID)) throw new Error('GITHUB_REPOSITORY, GH_TOKEN and GITHUB_RUN_ID are required');
    const gh = deps.gh ?? createGh({ repo: env.GITHUB_REPOSITORY, env });
    result = await computeBlindStreak({ runs: await gh.listRuns(), getJobs: (run) => gh.listJobs(run.id), currentRunId: env.GITHUB_RUN_ID, now, markerJobName: kind.markerJobName });
    line = result.alert
      ? `**${kind.summary(result.streak, result.saturated)}** (since ${result.since}). The \`${kind.issueLabel}\` issue is filed or updated.`
      : `${kind.now} (${result.streak} in a row since ${result.since}, counting this run plus the scheduled runs before it); ${kind.cadence}`;
  } catch (err) {
    console.error(`[${kind.logTag}] streak count failed`, { error: err });
    // The current run is blind for certain, so the streak is at least 1; no alert is raised on a count that failed.
    result = { streak: 1, alert: false, since: new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z') };
    line = kind.noCount;
  }
  try {
    writeOutputs(result, line, { env, streak: kind, ...(deps.writeDeps ?? {}) });
  } catch (err) {
    console.error(`[${kind.logTag}] writing outputs failed`, { error: err });
  }
  process.stdout.write(`${line}\n`);
  return 0;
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
