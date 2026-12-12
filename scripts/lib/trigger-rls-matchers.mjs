// Matchers and pure model-building helpers for the trigger-RLS guard
// (`scripts/check-trigger-rls-writes.mjs` / `npm run lint:trigger-rls`).
//
// THE BUG THIS EXISTS TO CATCH (found 2026-08-27, fixed in PR #1003)
// A trigger function that is *not* `SECURITY DEFINER` runs its writes under the
// **caller's** RLS. If the table it writes to has RLS enabled but no policy for
// that command, the write matches **zero rows and returns no error** — Postgres
// does not warn, and plpgsql almost never checks `GET DIAGNOSTICS ROW_COUNT`.
//
// `awol_auto_offramp()` was SECURITY INVOKER and its `UPDATE public.awol_cases`
// no-opped for ~3 months. The tell that makes it so hard to find: `service_role`
// has `rolbypassrls`, so every cron / `createAdminClient()` path is immune. Only
// human-driven `authenticated` sessions hit it, so "let me check the cron" — the
// natural first move — goes nowhere.
//
// Split into its own module for the reason every guard in this repo now is:
// **a matcher that matches nothing prints the same cheerful OK as a matcher that
// inspected every statement** (see `reference_static_guards_fail_silently` /
// PRs #953–#963). `scripts/__tests__/trigger-rls-matchers.test.ts` is
// deliberately mostly `expect(...).toBe(false)` — what must NOT satisfy each
// matcher — and `check-trigger-rls-writes.mjs --stats` prints the model's
// cardinalities so a silent collapse to zero is visible.
//
// THE SECOND BUG, FOUND 2026-09-07 BY AUDITING THIS GUARD'S OWN MATCHERS
// `IDENT` matched a quoted name as `"?<bare>"?` — so only a name that is ALSO a
// legal bare identifier could be read. Two consequences, opposite polarities:
//
//   • LIVE, and silent. This repo names policies `"clients: admin write"`. The
//     colon and the space made **189** CREATE POLICY statements unparseable, so
//     55 correctly-policied tables read as writeless. That was not diagnosed as
//     a matcher bug at the time — it was absorbed into a 55-entry
//     `writePolicyOutOfBand` suppression list in trigger-rls-oob.json, whose own
//     header warns that an entry there "creates a permanent blind spot". All 55
//     are removed with this fix and the model's writeless set is unchanged (52).
//   • LATENT. A quoted SCHEMA — `"public"."t"`, what pg_dump and the Supabase
//     SQL editor emit — matched `"public"` and stopped at the dot, so the RLS
//     bit, the write target and the trigger binding each vanished from the model
//     and a real finding disappeared with the guard still printing OK. No
//     migration uses that spelling today; the next one written in the SQL editor
//     would have.
//
// Measured as CONTROL/ABSENT/EXOTIC triples against the real guard rather than
// argued from the regex — see reference_guard_matcher_marker_blindness.
//
// GREP-GRADE, AND HONEST ABOUT IT. This models `supabase/migrations/` as a
// replay: statements are applied in stamp order and later ones supersede
// earlier ones (a `CREATE OR REPLACE FUNCTION` rebinds the security flag, a
// `DROP POLICY` removes a write policy, `DISABLE ROW LEVEL SECURITY` clears the
// RLS bit). It is not a Postgres parser. Two consequences worth stating:
//   * dynamic writes (`EXECUTE format('UPDATE %I …')`) are matched only when the
//     table name is literal in the format string;
//   * anything created outside a migration is invisible. The model is
//     cross-checked against the live catalog — see the guard's header.

import { stripSqlComments } from './view-invoker-matchers.mjs'

/** SQL keywords that can never be a table name — see `extractWrites`. */
const NOT_A_TABLE = new Set([
  'set',
  'of',
  'nowait',
  'skip',
  'locked',
  'cascade',
  'restrict',
  'no',
  'null',
  'nothing',
  'select',
  'values',
  'where',
  'from',
  'into',
  'and',
  'or',
  'not',
  'exists',
  'returning',
  'share',
  'key',
])

