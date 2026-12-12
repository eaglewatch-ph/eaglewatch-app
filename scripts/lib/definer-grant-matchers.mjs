// Matchers and pure text helpers for the SECURITY DEFINER grant guard
// (`scripts/check-definer-function-grants.mjs` / `npm run lint:definer-grants`).
//
// They live in their own module for the same reason `view-invoker-matchers.mjs`
// does: **this guard's bugs are silent by construction.** It exists to catch a
// new SECURITY DEFINER function shipping without an explicit REVOKE, and a
// matcher that fails to see a `CREATE FUNCTION` at all prints the exact same
// "check-definer-function-grants: OK" as a guard that inspected every statement.
//
// The comment stripper is imported from `view-invoker-matchers.mjs` rather than
// re-implemented. It is string-, dollar-quote- and nesting-aware, and getting
// it right is most of the difficulty here — a plpgsql body is one big
// `$$ … $$` literal that routinely contains `--` and `/*`, and a second copy
// would be a second thing to get wrong. Reusing it also means this guard
// inherits any future fix to it.
//
// WHAT THE RULE IS. A function marked SECURITY DEFINER bypasses RLS. This
// database carried a pg_default_acl entry that GRANTed EXECUTE to `anon` and
// `authenticated` on every new function in `public` (removed by 20260907130000),
// and Postgres hardwires `PUBLIC=EXECUTE` onto one no matter what that table
// says — the default ACL is MERGED onto `acldefault('f', owner)` = `{owner=X, =X}`
// ADD-only, so PUBLIC always lands,
// so the safe state is NOT the default: unless the creating migration revokes
// it by hand, the function ships callable by the key in the browser bundle.
// PR #1043 and 20260907100000 closed 33 functions that shipped exactly that way.
//
// WHAT THIS GUARD CANNOT DO. It reads migration TEXT, so it only proves the
// repository is right. It would NOT have caught the June miss:
// 20260601140000_advisor_function_hardening.sql is correct in the repo and
// simply never took effect on production — 37 of its 40 functions are still
// open there. Only a check that reads production's real catalog can see that,
// which is why the drift check (`npm run audit:definer-drift`) exists alongside
// this one. This guard stops the NEXT one being written; that one finds the
// ones already live.
//
// TRIGGER FUNCTIONS ARE EXEMPT, and this is a verified exemption rather than a
// convenience. Postgres refuses a direct call to a `RETURNS trigger` function
// regardless of privilege — checked against production:
//     SELECT public.handle_new_user();
//     -- 0A000: trigger functions can only be called as triggers
// It is raised before any body runs and even when the caller is the owner, so
// an EXECUTE grant on one buys an attacker nothing and there is no exposure to
// revoke. Including them would make the guard fire on nearly every migration
// that adds a trigger, and a noisy guard is one people learn to skip.
// `RETURNS event_trigger` is exempt for the same reason.

// OPT-OUT. A migration that only does CREATE OR REPLACE on a function an earlier
// migration already locked needs no REVOKE — a replace PRESERVES privileges (a
// DROP + CREATE is what resets them), and the text alone cannot tell the two
// situations apart. Rather than let that become a false positive people learn to
// work around, such a file opts out in place, per function, with a reason:
//
//     -- definer-grant-ok: compute_deployment_stats — CREATE OR REPLACE only;
//     -- locked by 20260907100000 and a replace preserves privileges.
//
// The reason is mandatory (the pattern requires text after the dash) and there is
// no central allowlist to fall out of date. Do NOT use it for a genuinely new
// function, or for a DROP + CREATE — both really do ship open.

