// The `sql-arms` step of scripts/verify.mjs: when a full local run skips it, which command it runs, and (the local result
// cache, docs/superpowers/specs/2026-10-16-sql-arms-local-cache-design.md §3, §5, §6) which specs it may leave out.
//
// It lives here, not in verify.mjs, so that editing verify.mjs is no longer a sql-arms input: CI calls the runner directly, so
// verify.mjs cannot change what CI proves, and the only sql-arms behaviour left in it is the generic skipIf/runCmd plumbing.
// This file IS an input (SQL_ARMS_DEP_GLOBS, CACHE_SHARED_INPUTS): it decides what a local run executes.
//
// Every `{ run: true, reason }` answer of sqlArmsSkipIf also carries a `kind` (sqlArmsSkipDecision's, see sql-arms-deps.mjs): 'deps-changed'
// (a dependency changed, no cache plan involved), 'planned' / 'plan-failed' (a dependency changed, then the cache plan), or the kind of
// whatever else made the arms run ('forced', 'ci-env', 'frozen-off', 'default-branch', 'no-merge-base', 'git-error', …). verify.mjs --defer defers
// the step to GitHub's CI proof only for the first three, where a CI run of the arms follows; any other kind it refuses. A non-deferred run ignores `kind`.
//
// FAIL CLOSED. The cache is an optimisation of the run, never of the verdict: every doubt (no merge-base, a planner that errs,
// times out or prints a plan that does not validate) answers `{ run: true, reason: 'cache plan failed: …' }` and runCmd then gives
// exactly the command a run without the cache gives.
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listSpecs, validatePlan } from './sql-arms-cache.mjs'
import { currentBranch, listChangedPaths, sqlArmsSkipDecision } from './sql-arms-deps.mjs'
import { DEFAULT_WAIT_MIN, slotConfig } from './sql-arms-slots.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// sql-arms: the slot wait it may spend queued + a 60-minute run budget. A bad SQLARMS_SLOT_WAIT_MIN falls back to the
// default here; the step itself then refuses it (exit 2) with the reason.
const SQL_ARMS_RUN_MS = 60 * 60_000;
/** @param {Record<string, string | undefined>} [env] */
export function sqlArmsTimeoutMs(env = process.env) {
  try { return slotConfig(env).waitMs + SQL_ARMS_RUN_MS; } catch { return DEFAULT_WAIT_MIN * 60_000 + SQL_ARMS_RUN_MS; }
}
const SQL_ARMS_TIMEOUT_MS = sqlArmsTimeoutMs();

const PLAN_FILE = '.verify/sql-arms-plan.json';
const PLAN_CAP_MS = 120_000; // the plan's cap (spec §5)
const PLAN_MAX_BUFFER = 64 * 1024 * 1024;
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The three independent cache permissions (spec §3), each fail closed, plus whether the wrapper is used at all. Pure.
 *   frozenSkip  today's `--skip-frozen` condition: full mode, CI unset, not VERIFY_SQL_ARMS=always, not SQLARMS_SKIP_FROZEN=off,
 *               a 40-hex merge-base, a branch that is not the default.
 *   read        full mode, CI unset, not VERIFY_SQL_ARMS=always, not SQLARMS_CACHE=off, a merge-base, a feature branch.
 *   publish     full mode, CI unset, not SQLARMS_CACHE=off (the default branch and forced runs publish, they never read).
 *   wrapper     publish && a usable merge-base and branch: the run goes through scripts/verify-sql-arms-cached.mjs. Without it
 *               (SQLARMS_CACHE=off, nothing certain) the command is today's `--all [--skip-frozen --base <mb>]`, decided by
 *               sqlArmsRunCmd; `read` and `publish` are then false, and `frozenSkip` is still today's rule (the table's
 *               SQLARMS_CACHE=off row), which only sqlArmsRunCmd's own copy of that rule acts on.
 * @param {{ mode?: string, env?: Record<string, string | undefined>, mergeBase?: string | null, branch?: string | null, defaultBranch?: string }} [input]
 * @returns {{ wrapper: boolean, frozenSkip: boolean, read: boolean, publish: boolean }}
 */
