// Pure rules of the "production could not be checked for N runs in a row" alert (issue 1540) and, with a different
// marker job, of the "production reported Supabase down on N scheduled runs in a row" alert (issues 2178 / 2180): one
// streak rule, two markers (see STREAKS below). No I/O: the shell is scripts/prod-smoke-blind.mjs (and its thin
// scripts/prod-smoke-backend-down.mjs entry), run from the `blind` / `backend-down-streak` jobs of .github/workflows/prod-smoke.yml.
//
// The marker: an inconclusive run (production answered HTTP 429, nothing verified) exits 0, so nothing in the run's own
// status tells it apart from a green one. The `blind` job only runs after an inconclusive scheduled smoke, so a run whose
// `blind` job RAN (any conclusion but skipped) is, durably and from GitHub's own records, a run that could not check production.

// Runs in a row, the current one included: about two days of the daily schedule (it was 4 = one day of the 6-hourly
// schedule until pipeline revision Phase 5 made the schedule daily). One blocked day alone is not an outage.
export const BLIND_THRESHOLD = 2;
export const RUN_LIST_SIZE = 30; // one page of recent completed runs; a streak cannot be counted past it
export const WORKFLOW_FILE = 'prod-smoke.yml';
// Job names exactly as .github/workflows/prod-smoke.yml spells them (the workflow test pins both).
export const SMOKE_JOB_NAME = 'Production smoke';
export const BLIND_JOB_NAME = 'Production could not be checked';
export const BACKEND_DOWN_JOB_NAME = 'Production reports Supabase down';
// A step of the smoke job (not a job): it runs when the sample confirmed Supabase down, which is how a RED run with a down sample
// shows in the job list (issue 2202). Spelled exactly as the workflow spells it (the workflow test pins it).
export const CONFIRMED_DOWN_STEP_NAME = 'Supabase confirmed down this run';
// Another step of the smoke job: it runs when production answered HTTP 429 for the whole budget (the sample was rate limited, so
// Supabase was NOT checked), which is how a RED run (a build failure replaced 'inconclusive': no blind job) shows in the job list
// (issue 2329). Spelled exactly as the workflow spells it (the workflow test pins it).
export const RATE_LIMITED_STEP_NAME = 'Production was rate limited this run';

const PHT_OFFSET_MS = 8 * 3_600_000;
/** The Manila (UTC+8, no DST) calendar date of an instant, as YYYY-MM-DD. */
export const phtDate = (instant) => new Date(new Date(instant).getTime() + PHT_OFFSET_MS).toISOString().slice(0, 10);

export const blindSummary = (streak, saturated = false) => `Production smoke could not check production for ${saturated ? 'at least ' : ''}${streak} runs in a row`;
// One line (it is the issue title and the push text): what happened, that a short outage never alerts, what to check.
export const backendDownSummary = (streak, saturated = false) => `Production has reported Supabase down on ${saturated ? 'at least ' : ''}${streak} scheduled runs in a row (a short outage never alerts): check the Supabase status page, a paused or billing-restricted project, the Vercel env and the NEXT_PUBLIC_SUPABASE_URL secret`;

/**
 * The two streaks this rule counts. `markerJobName` is the job (exactly as the workflow spells it) whose having RUN marks a
 * scheduled run as part of the streak; the rest is wording for the shell.
 */
export const STREAKS = {
  blind: {
    markerJobName: BLIND_JOB_NAME,
    summary: blindSummary,
    logTag: 'prod-smoke-blind',
    issueLabel: 'prod-smoke-blind',
    now: 'Production could not be checked this run',
    noCount: 'Production could not be checked this run, and the streak could not be counted (see the job log); no alert from this run.',
    cadence: `alerting at every ${BLIND_THRESHOLD}th in a row (once a day, at the first blind run of each Manila day, once past ${RUN_LIST_SIZE} runs).`,
  },
  'backend-down': {
    markerJobName: BACKEND_DOWN_JOB_NAME,
    summary: backendDownSummary,
    logTag: 'prod-smoke-backend-down',
    issueLabel: 'prod-smoke-backend-down',
    now: 'Production reported Supabase down this run',
    noCount: 'Production reported Supabase down this run, and the streak could not be counted (see the job log); no alert from this run.',
    cadence: `alerting at every ${BLIND_THRESHOLD}th in a row (once a day, at the first such run of each Manila day, once past ${RUN_LIST_SIZE} runs). A single run stays silent.`,
  },
};