// MEASURED AND STILL OPEN, 2026-09-07 — recorded so nobody re-derives them:
//   * A migration file whose name carries no 14-digit stamp is skipped by the
//     guard's file filter entirely. Left alone because `lint:migrations` is the
//     gate for that and names the file ("no leading version prefix"); closing
//     it here would duplicate a backstop that already works.
//   * A revoke issued DYNAMICALLY (`EXECUTE format('REVOKE … %s', reg)`) is
//     unreadable — the name is in a variable. Not closable by any text scan;
//     such a migration opts out in place. The header used to CLAIM this worked;
//     the claim is now corrected rather than pretended to.
//   * A SECURITY DEFINER function CREATEd by `EXECUTE` inside a DO block is not
//     seen: bodies are blanked (blankQuotedBodies), so its header never reaches
//     the matcher. This one is SILENT here, not false-red. Measured 2026-09-30:
//     the corpus EXECUTEs 17 function definitions (11 stats-RPC live-body edits,
//     6 grant probes) and none is SECURITY DEFINER. Backstopped on the live side
//     by audit-definer-drift.mjs (every prod definer, weekly) and the born-closed
//     arms of verify:relation-grants. If one is ever written, read it the way
//     plan-cache-matchers.mjs `dynamicCreateEvents` does.
//
// The first two are false-RED / backstopped, not silent; the third is silent here
// and backstopped only by the catalog checks.

import { stripSqlComments } from './view-invoker-matchers.mjs'

/**
 * Split already-comment-stripped SQL into top-level statements on `;`.
 *
 * Dollar-quote aware, because a plpgsql body is full of semicolons and a naive
 * split would chop one `CREATE FUNCTION` into a dozen fragments — losing the
 * `SECURITY DEFINER` clause that usually sits AFTER the body's closing `$$`.
 * That failure is silent: the fragments simply never match the pattern.
 */
function splitStatements(code) {
  const out = []
  let start = 0
  let i = 0
  while (i < code.length) {
    if (code[i] === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(code.slice(i))
      if (m) {
        const delim = m[0]
        const end = code.indexOf(delim, i + delim.length)
        i = end === -1 ? code.length : end + delim.length
        continue
      }
    }
    if (code[i] === "'" || code[i] === '"') {
      const q = code[i]
      i++
      while (i < code.length) {
        if (code[i] === q) {
          if (code[i + 1] === q) { i += 2; continue }
          i++
          break
        }
        i++
      }
      continue
    }
    if (code[i] === ';') {
      out.push(code.slice(start, i))
      start = i + 1
    }
    i++
  }
  if (start < code.length) out.push(code.slice(start))
  return out
}

/** The bare, unqualified, unquoted name — `public."f_x"` -> `f_x`. */
function bareName(name) {
  return name.replace(/"/g, '').split('.').pop().toLowerCase()
}

/**
 * Blank every quoted BODY in `text` — dollar-quoted regions and single-quoted
 * string literals — preserving length and newlines so an index into the result
 * still points at the same byte of the input.
 *
 * 🚨 This is what separates a function's SIGNATURE from its BODY, and both of
 * the clauses this module reads live in the signature while routinely appearing
 * as prose or dynamic SQL inside the body:
 *   * `RETURNS TRIGGER` is the exemption. A plpgsql function that BUILDS a
 *     trigger function (`EXECUTE 'CREATE FUNCTION … RETURNS trigger …'`) is not
 *     itself a trigger function, and exempting it hid a live definer RPC —
 *     measured as a silent fail-open before this existed.
 *   * `SECURITY DEFINER` must still be found when it sits AFTER the body's
 *     closing `$$`, which is the more common spelling, so the body is BLANKED
 *     rather than truncated at.
 * Single-quoted literals go too: `AS 'select 1'` is a body like any other, and
 * `SET search_path TO 'public'` is not a clause anybody reads here.
 */
function blankQuotedBodies(text, { dollar = true } = {}) {
  const out = text.split('')
  let i = 0
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' '
  }
  while (i < text.length) {
    if (text[i] === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))
      if (m) {
        const delim = m[0]
        const end = text.indexOf(delim, i + delim.length)
        const stop = end === -1 ? text.length : end + delim.length
        // `dollar: false` steps OVER a dollar-quoted region without blanking
        // it. table-grant-matchers.mjs needs that: a `CREATE TABLE` issued from
        // a DO block IS in scope there by documented design, so the same text
        // its `findCreatedTables` reads must stay readable to `hasGrant`.
        if (dollar) blank(i + delim.length, stop - delim.length)
        i = stop
        continue
      }
    }
    if (text[i] === "'") {
      const start = i
      i++
      while (i < text.length) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") { i += 2; continue }
          i++
          break
        }
        i++
      }
      blank(start + 1, i - 1)
      continue
    }
    i++
  }
  return out.join('')
}