export function sqlArmsPermissions({ mode, env, mergeBase, branch, defaultBranch } = {}) {
  const none = { wrapper: false, frozenSkip: false, read: false, publish: false };
  if (mode !== 'full') return none;
  if (env?.CI !== undefined && env.CI !== '') return none;
  if (env?.SQLARMS_CACHE === 'off') return { ...none, frozenSkip: frozenSkipAllowed({ env, mergeBase, branch, defaultBranch }) };
  if (typeof mergeBase !== 'string' || !FULL_SHA.test(mergeBase)) return none;
  if (typeof branch !== 'string' || branch === '') return none;
  // The default branch and the forced run prove everything: they publish what they prove, never read, never skip a frozen proof.
  if (branch === defaultBranch || env?.VERIFY_SQL_ARMS === 'always') return { wrapper: true, frozenSkip: false, read: false, publish: true };
  return { wrapper: true, frozenSkip: env?.SQLARMS_SKIP_FROZEN !== 'off', read: true, publish: true };
}

// Today's `--skip-frozen` condition (sqlArmsRunCmd's), for the SQLARMS_CACHE=off row of the table.
function frozenSkipAllowed({ env, mergeBase, branch, defaultBranch }) {
  if (env?.VERIFY_SQL_ARMS === 'always' || env?.SQLARMS_SKIP_FROZEN === 'off') return false;
  if (typeof mergeBase !== 'string' || !FULL_SHA.test(mergeBase)) return false;
  return typeof branch === 'string' && branch !== '' && branch !== defaultBranch;
}

// The plan made by the latest skipIf of this process, for the runCmd that follows it. runCmd takes it exactly once; every
// skipIf starts by dropping whatever an earlier one left, so a plan never outlives the decision it belongs to.
/** @type {{ plan: any, cwd: string } | null} */
let planned = null;

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 300);

/**
 * Ask the wrapper for a plan: `node scripts/verify-sql-arms-cached.mjs --make-plan --base <mb> [--frozen-skip] [--read] [--publish]`
 * prints one JSON line (exit 0); anything else throws with the reason. Capped at 120 s.
 * @param {{ cwd: string, env: Record<string, string | undefined>, base: string, flags: { frozenSkip: boolean, read: boolean, publish: boolean }, spawn?: (cmd: string, args: string[], opts: Record<string, unknown>) => any }} o
 */
export function spawnMakePlan({ cwd, env, base, flags, spawn = spawnSync }) {
  const args = [
    'scripts/verify-sql-arms-cached.mjs', '--make-plan', '--base', base,
    ...(flags.frozenSkip ? ['--frozen-skip'] : []),
    ...(flags.read ? ['--read'] : []),
    ...(flags.publish ? ['--publish'] : []),
  ];
  const r = spawn(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: PLAN_CAP_MS, maxBuffer: PLAN_MAX_BUFFER });
  if (r.error) throw new Error(r.error.code === 'ETIMEDOUT' ? `timed out after ${PLAN_CAP_MS / 1000}s` : r.error.message);
  if (r.status !== 0) {
    const detail = String(r.stderr ?? '').split('\n').map((l) => l.trim()).find((l) => l !== '');
    throw new Error(r.status === null ? `killed by ${r.signal ?? 'a signal'}` : `exit ${r.status}${detail ? `: ${detail}` : ''}`);
  }
  try { return JSON.parse(String(r.stdout).trim()); } catch { throw new Error('the planner printed something that is not JSON'); }
}

// What the step log says when the plan leaves nothing to run: every spec, its key prefix and where its answer comes from.
function allCachedLog({ plan, base, head, branch }) {
  const cached = new Map(plan.cached.map((c) => [c.name, c]));
  const frozen = new Set(plan.frozen);
  return [
    `sql-arms skipped: all ${plan.inventory.length} specs cached or frozen (${plan.cached.length} cached, ${plan.frozen.length} frozen)`,
    `base (merge-base with origin): ${base}`,
    `head: ${head ?? 'unknown'}`,
    `branch: ${branch}`,
    ...plan.inventory.map((n) => {
      const c = cached.get(n);
      if (c) return `${n}  cached  key ${c.key.slice(0, 12)}  (passed ${c.passedAt} on ${c.branch}@${String(c.head).slice(0, 7)})`;
      return frozen.has(n) ? `${n}  frozen  (proof of a batch already on prod, its inputs did not change)` : n;
    }),
    '',
  ].join('\n');
}

