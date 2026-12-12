// Is the dedicated verify stack (eaglewatch-pipeline) still on THIS checkout's schema?
//
// A full verify run resets that stack in its `db` step right before db-grants / build / e2e, all under one machine-wide lock.
// A partial run (`--only db-grants`, `--only e2e`, ...) that leaves `db` out runs against whatever the last reset left,
// which may be another worktree's branch (every worktree shares the one stack). This file holds the pure parts of the
// advisory verify adds in that case; the spawn is injectable (`run`) so the tests never touch a real stack.
// It only ever produces warnings, never a failure. The ledger parsing is shared with scripts/e2e-ci-catch-up.mjs.
import { runShell } from '../pipeline/lib/proc.mjs';
import { computeMigrationPlan, parseMigrationList } from './e2e-ci-catch-up.mjs';

const STACK_STEP = 'db';
const STACK_LOCK_GROUP = 'db';

// Steps are { name, lockGroup? } objects (verify's step definitions). Only a partial run that runs some step needing the
// dedicated stack WITHOUT the step that resets it is worth a check.
export function shouldCheckStackFreshness({ mode, selected }) {
  if (mode !== 'partial' || !Array.isArray(selected)) return false;
  if (selected.some((s) => s?.name === STACK_STEP)) return false;
  return selected.some((s) => s?.lockGroup === STACK_LOCK_GROUP);
}

// The comparison of a parsed migration plan -> the warning text, or null when the stack matches this checkout.
// `selected` names the db-group steps the run kept, for the re-run hint.
export function stackFreshnessMessage({ pending, dbOnly }, { project, selected = /** @type {any[]} */ ([]) }) {
  const missing = pending?.length ?? 0;
  const foreign = dbOnly?.length ?? 0;
  if (missing === 0 && foreign === 0) return null;
  const parts = [];
  if (missing > 0) parts.push(`${missing} of this branch's migrations missing`);
  if (foreign > 0) parts.push(`${foreign} from another checkout`);
  const steps = selected.filter((s) => s?.lockGroup === STACK_LOCK_GROUP && s.name !== STACK_STEP).map((s) => s.name);
  return `the dedicated ${project} database does not match this checkout (${parts.join(', ')}): this --only run skipped the db step's reset, so its result may not reflect this branch — re-run with --only ${[STACK_STEP, ...steps].join(',')}`;
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Reads the stack's ledger (read-only: `migration list --local` against the workdir verify already synced and started) and
// returns the warnings to record: [] when the stack matches or no check applies, one message otherwise. Never throws.
export function stackFreshnessWarnings({ cwd, project, selected, workdir = undefined, run = /** @type {any} */ (runShell) }) {
  try {
    const dir = workdir ?? `${cwd}/.verify/supabase-workdir`;
    const r = run(`supabase migration list --local --workdir ${shQuote(dir)} --output-format json`, { cwd, timeoutMs: 60_000 });
    if (r.code !== 0) {
      const why = String(r.stderr || r.stdout || '').trim().split('\n').pop() || `exit ${r.code}`;
      return [`could not check whether the dedicated ${project} database matches this checkout (supabase migration list failed: ${why})`];
    }
    const message = stackFreshnessMessage(computeMigrationPlan(parseMigrationList(r.stdout)), { project, selected });
    return message === null ? [] : [message];
  } catch (e) {
    return [`could not check whether the dedicated ${project} database matches this checkout (${e.message})`];
  }
}
