// scripts/lib/verify-run-history.mjs
//
// One JSON line per `scripts/verify.mjs` run, appended to a machine-wide file. Each worktree's
// .verify/report.json only keeps its LAST run, so the Command Centre wallboard (another repo) could not count
// how many verify runs happened per day; this file is that count. Keys are an interface to that repo: change
// them only by bumping `v`.
// Added without a bump (readers ignore unknown keys): `warnings` ([{ step, message }], first 20) and `warningCount`, to count flaky tests.
//
// Concurrency: worktrees append at the same time, so a line stays under MAX_LINE_BYTES and goes out in ONE
// O_APPEND write (atomic for small writes); rotating the file takes a lock. Best effort: the caller swallows every error, a broken history
// file never changes a verify result.

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { release, tryAcquire } from '../pipeline/lib/locks.mjs';

export const MAX_LINE_BYTES = 4000;
export const MAX_FILE_BYTES = 2 * 1024 * 1024; // past this the file moves to <file>.1 (one generation is kept)
const MAX_TEXT = 300;
const MAX_WARNINGS = 20; // warnings kept per line; `warningCount` has the full number
const LOCK_NAME = 'verify-run-history';

const cut = (s) => (typeof s === 'string' ? s.slice(0, MAX_TEXT) : null);

/** Where the history goes, or null when it is switched off / cannot be placed. `env` is the env runVerify was given (never os.homedir()). */
export function historyPath(env = {}, override) {
  if (env.CI || env.VERIFY_RUN_HISTORY === 'off') return null;
  if (override) return override;
  if (env.VERIFY_RUN_HISTORY) return env.VERIFY_RUN_HISTORY;
  return env.HOME ? join(env.HOME, '.claude', 'pipeline-state', 'verify-runs.jsonl') : null;
}

/** The JSON line (no trailing newline) for a finished run. `report` is the object verify wrote to .verify/report.json. */
export function buildHistoryLine(report, { project, dir, exitCode }) {
  const steps = (report.steps ?? []).map((s) => ({ name: s.name, status: s.status, durationMs: s.durationMs }));
  const allWarnings = Array.isArray(report.warnings) ? report.warnings : [];
  const arms = (report.steps ?? []).find((s) => s.name === 'sql-arms');
  const entry = {
    v: 1,
    project,
    dir,
    head: report.git?.head ?? null,
    mode: report.mode,
    ok: report.ok === true,
    exitCode,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    durationMs: Date.parse(report.finishedAt) - Date.parse(report.startedAt),
    steps,
    sqlArms: arms ? { status: arms.status, durationMs: arms.durationMs, skipReason: cut(arms.skipReason), skipCheck: cut(arms.skipCheck) } : null,
    warnings: allWarnings.slice(0, MAX_WARNINGS).map((w) => ({ step: w?.step ?? null, message: cut(w?.message) })),
    warningCount: allWarnings.length,
  };
  if (report.error) entry.error = cut(String(report.error));
  // Too long for one atomic append: drop the warnings list first (warningCount stays), then the steps too.
  const fits = (line) => Buffer.byteLength(line) < MAX_LINE_BYTES;
  const full = JSON.stringify(entry);
  if (fits(full)) return full;
  const noWarnings = JSON.stringify({ ...entry, warnings: [] });
  return fits(noWarnings) ? noWarnings : JSON.stringify({ ...entry, warnings: [], steps: [] });
}

/**
 * Appends `line` + newline to `file` (creating its folder), first moving a file over `maxBytes` to `<file>.1`. Throws on failure.
 * Rotation is serialized by a lock (`lockDir`, default the machine-wide lock folder): without it, two writers could both see
 * the big file, A rename + append to a fresh file, then B rename the near-empty fresh file over `.1` and lose the old
 * generation. The holder looks at the size again, so only the first writer rotates. A busy lock skips rotation (the next run
 * rotates); the append itself is always one O_APPEND write outside the lock.
 * `hooks.afterSizeCheck` is a test-only seam between the unlocked size check and the lock.
 * @param {string} file
 * @param {string} line
 * @param {{ maxBytes?: number, lockDir?: string, hooks?: { afterSizeCheck?: () => void } }} [opts]
 */
export function appendHistory(file, line, { maxBytes = MAX_FILE_BYTES, lockDir, hooks = {} } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  if (sizeOf(file) > maxBytes) {
    hooks.afterSizeCheck?.();
    rotate(file, maxBytes, lockDir);
  }
  appendFileSync(file, `${line}\n`);
}

function sizeOf(file) {
  try {
    return statSync(file).size;
  } catch (e) {
    if (e.code === 'ENOENT') return 0; // missing file: nothing to rotate
    throw e;
  }
}

function rotate(file, maxBytes, lockDir) {
  const got = tryAcquire(LOCK_NAME, lockDir ? { dir: lockDir } : {});
  if (!got.acquired) return; // another writer is rotating (or the lock is unusable): just append
  try {
    if (sizeOf(file) > maxBytes) renameSync(file, `${file}.1`); // still big now that we hold the lock
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  } finally {
    release(got.lock);
  }
}