// The plan (spec §5 steps 2-5): ask the wrapper, validate independently of the planner, keep it for runCmd when specs must run.
// `cause` is the kind of the dependency answer that led here: only a changed dependency makes 'planned' / 'plan-failed' mean "CI runs the arms too".
function planStep({ cwd, env, git, branch, perms, makePlanSync, specsOf, cause }) {
  const base = git.mergeBase;
  const flags = { frozenSkip: perms.frozenSkip, read: perms.read, publish: perms.publish };
  let plan;
  try {
    plan = makePlanSync({ cwd, env, base, flags });
    const problems = validatePlan(plan, { inventory: specsOf(cwd), flags });
    if (problems.length === 0 && plan.base !== base) problems.push(`plan base ${JSON.stringify(plan.base)} is not the merge-base ${base}`);
    if (problems.length > 0) throw new Error(`invalid plan: ${problems.slice(0, 3).join('; ')}`);
  } catch (e) {
    return { run: true, reason: `cache plan failed: ${oneLine(e?.message ?? e)}`, kind: cause === 'deps-changed' ? 'plan-failed' : cause };
  }
  const n = plan.inventory.length, c = plan.cached.length, f = plan.frozen.length, m = plan.run.length;
  if (m === 0) return { run: false, reason: `all ${n} specs cached or frozen (${c} cached, ${f} frozen)`, log: allCachedLog({ plan, base, head: git.head, branch }) };
  planned = { plan, cwd };
  return { run: true, reason: `planned: ${c} of ${n} specs cached, ${f} frozen; running ${m}`, kind: cause === 'deps-changed' ? 'planned' : cause };
}

// SQLARMS_SKIP_FROZEN=off is the local "run every frozen proof" override, but GitHub decides its frozen skips from the repo variable,
// so a CI run of the arms may have skipped what the override asked to run. A run answer that --defer would accept (CI follows) then
// gets the kind 'frozen-off', which it refuses; the run itself, its plan and its command are unchanged.
const CI_SHARED_KINDS = new Set(['deps-changed', 'planned', 'plan-failed']);
function localOverride(env, answer) {
  if (env?.SQLARMS_SKIP_FROZEN !== 'off' || answer.run !== true || !CI_SHARED_KINDS.has(answer.kind)) return answer;
  return { ...answer, kind: 'frozen-off', reason: `${answer.reason} (SQLARMS_SKIP_FROZEN=off runs every frozen proof locally; CI may skip them)` };
}

// The sql-arms step's skipIf: skip only on a positive, complete answer from sqlArmsSkipDecision (scripts/lib/sql-arms-deps.mjs);
// every other answer is `{ run: true, reason }` so a full run says why the arms ran. A skip is `{ run: false, reason, log }`. `list` and `branchOf` are injectable for tests.
// When the dependency rule says "run" and sqlArmsPermissions allows the wrapper, the cache plan decides next (planStep): every spec
// cached or frozen is a skip too, otherwise the plan is kept for sqlArmsRunCmd. `makePlanSync` and `specsOf` are injectable for tests.
// `deferred` (verify.mjs --defer: the step is never run, so runCmd never follows) drops the kept plan again, so no plan file is ever written for it.
/** @param {{ cwd?: string, env?: Record<string, string | undefined>, git?: { mergeBase?: string | null, head?: string | null }, mode?: string, defaultBranch?: string, deferred?: boolean, list?: typeof listChangedPaths, branchOf?: typeof currentBranch, makePlanSync?: typeof spawnMakePlan, specsOf?: typeof listSpecs }} [opts] */
export function sqlArmsSkipIf({ cwd = ROOT, env = process.env, git = {}, mode, defaultBranch = 'main', deferred = false, list = listChangedPaths, branchOf = currentBranch, makePlanSync = spawnMakePlan, specsOf = listSpecs } = {}) {
  planned = null;
  const base = git?.mergeBase ?? null;
  const changed = base ? list({ cwd, base }) : null;
  const branch = branchOf({ cwd });
  const d = sqlArmsSkipDecision({ mode, env, mergeBase: base, branch, defaultBranch, changed });
  if (!d.skip) {
    const perms = sqlArmsPermissions({ mode, env, mergeBase: base, branch, defaultBranch });
    if (!perms.wrapper) return localOverride(env, { run: true, reason: d.reason, kind: d.kind });
    const answer = planStep({ cwd, env, git, branch, perms, makePlanSync, specsOf, cause: d.kind });
    if (deferred) planned = null; // runCmd will not follow a deferred step: nothing may keep (or later write) its plan
    return localOverride(env, answer);
  }
  const paths = changed.paths;
  return {
    run: false,
    reason: d.reason,
    log: [
      `sql-arms skipped: ${d.reason}`,
      `base (merge-base with origin/${defaultBranch}): ${base}`,
      `head: ${git?.head ?? 'unknown'}`,
      `branch: ${branch}`,
      `changed files vs base (${paths.length}), none of them a sql-arms dependency:`,
      ...paths,
      '',
    ].join('\n'),
  };
}

