// Matchers for `npm run lint:serialization-raise`
// (`scripts/check-serialization-raise.mjs`).
//
// THE RULE: no function in this database may hand a RETRYABLE SQLSTATE to its
// caller as an application signal. In practice that means `40001`
// (serialization_failure) and `40P01` (deadlock_detected), by code or by
// condition name.
//
// WHY. `dar_save_entry_locked` used `RAISE … USING ERRCODE = '40001'` to report
// an optimistic-lock conflict — a perfectly reasonable-looking choice, since
// the docs describe 40001 as the code a client should retry on. PostgREST
// agreed, and retried it WITHOUT BOUND: from 2026-09-04 to 2026-09-10 eleven of
// its backends re-issued the statement in fresh transactions ~13ms apart and
// kept going for six days after the browser that started them had gone,
// pinning production CPU while 98.5% of every transaction on the database was a
// rollback. The application had made about fifteen requests. Only 40001 looped —
// 22007 and 23505 on the same function in the same window occur 3-8 times and
// never repeat, so the retry is specific to this class.
// See docs/ship-reports/2026-09-11-dar-conflict-storm-audit-review.html.
//
// A GENUINE serialization failure raised by Postgres itself is fine and is what
// the code is for. This guard is about a hand-written RAISE: an optimistic lock
// should return a conflict FLAG on a committed transaction (which is what
// 20260911090000 changed it to), not abort with a code that invites a retry.
//
// SCOPE: `supabase/migrations/*.sql`. Comments are stripped first via the
// hardened `stripSqlComments` from view-invoker-matchers.mjs, so a migration
// that DISCUSSES the incident — several do, including the one that fixed it,
// which quotes the old RAISE verbatim in its header — is not flagged for
// talking about it.

import { stripSqlComments } from './view-invoker-matchers.mjs'

/** The SQLSTATEs that mean "transient, retry me" to every layer above Postgres. */
export const RETRYABLE_SQLSTATES = Object.freeze({
  40001: 'serialization_failure',
  '40P01': 'deadlock_detected',
})

// Codes and condition names are interchangeable wherever plpgsql accepts a
// SQLSTATE, so both spellings have to be matched.
const CODES = '40001|40P01|serialization_failure|deadlock_detected';

/**
 * The three plpgsql spellings that attach a SQLSTATE to a RAISE:
 *
 *   1. `RAISE … USING ERRCODE = '40001'`   — the option form (what shipped)
 *   2. `RAISE EXCEPTION SQLSTATE '40001'`  — the SQLSTATE form
 *   3. `RAISE EXCEPTION serialization_failure` — the bare condition-name form
 *
 * `\s*` (not `[^\S\n]*`) between tokens is deliberate here: a RAISE is routinely
 * wrapped across lines, and unlike an opt-out marker's mandatory-reason check
 * there is nothing on the next line that could satisfy this by accident.
 *
 * The RAISE *level* is deliberately NOT parsed. `USING ERRCODE` can sit many
 * lines below its RAISE keyword, so associating the two is fragile, and there
 * is no legitimate use of these codes in this codebase at any level — a
 * deliberate non-EXCEPTION use can take the opt-out.
 */
const PATTERNS = [
  { kind: 'errcode-option', re: new RegExp(String.raw`\bERRCODE\s*=\s*'(${CODES})'`, 'gi') },
  { kind: 'sqlstate-form', re: new RegExp(String.raw`\bRAISE\s+(?:[A-Za-z_]+\s+)?SQLSTATE\s*'(${CODES})'`, 'gi') },
  { kind: 'condition-name', re: new RegExp(String.raw`\bRAISE\s+(?:[A-Za-z_]+\s+)?(serialization_failure|deadlock_detected)\b`, 'gi') },
]

/**
 * File-level opt-out: `-- serialization-raise-ok: <function> — <why>`.
 *
 * Subject AND reason are both mandatory. Every gap is `[^\S\n]` — horizontal
 * whitespace only — because `\s` matches a NEWLINE, which let the separator
 * search run off the end of the line so that the NEXT comment's own `--`
 * supplied both the separator and the non-space character the reason is checked
 * with. Every migration has a comment on the following line, so the reason was
 * never actually mandatory. That fail-open shipped in three guards at once and
 * was fixed in PR #1081; this regex is copied from the fixed shape in
 * table-grant-matchers.mjs / definer-grant-matchers.mjs rather than re-derived.
 * The `(?!\*\/)` stops a block-comment terminator from being the "reason".
 */
const OPT_OUT_RE =
  /(?:--|\/\*)[^\S\n]*serialization-raise-ok:[^\S\n]*([A-Za-z0-9_."]+)[^\S\n]*[-—–:][^\S\n]*(?!\*\/)\S/g

export function optOuts(sql) {
  const found = []
  for (const m of sql.matchAll(OPT_OUT_RE)) found.push(m[1])
  return found
}

function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') line++
  return line
}

/**
 * Every retryable-SQLSTATE raise in one migration's SQL.
 *
 * `stripSqlComments` blanks comments while preserving both length and newlines,
 * so indexes — and therefore the reported line numbers — still refer to the
 * original text.
 */
export function findRetryableRaises(sql) {
  const code = stripSqlComments(sql)
  const hits = []
  for (const { kind, re } of PATTERNS) {
    re.lastIndex = 0
    for (const m of code.matchAll(re)) {
      hits.push({
        kind,
        code: m[1].toLowerCase(),
        line: lineOf(code, m.index),
        text: m[0].replace(/\s+/g, ' ').trim(),
      })
    }
  }
  // One RAISE can satisfy two patterns (`RAISE EXCEPTION … USING ERRCODE`);
  // dedupe on line so it is counted once, which is what the baseline counts.
  const byLine = new Map()
  for (const h of hits) if (!byLine.has(h.line)) byLine.set(h.line, h)
  return [...byLine.values()].sort((a, b) => a.line - b.line)
}

/** Convenience for the tests: findings minus anything the file opted out of. */
export function analyzeMigrationSql(sql) {
  const raises = findRetryableRaises(sql)
  return { raises, optOuts: optOuts(sql), exempt: optOuts(sql).length > 0 }
}
