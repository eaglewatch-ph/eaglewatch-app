// The runner's sentinel (scripts/verify-sql-arms.mjs). psql can stop quietly mid-file with exit 0 — a `\q`, a
// COPY … FROM STDIN swallowing the rest, a runaway `\if` — and then a postcondition that never ran looks exactly like
// one that passed. Every ARM session therefore ends with a statement that only runs if psql got all the way through,
// and a session that prints no proof of it is reported as an error.
//
// THE PROOF IS A COMPUTED VALUE, NOT A STRING THE INPUT CONTAINS. psql can echo its input to stdout (`\set ECHO all`, even
// for lines it is skipping inside an unterminated `\if false`), so "the output contains the sentinel text" would pass a
// session that never executed it. The sentinel is `SELECT <a>::bigint * <b> AS sqlarms_sentinel;` with two random 6-digit
// integers per runner process; the judge needs a STDOUT line that is exactly the PRODUCT. An echoed line contains
// `a::bigint * b`, never the product, and stderr (where a NOTICE or an error goes) can never satisfy it.
// No quoted literal is used: a quoted sentinel appended after an open quote would CLOSE it and replace psql's own
// "unterminated quoted string" with a misleading syntax error.
//
// EVERY SESSION IS JUDGED ON ITS OWN. A real database error is recognised from STDERR only (psql writes
// `psql:<stdin>:N: ERROR:` there); stdout text that merely looks like an error (`\echo ERROR: expected denial`) never
// counts. A session with no real error and no product line is "sentinel missing" for THAT session and fails the arm no
// matter what another session of the same arm raised — an arm only passes a missing session when its `expectError`
// names the sentinel text itself (the runner's self-test arms).
import { randomInt } from 'node:crypto'

/**
 * A REAL database error on stderr. The runner always runs `psql -v ON_ERROR_STOP=1 -f -`, so every server error arrives as
 * `psql:<stdin>:N: ERROR:`; the prefix is MANDATORY. A bare `ERROR:` on stderr is text the SQL itself wrote there
 * (`\warn ERROR: expected denial` then `\q`) and must not satisfy an expectError arm.
 */
export const STDERR_ERROR_RE = /^psql:[^\n]*?:\d+: ERROR:/m
/** The runner's own kill notice (timeoutText) — appended by the runner, never by psql, so it has no psql prefix. */
export const TIMEOUT_ERROR_RE = /^ERROR:\s+TIMEOUT\b/m
export const SENTINEL_MISSING = 'SQLARMS: sentinel missing — the SQL did not run to its end (unterminated quote or dollar-quote?)'

/** @param {() => number} [rand] test seam; the runner uses the default (crypto.randomInt, 6 digits) */
export function makeSentinel(rand = () => randomInt(100_000, 1_000_000)) {
  const a = rand()
  const b = rand()
  return { a, b, product: String(BigInt(a) * BigInt(b)), sql: `SELECT ${a}::bigint * ${b} AS sqlarms_sentinel;` }
}

/** A bare `;` line first: a last statement written without its semicolon must not swallow the sentinel. */
export const withSentinel = (sql, sentinel) => `${sql}\n;\n${sentinel.sql}\n`

/** stdout has a line whose trimmed text is exactly the product (psql right-aligns a number: `  80779853376`). */
export const sentinelRan = (stdout, sentinel) => stdout.split('\n').some((line) => line.trim() === sentinel.product)

/**
 * The first error block of a text (`re` says what counts as an error line): from the `ERROR:` line up to (not including) its CONTEXT/STATEMENT/HINT/DETAIL/LINE
 * line. A RAISE can carry a MULTI-LINE message (this is how a postcondition reports every failure in one exception), so
 * the whole block is captured, not the first line. Returns null when the text holds no error.
 */
export function firstErrorBlock(text, re = STDERR_ERROR_RE) {
  const at = text.search(re)
  if (at === -1) return null
  return text
    .slice(at)
    .split('\n')
    .reduce((acc, l) => (acc.done || /^(CONTEXT|STATEMENT|HINT|DETAIL|LINE):/.test(l) ? { ...acc, done: true } : { ...acc, lines: [...acc.lines, l] }), { lines: [], done: false })
    .lines.join('\n').trim()
    .replace(/^psql:[^\n]*?:\d+: /, '')
}

