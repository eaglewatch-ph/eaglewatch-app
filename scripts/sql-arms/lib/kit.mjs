// scripts/sql-arms/lib/kit.mjs
// Generic helpers shared by the three SA-corrections sql-arms specs
// (20261010100000-…-schema, 20261010100100-…-rpcs, 20261010100200-…-guarded-trash).
// Spec-specific fixtures and payloads stay in the specs; only what is identical across them lives here.
// verify-sql-arms.mjs lists scripts/sql-arms/*.mjs non-recursively, so this folder is never run as a spec.
// replay-ok: Disposable SQL test helpers with synthetic rows, not a migration generator.
import fs from 'node:fs'

// The text between two marker lines of a file (both lines included).
export function slice(file, from, to) {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const a = lines.findIndex((l) => l.includes(from))
  const b = lines.findIndex((l, i) => i >= a && l.includes(to))
  if (a === -1 || b === -1) throw new Error(`payload markers ${from} / ${to} not found in ${file}`)
  return lines.slice(a, b + 1).join('\n')
}

// anchored at line start: a commented-out lock line ("-- PERFORM ..." or "/* PERFORM ...") must never satisfy a sanity check on it
export const LOCK_RE = /^[ \t]*PERFORM pg_advisory_xact_lock\(hashtext\('sa_payroll_sa:'[^;]*\);/m

export const FN_HEAD = (name) => `CREATE OR REPLACE FUNCTION public.${name}(`

// Controls are text mutations of ONE function: `inFn` replaces the first match inside that function's text of `source`
// only (apply is defined before revert, so a bare source.replace would silently always hit apply). It throws when the
// function, its closing "$$;" or the text to replace is missing, so a control can never be a silent no-op.
export const inFn = (source, name, from, to, label) => {
  const i = source.indexOf(FN_HEAD(name))
  if (i < 0) throw new Error(`control ${label}: function ${name} not found`)
  const head = source.slice(0, i)
  const afterHead = source.slice(i)
  // the function's own text only: up to its closing "$$;" (a text that exists only in a LATER function must not satisfy the sanity check)
  const close = afterHead.indexOf('\n$$;')
  if (close < 0) throw new Error(`control ${label}: closing "$$;" of ${name} not found`)   // never fall back to "the rest of the payload"
  const end = close + '\n$$;'.length
  const tail = afterHead.slice(0, end)
  const rest = afterHead.slice(end)
  const j = typeof from === 'string' ? tail.indexOf(from) : tail.search(from)
  if (j < 0) throw new Error(`control ${label}: text not found in ${name}`)
  const next = typeof from === 'string' ? tail.replace(from, () => to) : tail.replace(from, to)
  return head + next + rest
}

export const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`

// ---- session helpers -------------------------------------------------------------------------
export const asService = `RESET ROLE; SET ROLE service_role; SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);`
export const asAuth = (n) => `RESET ROLE; SET ROLE authenticated; SELECT set_config('request.jwt.claims', '{"sub":"${id(n)}","role":"authenticated"}', false);`
// RESET ROLE alone would leave an 'authenticated' claim behind, and the guards key on the claim.
export const asPostgres = `RESET ROLE; SELECT set_config('request.jwt.claims', '', false);`
// IS NOT TRUE, not NOT (...): a NULL comparison (a column that should have been set) must fail the arm, not pass it.
export const assert = (cond, msg) => `DO $t$ BEGIN IF (${cond}) IS NOT TRUE THEN RAISE EXCEPTION '${msg}'; END IF; END $t$;`