/**
 * Normalise a possibly schema-qualified, possibly quoted SQL identifier to its
 * bare lower-cased tail: `public."Awol_Cases"` -> `awol_cases`.
 *
 * The whole model keys on bare names, so a migration that writes
 * `UPDATE awol_cases` and one that writes `UPDATE public.awol_cases` describe
 * the same table. That is safe here because this repo has exactly one
 * application schema (`public`); a `pg_temp` / `extensions` object sharing a
 * bare name with a public table would be conflated, and there are none.
 */
function bareName(ident) {
  if (!ident) return ''
  return ident.replace(/"/g, '').split('.').pop().toLowerCase()
}

/**
 * Split already-comment-stripped SQL into top-level statements on `;`,
 * respecting string literals, quoted identifiers and dollar-quoted bodies.
 *
 * Dollar-quoting is the whole point: a plpgsql function body is *full* of
 * semicolons, and a naive `sql.split(';')` shreds every `CREATE FUNCTION` in
 * the repo into fragments — which would make `securityDefiner` (a clause that
 * sits *after* the body) unfindable and quietly report every definer function
 * as an invoker one. That is a false-POSITIVE storm rather than a silent pass,
 * but it is still the same class of bug.
 *
 * Returns statements with their original text (trimmed), empty ones dropped.
 */
function splitStatements(code) {
  const out = []
  let start = 0
  let i = 0
  while (i < code.length) {
    const c = code[i]
    if (c === "'" || c === '"') {
      i++
      while (i < code.length) {
        if (code[i] === c) {
          if (code[i + 1] === c) {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      continue
    }
    if (c === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(code.slice(i))
      if (m) {
        const delim = m[0]
        const end = code.indexOf(delim, i + delim.length)
        i = end === -1 ? code.length : end + delim.length
        continue
      }
    }
    if (c === ';') {
      const stmt = code.slice(start, i).trim()
      if (stmt) out.push(stmt)
      start = i + 1
    }
    i++
  }
  const tail = code.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

/**
 * Blank out every dollar-quoted region in a statement, preserving length and
 * newlines.
 *
 * Used to read a `CREATE FUNCTION`'s *clauses* (`SECURITY DEFINER`,
 * `RETURNS trigger`, `SET search_path`) without the body's contents voting. A
 * function whose body contains the literal text `security definer` — a nested
 * `EXECUTE 'CREATE FUNCTION … SECURITY DEFINER'`, or a `RAISE NOTICE` quoting
 * this very rule — would otherwise mark the *outer* function as definer and
 * silence a real finding.
 */
function blankDollarQuoted(stmt) {
  const out = stmt.split('')
  let i = 0
  while (i < stmt.length) {
    if (stmt[i] === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(stmt.slice(i))
      if (m) {
        const delim = m[0]
        const end = stmt.indexOf(delim, i + delim.length)
        const stop = end === -1 ? stmt.length : end + delim.length
        for (let j = i; j < stop; j++) if (out[j] !== '\n') out[j] = ' '
        i = stop
        continue
      }
    }
    i++
  }
  return out.join('')
}

/** The dollar-quoted body of a `CREATE FUNCTION` statement, or `''`. */
function extractFunctionBody(stmt) {
  let i = 0
  while (i < stmt.length) {
    if (stmt[i] === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(stmt.slice(i))
      if (m) {
        const delim = m[0]
        const end = stmt.indexOf(delim, i + delim.length)
        if (end === -1) return stmt.slice(i + delim.length)
        return stmt.slice(i + delim.length, end)
      }
    }
    i++
  }
  return ''
}

/**
 * ONE identifier part — a quoted `"name"` or a bare one. Each part is
 * independently quotable, which is the whole point: the previous pattern was
 * `(?:[a-z_][a-z0-9_$]*\\.)?"?[a-z_][a-z0-9_$]*"?`, whose SCHEMA alternative was
 * unquoted-only. Against `"public"."awol_cases"` — the spelling pg_dump and the
 * Supabase SQL editor emit — that matched `"public"` and stopped at the dot, so
 * every parser here either returned null or filed the statement under the table
 * name `public`. Three of those failures are SILENT (the RLS bit, the write
 * target and the trigger binding all simply vanish from the model, and the guard
 * prints OK); one is loud (a policy filed under `public` leaves the real table
 * looking writeless). Measured 2026-09-07 as CONTROL/ABSENT/EXOTIC triples
 * against the real guard — see this module's test.
 *
 * `[^"\\n]+` rather than `[^"]+`: an unbalanced quote must not let one
 * "identifier" swallow the rest of the file.
 */
const IDENT_PART = '(?:"[^"\\n]+"|[a-z_][a-z0-9_$]*)'
const IDENT = `(?:${IDENT_PART}\\s*\\.\\s*)?${IDENT_PART}`

/**
 * Every write target in a function body: `INSERT INTO t`, `UPDATE t`,
 * `DELETE FROM t`. Returns a `Set` of bare lower-cased table names.
 *
 * The interesting part is what is deliberately NOT a write:
 *   * `SELECT … FOR UPDATE [OF t]` — a row lock, not a write. `FOR UPDATE`
 *     alone would otherwise capture `OF` (rejected by NOT_A_TABLE) and
 *     `FOR UPDATE OF awol_cases` would capture a *real* table name and invent a
 *     write that does not exist.
 *   * `ON CONFLICT … DO UPDATE SET` — the write is the enclosing INSERT, whose
 *     target is already recorded. Left unguarded it captures `SET`.
 *   * `BEFORE UPDATE` / `AFTER UPDATE` / `INSTEAD OF UPDATE` / `ON UPDATE
 *     CASCADE` — trigger-timing and FK-action clauses that can appear inside a
 *     body via dynamic DDL.
 *   * `updated_at`, `update_reason` — the `\s+` after the keyword means an
 *     identifier that merely *starts* with `update` never matches. (A trailing
 *     `\b` would have been the bug here: `\bupdate\b` matches the `update`
 *     prefix of `updated_at` in some engines' interpretation of the boundary
 *     between `e` and `d`… it does not, but relying on that is how
 *     `min-h-[44px]` shipped dead for months. `\s+` is unambiguous.)
 *
 * Case-insensitive, and a fresh `RegExp` per call so no `/g` `lastIndex` is
 * ever shared across scans.
 */
function extractWrites(body) {
  const writes = new Set()
  const re = new RegExp(
    `\\b(insert\\s+into|update|delete\\s+from)\\s+(?:only\\s+)?(${IDENT})`,
    'gi',
  )
  let m
  while ((m = re.exec(body)) !== null) {
    const verb = m[1].toLowerCase()
    const table = bareName(m[2])
    if (NOT_A_TABLE.has(table)) continue
    if (verb === 'update') {
      // Look back at the word immediately preceding `UPDATE`.
      const before = body.slice(Math.max(0, m.index - 24), m.index)
      if (/\b(for|do|on|before|after|of)\s*$/i.test(before)) continue
    }
    writes.add(table)
  }
  return writes
}

/**
 * `CREATE [OR REPLACE] FUNCTION` -> `{ name, isTrigger, securityDefiner, body }`,
 * or `null` when the statement is not one.
 *
 * `securityDefiner` and `isTrigger` are read from the body-blanked statement
 * (see `blankDollarQuoted`). Postgres allows the clauses in any order, so
 * `SECURITY DEFINER` before *or* after the `AS $$ … $$` both count — the guard
 * must not depend on house style.
 */
function parseCreateFunction(stmt) {
  const m = new RegExp(
    `^\\s*create\\s+(?:or\\s+replace\\s+)?function\\s+(${IDENT})\\s*\\(`,
    'i',
  ).exec(stmt)
  if (!m) return null
  const clauses = blankDollarQuoted(stmt)
  return {
    name: bareName(m[1]),
    isTrigger: /\breturns\s+trigger\b/i.test(clauses),
    securityDefiner: /\bsecurity\s+definer\b/i.test(clauses),
    body: extractFunctionBody(stmt),
  }
}

/**
 * `ALTER FUNCTION f(…) SECURITY DEFINER|INVOKER` -> `{ name, securityDefiner }`.
 *
 * No migration in this repo uses this form today, but it is the *other* way to
 * flip the flag, and a guard that only knows the `CREATE OR REPLACE` shape would
 * report a function fixed this way as still broken (false positive) — or, worse,
 * miss an `ALTER … SECURITY INVOKER` that re-opens the hole (false negative).
 */
function parseAlterFunctionSecurity(stmt) {
  const m = new RegExp(
    `^\\s*alter\\s+function\\s+(${IDENT})\\s*\\([^)]*\\)\\s*(?:[\\s\\S]*?)\\bsecurity\\s+(definer|invoker)\\b`,
    'i',
  ).exec(stmt)
  if (!m) return null
  return { name: bareName(m[1]), securityDefiner: m[2].toLowerCase() === 'definer' }
}

/** `DROP FUNCTION [IF EXISTS] f` -> bare name, or `null`. */
function parseDropFunction(stmt) {
  const m = new RegExp(
    `^\\s*drop\\s+function\\s+(?:if\\s+exists\\s+)?(${IDENT})`,
    'i',
  ).exec(stmt)
  return m ? bareName(m[1]) : null
}

/**
 * `CREATE [CONSTRAINT] TRIGGER n … ON t … EXECUTE FUNCTION|PROCEDURE f(…)`
 * -> `{ trigger, table, fn }`.
 *
 * `EXECUTE PROCEDURE` is the pre-11 spelling and still valid — omitting it
 * would drop every older trigger from the model, and the model losing a binding
 * turns a real finding into a clean run.
 */
function parseCreateTrigger(stmt) {
  const m = new RegExp(
    `^\\s*create\\s+(?:or\\s+replace\\s+)?(?:constraint\\s+)?trigger\\s+(${IDENT})` +
      `[\\s\\S]*?\\bon\\s+(${IDENT})` +
      `[\\s\\S]*?\\bexecute\\s+(?:function|procedure)\\s+(${IDENT})\\s*\\(`,
    'i',
  ).exec(stmt)
  if (!m) return null
  return { trigger: bareName(m[1]), table: bareName(m[2]), fn: bareName(m[3]) }
}

/** `DROP TRIGGER [IF EXISTS] n ON t` -> `{ trigger, table }`. */
function parseDropTrigger(stmt) {
  const m = new RegExp(
    `^\\s*drop\\s+trigger\\s+(?:if\\s+exists\\s+)?(${IDENT})\\s+on\\s+(${IDENT})`,
    'i',
  ).exec(stmt)
  if (!m) return null
  return { trigger: bareName(m[1]), table: bareName(m[2]) }
}

/**
 * `ALTER TABLE t ENABLE|DISABLE ROW LEVEL SECURITY` -> `{ table, enabled }`.
 *
 * `FORCE ROW LEVEL SECURITY` is a *third* verb and deliberately not matched:
 * it makes RLS apply to the table owner too, but it neither enables nor
 * disables the bit this rule keys on. Matching it as "enable" would be wrong;
 * matching it as "disable" catastrophically so.
 */
function parseRlsToggle(stmt) {
  const m = new RegExp(
    `^\\s*alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(${IDENT})\\s+(enable|disable)\\s+row\\s+level\\s+security`,
    'i',
  ).exec(stmt)
  if (!m) return null
  return { table: bareName(m[1]), enabled: m[2].toLowerCase() === 'enable' }
}

const WRITE_COMMANDS = new Set(['insert', 'update', 'delete', 'all'])

/**
 * `CREATE POLICY n ON t [AS …] [FOR cmd] …` -> `{ policy, table, isWrite }`.
 *
 * 🚨 A policy with **no `FOR` clause defaults to `ALL`** — i.e. it IS a write
 * policy. Treating a missing `FOR` as "not a write policy" would report dozens
 * of perfectly-safe tables as writeless and bury the one real finding in noise.
 * `FOR SELECT` is the only common non-write form; `FOR ALL` and the three DML
 * verbs all count.
 *
 * The `FOR` is searched only up to the first `USING` / `WITH CHECK` / `TO`, so a
 * `USING (… FOR …)` expression cannot reclassify the policy.
 */
function parseCreatePolicy(stmt) {
  const m = new RegExp(`^\\s*create\\s+policy\\s+(${IDENT})\\s+on\\s+(${IDENT})`, 'i').exec(stmt)
  if (!m) return null
  const rest = stmt.slice(m[0].length)
  const head = rest.split(/\b(?:using|with\s+check|to)\b/i)[0]
  const forMatch = /\bfor\s+(select|insert|update|delete|all)\b/i.exec(head)
  const command = forMatch ? forMatch[1].toLowerCase() : 'all'
  return { policy: bareName(m[1]), table: bareName(m[2]), isWrite: WRITE_COMMANDS.has(command) }
}

/** `DROP POLICY [IF EXISTS] n ON t` -> `{ policy, table }`. */
function parseDropPolicy(stmt) {
  const m = new RegExp(
    `^\\s*drop\\s+policy\\s+(?:if\\s+exists\\s+)?(${IDENT})\\s+on\\s+(${IDENT})`,
    'i',
  ).exec(stmt)
  if (!m) return null
  return { policy: bareName(m[1]), table: bareName(m[2]) }
}

/** `DROP TABLE [IF EXISTS] t` -> bare name, or `null`. */
function parseDropTable(stmt) {
  const m = new RegExp(`^\\s*drop\\s+table\\s+(?:if\\s+exists\\s+)?(${IDENT})`, 'i').exec(stmt)
  return m ? bareName(m[1]) : null
}

/**
 * Replay an ordered list of `{ file, sql }` migrations into the state this rule
 * needs. Later statements supersede earlier ones — that is the entire reason
 * this is a replay and not a per-file scan: a table can gain RLS in one
 * migration and its UPDATE policy in another six months later, and a function
 * can be `CREATE OR REPLACE`d from definer to invoker (or back) at any point.
 *
 * Returns:
 *   rlsEnabled      Set<table>
 *   writePolicies   Map<table, Set<policyName>>   (live write policies only)
 *   functions       Map<fnName, { securityDefiner, isTrigger, writes:Set, file }>
 *   triggerFns      Map<fnName, Set<hostTable>>   (functions actually bound)
 */
function buildModel(migrations) {
  const rlsEnabled = new Set()
  const writePolicies = new Map()
  const functions = new Map()
  const triggers = new Map() // `${table}.${trigger}` -> fn
  const droppedTables = new Set()

  for (const { file, sql } of migrations) {
    const code = stripSqlComments(sql)
    for (const stmt of splitStatements(code)) {
      const fn = parseCreateFunction(stmt)
      if (fn) {
        // A CREATE OR REPLACE rebinds every clause, so the entry is REPLACED,
        // never merged — a replace that omits SECURITY DEFINER reverts the
        // function to invoker, exactly like the view-invoker reloption trap.
        functions.set(fn.name, {
          securityDefiner: fn.securityDefiner,
          isTrigger: fn.isTrigger,
          writes: extractWrites(fn.body),
          file,
        })
        continue
      }

      const alterFn = parseAlterFunctionSecurity(stmt)
      if (alterFn) {
        const prev = functions.get(alterFn.name)
        if (prev) prev.securityDefiner = alterFn.securityDefiner
        continue
      }

      const droppedFn = parseDropFunction(stmt)
      if (droppedFn) {
        functions.delete(droppedFn)
        for (const [key, boundFn] of triggers) if (boundFn === droppedFn) triggers.delete(key)
        continue
      }

      const trg = parseCreateTrigger(stmt)
      if (trg) {
        triggers.set(`${trg.table}.${trg.trigger}`, trg.fn)
        continue
      }

      const dropTrg = parseDropTrigger(stmt)
      if (dropTrg) {
        triggers.delete(`${dropTrg.table}.${dropTrg.trigger}`)
        continue
      }

      const rls = parseRlsToggle(stmt)
      if (rls) {
        if (rls.enabled) {
          rlsEnabled.add(rls.table)
          droppedTables.delete(rls.table)
        } else {
          rlsEnabled.delete(rls.table)
        }
        continue
      }

      const pol = parseCreatePolicy(stmt)
      if (pol) {
        if (!writePolicies.has(pol.table)) writePolicies.set(pol.table, new Set())
        if (pol.isWrite) writePolicies.get(pol.table).add(pol.policy)
        else writePolicies.get(pol.table).delete(pol.policy)
        continue
      }

      const dropPol = parseDropPolicy(stmt)
      if (dropPol) {
        writePolicies.get(dropPol.table)?.delete(dropPol.policy)
        continue
      }

      const dropTbl = parseDropTable(stmt)
      if (dropTbl) {
        rlsEnabled.delete(dropTbl)
        writePolicies.delete(dropTbl)
        droppedTables.add(dropTbl)
        for (const [key, boundFn] of triggers) {
          if (key.startsWith(`${dropTbl}.`)) triggers.delete(key)
        }
      }
    }
  }

  const triggerFns = new Map()
  for (const [key, fnName] of triggers) {
    const table = key.slice(0, key.indexOf('.'))
    if (!triggerFns.has(fnName)) triggerFns.set(fnName, new Set())
    triggerFns.get(fnName).add(table)
  }

  return { rlsEnabled, writePolicies, functions, triggerFns, droppedTables }
}

/** Tables with RLS on and zero live write policies — where the no-op happens. */
function writelessRlsTables(model) {
  const out = new Set()
  for (const table of model.rlsEnabled) {
    if ((model.writePolicies.get(table)?.size ?? 0) === 0) out.add(table)
  }
  return out
}

/**
 * The findings: every (invoker trigger function, writeless RLS table) pair.
 *
 * Sorted so the guard's output is stable across runs — an unstable order makes
 * a diff of two runs unreadable and hides a finding appearing or vanishing.
 */
function findOffenders(model) {
  const writeless = writelessRlsTables(model)
  const offenders = []
  for (const [fnName, hostTables] of model.triggerFns) {
    const fn = model.functions.get(fnName)
    if (!fn || fn.securityDefiner) continue
    for (const table of fn.writes) {
      if (!writeless.has(table)) continue
      offenders.push({
        fn: fnName,
        table,
        file: fn.file,
        hostTables: [...hostTables].sort(),
      })
    }
  }
  offenders.sort((a, b) => a.fn.localeCompare(b.fn) || a.table.localeCompare(b.table))
  return offenders
}

/** The finding message for one offender — identical to what the guard prints. */
function reasonFor({ fn, table, hostTables }) {
  return (
    `${fn}() is a SECURITY INVOKER trigger (on ${hostTables.join(', ')}) that writes ` +
    `public.${table}, which has RLS enabled and NO write policy. From an ` +
    `\`authenticated\` session that write matches ZERO rows and returns no error. ` +
    `Fix: add SECURITY DEFINER to the function (keep the SET search_path pin and the ` +
    `REVOKE EXECUTE) — not a write policy on ${table}, which would hand every session ` +
    `a hand-edit path the app layer deliberately doesn't have.`
  )
}

// Accepts a block comment as well as `--`, for the same reason its siblings do:
// a `/* trigger-rls-ok: <why> */` is ordinary SQL, and without the alternative
// it reads as no marker — the function stays flagged whether or not anyone
// wrote a reasoned opt-out, so the positive control on it proves nothing.
// `[ \t]` rather than `\s` so the marker cannot absorb a newline and swallow
// the following line as its "reason".
const OPT_OUT = /(?:--|\/\*|\*)[ \t]*trigger-rls-ok:[ \t]*(?!\*\/)(\S[^\n]*)/i

export {
  OPT_OUT,
  bareName,
  splitStatements,
  blankDollarQuoted,
  extractFunctionBody,
  extractWrites,
  parseCreateFunction,
  parseAlterFunctionSecurity,
  parseDropFunction,
  parseCreateTrigger,
  parseDropTrigger,
  parseRlsToggle,
  parseCreatePolicy,
  parseDropPolicy,
  parseDropTable,
  buildModel,
  writelessRlsTables,
  findOffenders,
  reasonFor,
  NOT_A_TABLE,
  WRITE_COMMANDS,
}