/** stdout lines that merely LOOK like a database error are marked, so no text-based error search can mistake them for one. */
const defang = (stdout) => stdout.replace(/^(?=(psql:[^\n]*?:\d+: )?ERROR:)/gm, 'stdout> ')

/**
 * Judge one ARM session (single, pre, race_s1, race_s2, check).
 * @param {{ stdout: string, stderr: string, code: number, timedOut: boolean }} r  the psql process, streams kept apart
 * @param {string} timeoutText  '' or the `ERROR:  TIMEOUT …` block the runner appends for a killed session
 * @param {{ product: string }} sentinel
 * @param {boolean} bothStreams  race sessions report stdout+stderr always; single sessions add stderr only on failure (as before)
 * @returns {{ text: string, error: string|null, missing: boolean }}
 *   error   — the first REAL error (stderr or timeout), or null
 *   missing — no real error and no product line on stdout
 *   text    — what a human-readable log/NOTICE search reads: never contains a stdout-born `ERROR:`; when missing, ends with
 *             the `ERROR:  SQLARMS: sentinel missing …` line
 */
export function judgeSession(r, timeoutText, sentinel, bothStreams) {
  const stderrErr = firstErrorBlock(r.stderr)                       // psql-prefixed only
  const timeoutErr = firstErrorBlock(timeoutText, TIMEOUT_ERROR_RE)
  const showStderr = bothStreams || r.code !== 0 || r.timedOut || stderrErr !== null
  const base = `${defang(r.stdout)}${showStderr ? r.stderr : ''}${timeoutText}`
  const error = stderrErr ?? timeoutErr
  const missing = error === null && !sentinelRan(r.stdout, sentinel)
  return { text: missing ? `${base}\nERROR:  ${SENTINEL_MISSING}\n` : base, error, missing }
}

/** The text of one session as the judge reads it (see judgeSession). */
export const sessionOutput = (r, timeoutText, sentinel, bothStreams) => judgeSession(r, timeoutText, sentinel, bothStreams).text

/** Does this arm EXPECT the sentinel-missing outcome (the runner's self-test arms)? */
const targetsSentinel = (arm) => typeof arm.expectError === 'string' && arm.expectError.includes('sentinel missing')

/**
 * The first real error that is not acceptable, or undefined.
 *
 * INVARIANT: an arm passes only if its PRIMARY expected outcome was OBSERVED — the `expectError` text in the FIRST real error,
 * or (when `expectError` targets the sentinel) a session whose sentinel was actually missing, or a clean run for a pass arm.
 * `alsoExpect` only ever tolerates ADDITIONAL errors beside the primary; it never substitutes for it.
 *
 * @param {boolean} primaryIsMissingSentinel  the primary outcome was a missing sentinel that this call's caller OBSERVED, so no
 *   real error is the primary one and every real error must be an `expectError` / `alsoExpect` match. When false, the first
 *   real error IS the primary and must contain `expectError` itself, whatever `alsoExpect` says.
 */
function unexpectedErrors(arm, real, primaryIsMissingSentinel) {
  const also = [arm.alsoExpect ?? []].flat()
  const tolerated = (s) => also.some((a) => s.error.includes(a))
  if (primaryIsMissingSentinel) return real.find((s) => !s.error.includes(arm.expectError) && !tolerated(s))
  return real.find((s, i) => !s.error.includes(arm.expectError) && (i === 0 || !tolerated(s)))
}

/**
 * Judge one arm from its sessions. Pure: takes the recorded results, runs nothing.
 * @param {{ expect?: 'pass', expectError?: string, alsoExpect?: string | string[] }} arm
 * @param {{ name: string, r: object, timeout: string, bothStreams: boolean }[]} sessions  in run order
 * @param {{ product: string }} sentinel
 * @returns {{ ok: boolean, detail: string }}
 */
