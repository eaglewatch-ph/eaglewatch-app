// scripts/lib/runner-groups.mjs — the ONE list of managed-runner groups.
// Read by scripts/lib/runner-policy.mjs (the guard) and scripts/lib/ci-runner.mjs
// (the switch), so the two can never disagree about which jobs a variable moves.
// Spec: docs/superpowers/specs/2026-10-08-ci-managed-runners-design.md §4–5.

// `workflows` is the list `ci:runner hosted --requeue` scans for stuck runs. A routed job that runs as a
// REUSABLE call (workflow_call) shows up under its CALLER's workflow name, so the list holds every file
// that can carry a routed job: the job's own file (when it has its own triggers) plus all its callers,
// transitively (queue-gate-acceptance -> queue-gate -> e2e). scripts/__tests__/ci-runner.test.ts parses
// .github/workflows/*.yml and fails when a caller is missing, so a new caller cannot be forgotten.
// runner-policy.mjs reads `jobs`, never `workflows`.
//
// `jobNames` (only groups whose workflows are SHARED with another group: DB and BROWSER both appear under
// queue-gate.yml) tells requeueStuck which group a queued job belongs to, so `hosted db --requeue` does not
// cancel a queue run that is waiting only on E2E. Matched against the LAST segment of the job name: GitHub names a
// reusable job "<caller job> / <called job name>" (nested: "Acceptance / replay / Replay from zero"). A drift test
// in ci-runner.test.ts checks every listed job's real `name:` matches its group's patterns.
export const RUNNER_GROUPS = {
  CHECKS: {
    variable: 'CI_RUNNER_CHECKS',
    workflows: ['checks.yml', 'time-bomb.yml'],
    // the `unit` matrix (three legs); the `checks` aggregator is a ~10 s hosted job, never routed (like sql-arms)
    jobs: [
      { file: 'checks.yml', job: 'unit' },
      // the nightly clock-ahead run: the same two Vitest legs, no pull_request trigger
      { file: 'time-bomb.yml', job: 'unit' },
    ],
  },
  LIGHT: {
    variable: 'CI_RUNNER_LIGHT',
    workflows: ['static-guards.yml'],
    jobs: [{ file: 'static-guards.yml', job: 'guards' }],
  },
  DB: {
    variable: 'CI_RUNNER_DB',
    // queue-gate.yml (merge_group) calls migration-replay.yml; queue-gate-acceptance.yml calls queue-gate.yml.
    // embed-probe.yml has its own triggers (pull_request, schedule) and is also called by queue-gate.yml.
    workflows: ['migration-replay.yml', 'embed-probe.yml', 'queue-gate.yml', 'queue-gate-acceptance.yml'],
    jobs: [
      { file: 'migration-replay.yml', job: 'replay' },
      { file: 'migration-replay.yml', job: 'sql-arms-shard' },
      { file: 'embed-probe.yml', job: 'probe' },
    ],
    jobNames: [/^Replay from zero$/, /^SQL arms \(shard \d+\/\d+\)$/, /^Embed probe$/],
  },
  BROWSER: {
    variable: 'CI_RUNNER_BROWSER',
    // Pinned, not ubuntu-latest: ubuntu-latest moved to 26.04 on 2026-11-09 and
    // Playwright 1.59 cannot install chromium there (every E2E run failed).
    hosted: 'ubuntu-24.04',
    // tap-target-measure.yml is reusable: its runs show up under the CALLER's name; so do e2e.yml's
    // under queue-gate.yml (merge_group) and queue-gate-acceptance.yml.
    workflows: ['e2e.yml', 'tap-target-smoke.yml', 'tap-target-smoke-auto.yml', 'queue-gate.yml', 'queue-gate-acceptance.yml'],
    jobs: [
      { file: 'e2e.yml', job: 'e2e-shard' },
      { file: 'tap-target-measure.yml', job: 'tap-smoke' },
    ],
    jobNames: [/^Playwright suite( \(shard \d+\/\d+\))?$/, /^Tap-target smoke$/],
  },
}

/**
 * The group a job name belongs to among `groups`' shared-workflow patterns, or null when none matches.
 * Only the last " / " segment is compared (see `jobNames`).
 */
export function groupOfJobName(name) {
  const leaf = String(name ?? '').split(' / ').pop().trim()
  for (const [g, def] of Object.entries(RUNNER_GROUPS)) if ((def.jobNames ?? []).some((re) => re.test(leaf))) return g
  return null
}

export const LABEL_RE = /^ubicloud-standard-(2|4|8|16|30)-ubuntu-(2204|2404)$/

// The GitHub-hosted label a group falls back to when its variable is unset.
export function hostedLabel(group) {
  return RUNNER_GROUPS[group].hosted ?? 'ubuntu-latest'
}

export function routedExpression(group) {
  return `\${{ vars.${RUNNER_GROUPS[group].variable} || '${hostedLabel(group)}' }}`
}

// Secret-bearing jobs that MUST stay on a literal GitHub-hosted label (census:
// proves the guard can see them, and that nobody routed them).
export const REQUIRED_HOSTED = [
  { file: 'claude.yml', job: 'claude' },
  { file: 'claude-code-review.yml', job: 'claude-review' },
  { file: 'definer-drift.yml', job: 'drift' },
  { file: 'definer-drift.yml', job: 'relation-drift' },
  { file: 'definer-drift.yml', job: 'placeholder-history-drift' },
  // pull_request_target + statuses: write + persisted credentials (#1325) — must never be routed.
  { file: 'pipeline-guards.yml', job: 'guards' },
  // The ci:allowance backup watchdog: holds CI_ALLOWANCE_TOKEN and must not queue on the Ubicloud runners it watches.
  { file: 'ci-allowance.yml', job: 'check' },
]
