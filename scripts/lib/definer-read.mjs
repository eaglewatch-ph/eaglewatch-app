// What a `security_definer_grant_audit()` result actually proves.
//
// scripts/audit-definer-drift.mjs is the ONLY job in this repo that reads live
// production's catalog, and it reads it to answer a security question: is a
// function the migrations revoked still callable by anon? It answered that
// question from `data ?? []`, and an empty list walks the whole comparison
// loop zero times — so every arm reports nothing, `failed` stays false, the
// job exits 0, and the "Clear the drift issue" step closes any open finding.
//
// That is the same shape as scripts/lib/checks-read.mjs, one layer up: there a
// failed `gh` read became "no checks reported", here a successful CALL that
// returns nothing becomes "production is clean". supabase-js only sets `error`
// when the request itself failed; a request that succeeds and returns zero rows
// is, to the client, indistinguishable from a database with nothing to report.
//
// THE FLOOR IS SELF-IDENTIFYING, NOT A MAGIC NUMBER. The RPC selects every
// `prosecdef` function with `prokind = 'f'` in `public` — and the RPC is itself
// a SECURITY DEFINER function in `public` (20260907102000). So a read that ran
// as written CANNOT come back without it. Its absence does not mean "prod has
// few functions"; it means the rows in hand are not describing the database we
// just called. No count to keep in step with the schema, and nothing to rot.
//
// 🚨 WHY THIS FAILS RATHER THAN SKIPS, unlike checks-read.mjs. There, an
// unreadable read would have produced a false ACCUSATION, so declining to judge
// was the safe direction. Here an unreadable read produces a false ALL-CLEAR on
// a security guard, and it clears the tripwire issue on its way out. The safe
// direction is inverted: a prod reader that has gone blind must be as loud as a
// prod reader that found drift. Same principle — a tool result is not a fact
// about the remote resource — applied to the case where silence is the danger.

/** The RPC's own name; it must appear in its own output. See above. */
export const AUDIT_FUNCTION_NAME = 'security_definer_grant_audit'

/**
 * @typedef {object} DefinerRead
 * @property {'read'|'unreadable'} verdict
 * @property {Array<object>} rows   the rows to judge; [] unless verdict is 'read'
 * @property {string} detail        why it was unreadable, '' otherwise
 */

/**
 * Classify one `supabase.rpc('security_definer_grant_audit')` result. Pure — the
 * caller does the I/O and owns the exit code.
 *
 * @param {object} args
 * @param {{message?: string}|null} [args.error]  supabase-js error, if any
 * @param {unknown} [args.data]                   supabase-js data, if any
 * @returns {DefinerRead}
 */
export function classifyDefinerRead({ error = null, data = null } = {}) {
  if (error) {
    return { verdict: 'unreadable', rows: [], detail: error.message ?? String(error) }
  }

  if (!Array.isArray(data)) {
    return {
      verdict: 'unreadable',
      rows: [],
      detail: `expected a list of rows, got ${data === null ? 'null' : typeof data}`,
    }
  }

  // Stated separately from the check below only so the message can say which of
  // the two happened; both mean the same thing and both must fail.
  if (data.length === 0) {
    return {
      verdict: 'unreadable',
      rows: [],
      detail:
        'the RPC returned zero rows, which is impossible for a read that ran as written — ' +
        `${AUDIT_FUNCTION_NAME}() is itself a SECURITY DEFINER function in public and always matches its own filter`,
    }
  }

  if (!data.some((row) => row?.bare_name === AUDIT_FUNCTION_NAME)) {
    return {
      verdict: 'unreadable',
      rows: [],
      detail:
        `${data.length} row(s) came back but none of them is ${AUDIT_FUNCTION_NAME} itself — ` +
        'the result is not describing the database this call was made against',
    }
  }

  return { verdict: 'read', rows: data, detail: '' }
}