export function judgeArm(arm, sessions, sentinel) {
  const judged = sessions.map((s) => ({ name: s.name, timedOut: s.r.timedOut, ...judgeSession(s.r, s.timeout, sentinel, s.bothStreams) }))
  const missing = judged.filter((s) => s.missing)
  const real = judged.filter((s) => s.error !== null)

  // A killed session never ran to its end, so another session's expected error must not excuse it (same class as a
  // missing sentinel). Only an arm that expects the TIMEOUT itself may pass one.
  const timedOut = judged.filter((s) => s.timedOut)
  if (timedOut.length > 0 && !(typeof arm.expectError === 'string' && arm.expectError.includes('TIMEOUT'))) {
    return { ok: false, detail: timedOut.map((s) => `${s.name}: ${s.error}`).join('\n') }
  }

  // The three failure kinds never excuse one another:
  //   missing sentinel x real error — a session that quit is excused only by an arm that EXPECTS the sentinel text, and then
  //     every OTHER session's real error must still be expected (expectError / alsoExpect), exactly as in the normal path;
  //   missing sentinel x timeout    — a killed session fails the arm above unless the arm expects TIMEOUT, and an arm that
  //     expects TIMEOUT cannot excuse a quit session (it does not target the sentinel);
  //   real error x timeout          — a killed session fails the arm above, and an arm that expects TIMEOUT still needs
  //     every real error (the timeouts included) to be expected.
  if (missing.length > 0) {
    const detail = missing.map((s) => `${s.name}: ${SENTINEL_MISSING}`).join('\n')
    // Another session's expected error must never excuse a session that did not run to its end.
    if (!targetsSentinel(arm)) return { ok: false, detail }
    // ...and a session that quit as expected must never excuse another session's UNEXPECTED real error.
    const unexpected = unexpectedErrors(arm, real, true)
    if (unexpected) return { ok: false, detail: `${detail}\n${unexpected.name}: ${unexpected.error}` }
    return { ok: true, detail }
  }
  // Every session ran to its end or raised a real error: the first real error (real-error sessions only) is the arm's error.
  const errLine = real.length ? real[0].error : null
  if (arm.expect === 'pass') {
    const notice = judged.map((s) => s.text).join('\n').match(/^NOTICE:.*$/m)?.[0]
    const noticeAnywhere = notice ?? sessions.map((s) => s.r.stderr).join('\n').match(/^(psql:[^\n]*?:\d+: )?NOTICE:.*$/m)?.[0]?.replace(/^psql:[^\n]*?:\d+: /, '')
    return errLine === null ? { ok: true, detail: noticeAnywhere ?? 'no error' } : { ok: false, detail: errLine }
  }
  if (errLine === null) return { ok: false, detail: 'NO ERROR RAISED — this control is toothless' }
  // Several sessions may raise a real error (a race: one expected denial plus a deadlock). EACH must be the expected one —
  // comparing only the first would let the arm pass on s1's expected error while s2 hit something else entirely.
  // A RACE CONTROL legitimately has a CONSEQUENCE error too (s1 raises 'race did not happen', so s2's gate then raises 'race
  // setup: s1 never took the lock' and the check's assertion fails): the arm names those in `alsoExpect` (string | string[])
  // and only those are tolerated besides `expectError`. The FIRST real error must still be `expectError` itself.
  const wrong = unexpectedErrors(arm, real, false)
  if (wrong) return { ok: false, detail: real.length > 1 ? `${wrong.name}: ${wrong.error}` : wrong.error }
  return { ok: true, detail: errLine }
}

/**
 * A few lines saying WHY a spec failed, for the `--all` log right under its FAIL line. The full output is still replayed
 * at the bottom of the run, but verify kills a step that hits its time cap with SIGKILL, so a run cut short never gets
 * there (2026-10-13: 15 FAIL lines, zero reasons). The failed arms (`  ✗ <name>` plus the first `detailLines` lines of
 * their detail) first; output with no failed arm (the spec died before or between arms: a container that would not
 * start, a bad spec) falls back to its last non-empty lines. Never more than `maxLines`.
 */
export function failureGist(out, { maxLines = 8, detailLines = 2 } = {}) {
  const lines = String(out).split('\n')
  const picked = []
  for (let i = 0; i < lines.length && picked.length < maxLines; i++) {
    if (!/^\s*✗ /.test(lines[i])) continue
    picked.push(lines[i].trimEnd())
    for (let j = i + 1; j <= i + detailLines && j < lines.length && picked.length < maxLines; j++) {
      if (/^\s*[✓✗] /.test(lines[j]) || lines[j].trim() === '') break
      picked.push(lines[j].trimEnd())
    }
  }
  if (picked.length) return picked
  return lines.map((l) => l.trimEnd()).filter((l) => l.trim() !== '').slice(-Math.min(5, maxLines))
}