// The sql-arms command a FULL run executes once the skip rule said "run". Frozen proofs (scripts/lib/sql-arms-frozen.mjs: the
// differential specs of batches already on prod) are skipped when the files they read did not change since the merge-base with
// origin/<default branch>, exactly like CI's pull_request run. Plain `--all` (nothing skipped) whenever that is not clearly
// right: not the full mode, CI set (CI runs its own command), VERIFY_SQL_ARMS=always (the forced run), SQLARMS_SKIP_FROZEN=off
// (the same revocation switch as the repo variable), on the default branch, or no usable merge-base. A merge-base that is not a
// full 40-hex sha is never put on a command line. The runner itself still fails closed on an unresolvable base or a git error.
// The one exception is a plan made by this run's skipIf (planStep): runCmd consumes it once, writes it to .verify/sql-arms-plan.json
// and returns the wrapper's `--plan` command. A plan from an earlier decision, another worktree, another mode or a CI run is never used.
/** @param {{ cwd?: string, env?: Record<string, string | undefined>, git?: { mergeBase?: string | null }, mode?: string, defaultBranch?: string, branchOf?: typeof currentBranch }} [opts] */
export function sqlArmsRunCmd({ cwd = ROOT, env = process.env, git = {}, mode, defaultBranch = 'main', branchOf = currentBranch } = {}) {
  const memo = planned;
  planned = null;
  const plain = 'node scripts/verify-sql-arms.mjs --all'
  if (mode !== 'full') return plain;
  if (env?.CI !== undefined && env.CI !== '') return plain;
  if (memo !== null && memo.cwd === cwd) {
    try {
      mkdirSync(join(cwd, '.verify'), { recursive: true });
      writeFileSync(join(cwd, PLAN_FILE), `${JSON.stringify(memo.plan)}\n`);
      return `node scripts/verify-sql-arms-cached.mjs --plan ${PLAN_FILE}`;
    } catch { /* the plan cannot be handed over: today's command below */ }
  }
  if (env?.VERIFY_SQL_ARMS === 'always' || env?.SQLARMS_SKIP_FROZEN === 'off') return plain;
  const base = git?.mergeBase ?? null;
  if (typeof base !== 'string' || !/^[0-9a-f]{40}$/.test(base)) return plain;
  const branch = branchOf({ cwd });
  if (typeof branch !== 'string' || branch === '' || branch === defaultBranch) return plain;
  return `${plain} --skip-frozen --base ${base}`;
}

// Exported for scripts/verify.mjs: the STEPS entry, so verify.mjs holds no sql-arms logic of its own. `cmd` is the plain run; a
// full run swaps in sqlArmsRunCmd's answer (the wrapper's `--plan`, or `--skip-frozen --base <merge-base>`) when it is safe.
// `--all` first queues for a machine-wide slot (scripts/lib/sql-arms-slots.mjs, up to SQLARMS_SLOT_WAIT_MIN = 45 min)
// and then runs every spec one after another, so its cap is the wait plus a 60-minute run budget (under this machine's
// load the full set has run past 30 minutes with every arm passing).
export const SQL_ARMS_STEP = {
  name: 'sql-arms',
  cmd: 'node scripts/verify-sql-arms.mjs --all',
  quick: false,
  skipIf: sqlArmsSkipIf,
  runCmd: sqlArmsRunCmd,
  timeoutMs: SQL_ARMS_TIMEOUT_MS,
};