/**
 * One earlier run, from its job list ({ name, conclusion }[]), against a marker job (default: the blind job):
 *   'ignore' - the smoke job was skipped or never existed (a run cancelled while it was still pending, a skipped smoke): it
 *              says nothing about production either way;
 *   'blind'  - its blind job ran (succeeded, failed or was cancelled): the job runs only after an inconclusive smoke, so
 *              its presence alone proves that run could not check production; a flaky blind job must not reset the count;
 *   'stop'   - anything else (a conclusive green or red run, a crash, a cancelled smoke: the blind job is skipped or absent).
 * The backend-down streak (marker BACKEND_DOWN_JOB_NAME) ends only on a run that checked production and did not report Supabase
 * down (issue 2202), so for it two more runs are 'ignore' (neither counted nor ending it): an inconclusive run (its blind job ran:
 * nothing was verified), a run whose sample confirmed Supabase down but whose outcome was overridden to red (the smoke job's
 * CONFIRMED_DOWN_STEP_NAME step ran, no marker job did) and a run whose sample was rate limited but whose outcome was overridden
 * to red by a build failure (the RATE_LIMITED_STEP_NAME step ran: Supabase was not checked; issue 2329). The blind streak is unchanged.
 */
export function classifyRun(jobs, markerJobName = BLIND_JOB_NAME) {
  const smoke = jobs.find((j) => j.name === SMOKE_JOB_NAME);
  if (!smoke || smoke.conclusion === 'skipped') return 'ignore';
  const marker = jobs.find((j) => j.name === markerJobName);
  if (marker && marker.conclusion !== 'skipped') return 'blind';
  if (markerJobName === BACKEND_DOWN_JOB_NAME) {
    const inconclusive = jobs.find((j) => j.name === BLIND_JOB_NAME);
    if (inconclusive && inconclusive.conclusion !== 'skipped') return 'ignore';
    if (smoke.steps?.some((st) => (st.name === CONFIRMED_DOWN_STEP_NAME || st.name === RATE_LIMITED_STEP_NAME) && st.conclusion === 'success')) return 'ignore';
  }
  return 'stop';
}

/**
 * The streak of blind runs ending with the current one (which is blind by construction: this only runs after it).
 * runs: the workflow's recent COMPLETED SCHEDULED runs (the shell lists event=schedule only, so Preview deployment_status
 * runs cannot fill the page), { id, created_at }[] (any order, the current run may be among them);
 * getJobs(run) -> { name, conclusion }[] (sync or async). Jobs are read newest first and only until the streak ends.
 * `alert` is true when the streak is a multiple of the threshold (2, 4, 6 ...).
 * SATURATION: only RUN_LIST_SIZE earlier runs are read. When the walk reaches the end of a FULL page without meeting a
 * `stop`, the real streak is unknown (at least this long) and the count is stuck at the page size, so a streak-based rule
 * could stay silent forever. Then `saturated` is true and the alert is once per Manila (PHT, UTC+8) calendar day: it fires
 * when the most recent earlier BLIND run in the walk was created on a different PHT date than the current run (`now()`: the
 * blind job starts within minutes of the run itself), i.e. on the first blind run of each PHT day. No earlier blind run at
 * all (unreachable in practice: a scheduled run either ran the smoke or was ignored) does not alert. A page shorter than the full size is the whole history: the streak is
 * exact and the `streak % threshold` rule applies. `since` is the created_at of the oldest run in the streak, or now when the current run is the only one.
 * A getJobs failure rejects: the caller decides what that means for the alert.
 * `markerJobName` picks the streak: the backend-down streak (issues 2178 / 2180) is this same rule over its own marker job.
 */
export async function computeBlindStreak({ runs, getJobs, currentRunId, threshold = BLIND_THRESHOLD, now = () => Date.now(), markerJobName = BLIND_JOB_NAME }) {
  const earlier = runs
    .filter((r) => String(r.id) !== String(currentRunId))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  let streak = 1;
  let since = new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  let stopped = false;
  let lastBlindAt = null; // created_at of the most recent earlier blind run
  for (const run of earlier) {
    const verdict = classifyRun(await getJobs(run), markerJobName);
    if (verdict === 'ignore') continue;
    if (verdict === 'stop') { stopped = true; break; }
    streak++;
    since = run.created_at;
    lastBlindAt ??= run.created_at;
  }
  const saturated = !stopped && runs.length >= RUN_LIST_SIZE;
  // Alert at the threshold and then once per further `threshold` runs (2, 4, 6 ...: about every other day on the daily
  // schedule), not on every run of a long outage.
  const alert = saturated
    ? lastBlindAt !== null && phtDate(lastBlindAt) !== phtDate(now())
    : streak >= threshold && streak % threshold === 0;
  return { streak, alert, since, saturated };
}

/** $GITHUB_OUTPUT text. Every value is one line; `summary` is empty unless the run alerts. */
export function formatBlindOutputs({ streak, alert, since, saturated = false }, summarize = blindSummary) {
  return `streak=${streak}\nalert=${alert ? 'true' : 'false'}\nsince=${since}\nsummary=${alert ? summarize(streak, saturated) : ''}\n`;
}