/** Every `CREATE [OR REPLACE] FUNCTION` head in one statement, as index + name. */
function createFunctionHeads(statement) {
  const re = /create\s+(?:or\s+replace\s+)?function\s+([a-z0-9_."]+)\s*\(/gi
  const heads = []
  let m
  while ((m = re.exec(statement)) !== null) heads.push({ at: m.index, name: bareName(m[1]) })
  return heads
}

/**
 * Every function CREATEd in one statement, with the two facts the rule turns on.
 *
 * 🚨 `matchAll`, not `exec`, and sliced PER FUNCTION. One statement really can
 * create several functions — a `DO $$ … $$` block is a single statement to
 * `splitStatements` (its inner `;` are inside the dollar quote), and the repo's
 * own house style issues dynamic DDL from one. Reading only the first head let
 * every later function through unchecked, which is silent. The sibling
 * `findCreatedTables` in table-grant-matchers.mjs already had this right and
 * says why; this is the same rule.
 *
 * Each function is judged over its OWN slice — from its head to the next head —
 * so a `SECURITY DEFINER` belonging to one is never attributed to a plainly
 * invoker one declared after it.
 */
function findCreatedFunctions(statement) {
  const heads = createFunctionHeads(statement)
  return heads.map((h, i) => {
    const end = i + 1 < heads.length ? heads[i + 1].at : statement.length
    // Signature only: see blankQuotedBodies. `external security definer` is the
    // SQL-standard spelling and `security` may be split from `definer` by a
    // newline, which `\s+` already crosses.
    const sig = blankQuotedBodies(statement.slice(h.at, end))
    return {
      name: h.name,
      isDefiner: /\bsecurity\s+definer\b/i.test(sig),
      isTrigger: /\breturns\s+(trigger|event_trigger)\b/i.test(sig),
    }
  })
}

/**
 * Every `CREATE [OR REPLACE] FUNCTION <name>` in one statement that is marked
 * SECURITY DEFINER and is not a trigger / event-trigger function.
 */
function findDefinerFunctions(statement) {
  return findCreatedFunctions(statement)
    .filter((f) => f.isDefiner && !f.isTrigger)
    .map((f) => f.name)
}

/**
 * Every function this file turns into a definer OUT OF BAND —
 * `ALTER FUNCTION public.f(uuid) SECURITY DEFINER;` as its own statement.
 *
 * Legal SQL and the only way to make an existing function definer without
 * restating its body. Read from the whole file rather than per statement,
 * because the ALTER and the CREATE are by definition different statements: a
 * CREATE with no inline `SECURITY DEFINER` carries no trace of what the ALTER
 * will do to it, so judging the CREATE alone reported nothing at all.
 */
function findAlterDefinerFunctions(code) {
  const out = new Set()
  const re = /alter\s+function\s+([a-z0-9_."]+)\s*\([^)]*\)([\s\S]*?);/gi
  let m
  while ((m = re.exec(code)) !== null) {
    if (/\bsecurity\s+definer\b/i.test(m[2])) out.add(bareName(m[1]))
  }
  return out
}

/**
 * Does this file contain an explicit REVOKE of EXECUTE on `fnName` from
 * PUBLIC?
 *
 * PUBLIC specifically, not "any of PUBLIC / anon / authenticated" as this rule
 * read until 20260907130000. Postgres hardwires `PUBLIC=EXECUTE` onto every new
 * function — `acldefault('f', owner)` is `{owner=X, =X}`, and
 * `get_user_default_acl()` MERGES the pg_default_acl rows onto that ADD-only, so
 * no `ALTER DEFAULT PRIVILEGES` can take the PUBLIC grant away. A migration that
 * revokes only from `anon` therefore closes nothing at all: anon still reaches
 * the function through PUBLIC, and so does every signed-in account. Before
 * 20260907130000 that shape was merely insufficient; now that the default ACL no
 * longer names anon and authenticated, `FROM PUBLIC` is the ONLY revoke that
 * moves a new function's privilege, which is why it is the one required here.
 *
 * Matched on the BARE function name, not the full signature: a
 * `REVOKE ... ON FUNCTION public.f_x(uuid, date)` must satisfy a
 * `CREATE FUNCTION f_x(p_id uuid, p_day date)`, and reproducing Postgres's
 * argument-type resolution in a regex would be its own silent-bug factory.
 * Grep-grade by design, like every other guard in scripts/.
 *
 * 🚨 A DYNAMIC revoke is NOT readable, and this used to claim the opposite.
 * The house style is `EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',
 * reg)` inside a `DO $$ … $$` loop — the function name is in a VARIABLE, so it
 * is not in the file's text at all and no amount of scanning will find it. The
 * old claim ("the whole file is searched as text, so a mention of the name
 * inside a REVOKE counts") was measured false: the name follows the `FROM` in
 * that spelling, and in the loop form it never appears. A migration that
 * revokes dynamically must opt out in place, per function, with a reason.
 */
function hasExplicitRevoke(code, fnName) {
  return grantRevokeEvents(code).some(
    (e) => e.action === 'revoke' && e.role === 'public' && e.fnName === fnName,
  )
}

/** The finding message for one unlocked function — identical to what the guard prints. */
function reasonFor(fnName) {
  return (
    `CREATE FUNCTION ${fnName} is SECURITY DEFINER (it bypasses RLS) but this ` +
    `migration never revokes EXECUTE from PUBLIC. Postgres hardwires ` +
    `PUBLIC=EXECUTE onto every new function and no default-privileges setting ` +
    `can remove it, so it would ship callable by the anon key in the browser ` +
    `bundle and by every signed-in account. Revoking from anon/authenticated alone does ` +
    `NOT count \u2014 they still reach it through PUBLIC. ` +
    `Add, in this same file:\n` +
    `      REVOKE EXECUTE ON FUNCTION public.${fnName}(<argtypes>) FROM PUBLIC, anon, authenticated;\n` +
    `      GRANT  EXECUTE ON FUNCTION public.${fnName}(<argtypes>) TO service_role;\n` +
    `    Keep 'authenticated' only if a page calls it as the logged-in user. ` +
    `Never add auth.uid() to the body instead — it is NULL under the service role.`
  )
}

/**
 * Judge every SECURITY DEFINER `CREATE FUNCTION` in one migration file's SQL.
 *
 * Pure — no filesystem, no `process.exit` — so a test can drive the rule with a
 * synthetic SQL string. Returns one entry per definer function found, in file
 * order; `ok` is true when the same file revokes EXECUTE FROM PUBLIC (see
 * `hasExplicitRevoke` for why anon / authenticated alone do not count).
 */
function analyzeMigrationSql(sql) {
  // Read the opt-out from the RAW text, before comments are stripped — the
  // marker IS a comment. In-place with a mandatory reason, matching
  // `-- replay-ok:` and `// authz-ok:`; there is deliberately no central
  // allowlist to drift out of date.
  const optedOut = optOuts(sql)
  const code = stripSqlComments(sql)
  const results = []
  const seen = new Set()
  // Out-of-band definer-ization is a FILE-level fact: the ALTER is by
  // definition a different statement from the CREATE.
  const alteredToDefiner = findAlterDefinerFunctions(code)
  for (const statement of splitStatements(code)) {
    for (const fn of findCreatedFunctions(statement)) {
      if (fn.isTrigger) continue
      if (!fn.isDefiner && !alteredToDefiner.has(fn.name)) continue
      if (seen.has(fn.name)) continue
      seen.add(fn.name)
      const ok = hasExplicitRevoke(code, fn.name) || optedOut.has(fn.name)
      results.push({ fnName: fn.name, ok, reason: ok ? '' : reasonFor(fn.name) })
    }
  }
  return results
}

/**
 * The in-place opt-out markers, read from the RAW text — the marker IS a
 * comment, so it must be collected before comments are stripped.
 *
 * Deliberately identical in shape to `optOuts` in table-grant-matchers.mjs.
 * The two guards are siblings and used to disagree about what a marker looks
 * like, which is a trap rather than a policy: this one accepted a colon
 * separator its sibling rejected, its sibling accepted an EN dash this one
 * rejected, neither read a `/* … *␘/` block comment, and only the sibling
 * normalised a schema-qualified name. Every one of those was measured as a
 * false red — the marker is there, correctly spelled, and reads as absent.
 *
 * 🚨 The `(?!\*\/)` is the #1041 lesson and is why this cannot be a bare `\S`:
 * without it a reasonless `/* definer-grant-ok: f — *␘/` satisfies the
 * mandatory-reason rule with the comment TERMINATOR, and the one property that
 * makes opt-outs auditable is that a reviewer can grep them and read the whys.
 *
 * 🚨 And it is why every gap here is `[^\S\n]` (horizontal whitespace only)
 * rather than `\s`. With `\s` the separator search runs past the end of the
 * line, so a reasonless
 *
 *     -- definer-grant-ok: f
 *     -- any comment at all on the next line
 *
 * was accepted: the NEXT comment's own `--` supplied both the separator and the
 * non-space character the mandatory reason is checked with, and in a migration
 * there is essentially always a next comment line. Same defect as the `*␘/`
 * one above, one line further down. Measured 2026-09-08 while writing the
 * sibling plan-cache guard, which had inherited it verbatim. Tightening this
 * removes only false acceptances — a real marker puts its reason on its own
 * line.
 */
function optOuts(sql) {
  const out = new Set()
  const re = /(?:--|\/\*)[^\S\n]*definer-grant-ok:[^\S\n]*([A-Za-z0-9_."]+)[^\S\n]*[-—–:][^\S\n]*(?!\*\/)\S/g
  let m
  while ((m = re.exec(sql)) !== null) out.add(bareName(m[1]))
  return out
}


/**
 * Every EXECUTE grant/revoke event in one migration file, in file order, as
 * `{ action, fnName, role }` triples over the roles that matter (public, anon,
 * authenticated).
 *
 * The drift check needs this because "the repo revokes it" is not one bit per
 * function — it is one bit per (function, ROLE). The lockdown migrations keep
 * `authenticated` on the seven functions admin pages call as the logged-in user
 * while closing `anon`, so a check that collapses the two reports every one of
 * them as drift, forever. A drift report with standing false positives is a
 * drift report nobody reads.
 *
 * `code` must already be comment-stripped, so a commented-out REVOKE never
 * counts. Statements are matched individually and a single statement may name
 * several functions and several roles, which is the house style:
 *     REVOKE EXECUTE ON FUNCTION public.f(uuid) FROM PUBLIC, anon, authenticated;
 *     GRANT  EXECUTE ON FUNCTION public.f(uuid) TO authenticated, service_role;
 */
function grantRevokeEvents(code) {
  const events = []
  for (const statement of splitStatements(code)) {
    // 🚨 ANCHORED at the start of a statement: only a statement that IS a
    // GRANT or a REVOKE produces events. The old form scanned the whole file
    // for the word and then allowed 400 characters of `[\s\S]` — which crosses
    // semicolons — before each of `execute`, the function name, and
    // `FROM <role>`. So an unrelated REVOKE, a GRANT naming this function, and
    // a LATER statement's `FROM` satisfied it with no revoke of this function
    // anywhere in the file (silent fail-open); on the real corpus two functions
    // read as revoked off a `FROM public.audit_log` and a `$$delete from
    // public…$$` in a following statement. The anchor alone answers both, and
    // it also answers every `revoke`/`grant` living inside a dollar-quoted body
    // — a `SELECT cron.schedule(…, $$revoke …$$)` is not a REVOKE statement.
    // Blanking bodies here as well was tried and REMOVED: the positive control
    // proved no arm could kill it once the anchor was in place.
    const m = /^\s*(revoke|grant)\b([\s\S]*)$/i.exec(statement)
    if (!m) continue
    const action = m[1].toLowerCase()
    const body = m[2]
    // 🚨 `ALL` counts. `REVOKE ALL ON FUNCTION f() FROM PUBLIC` is EXECUTE — it
    // is the only privilege a function has — and this repo writes it 96 times
    // against 182 `REVOKE EXECUTE`. Requiring the literal word `execute` made
    // every one of those unreadable: the guard reported a correctly-locked new
    // function as unlocked (loud), and `repoClaimedState` recorded NO CLAIM for
    // 15 definer functions, which the drift check can only file as tolerated
    // backlog — it reports drift `if (claim === 'closed')`, so a function the
    // repo closed and production reopened was exactly what it could not see.
    if (!/\b(execute|all)\b/i.test(body)) continue
    if (!/\bfunction\b/i.test(body)) continue

    // The role list is whatever follows FROM (revoke) / TO (grant).
    const tail = action === 'revoke'
      ? /\bfrom\b([\s\S]*)$/i.exec(body)
      : /\bto\b([\s\S]*)$/i.exec(body)
    if (!tail) continue
    const roles = []
    if (/\bpublic\b/i.test(tail[1])) roles.push('public')
    if (/\banon\b/i.test(tail[1])) roles.push('anon')
    if (/\bauthenticated\b/i.test(tail[1])) roles.push('authenticated')
    if (roles.length === 0) continue

    // Function names are everything before that tail that looks like `name(`.
    const head = body.slice(0, body.length - tail[1].length)
    const names = new Set()
    for (const n of head.matchAll(/\b([a-z_][a-z0-9_]*)\s*\(/gi)) {
      const name = n[1].toLowerCase()
      if (name === 'function' || name === 'execute') continue
      if (name === 'all' || name === 'privileges') continue
      names.add(name)
    }
    for (const fnName of names) for (const role of roles) events.push({ action, fnName, role })
  }
  return events
}

/**
 * Replay a whole migration history's grant/revoke events and return the state
 * the REPOSITORY claims: `Map<fnName, Map<role, 'open'|'closed'>>`.
 *
 * Later files win, which is the only reading that matches how Postgres actually
 * applied them: 20260601140000 revokes `authenticated` on
 * recalc_deviations_for_detachment, and 20260907100000 deliberately grants it
 * back because the Manpower Deviation page calls it as the logged-in user. The
 * repo's claim is the later one.
 *
 * `files` must be `[{ file, sql }]` already sorted by migration stamp.
 */
function repoClaimedState(files) {
  const state = new Map()
  const sources = new Map()
  for (const { file, sql } of files) {
    for (const { action, fnName, role } of grantRevokeEvents(sql)) {
      if (!state.has(fnName)) { state.set(fnName, new Map()); sources.set(fnName, new Map()) }
      state.get(fnName).set(role, action === 'revoke' ? 'closed' : 'open')
      sources.get(fnName).set(role, file)
    }
  }
  return { state, sources }
}

export {
  splitStatements,
  bareName,
  blankQuotedBodies,
  findCreatedFunctions,
  findAlterDefinerFunctions,
  optOuts,
  findDefinerFunctions,
  hasExplicitRevoke,
  grantRevokeEvents,
  repoClaimedState,
  reasonFor,
  analyzeMigrationSql,
}
