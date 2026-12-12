// Matchers for the new-table GRANT guard. Pure text, no filesystem, no DB —
// so scripts/__tests__/table-grant-matchers.test.ts can drive every rule with a
// synthetic migration string.
//
// WHY THIS RULE EXISTS
// Until 20260907140000, schema `public` carried ALTER DEFAULT PRIVILEGES rules
// that GRANTed anon and authenticated `arwdDxtm` on every new TABLE and `rwU`
// on every new SEQUENCE. A migration could `CREATE TABLE` and say nothing about
// privileges, and the table was still reachable through PostgREST — so nobody
// ever had to think about it. That migration revoked those defaults, which
// makes a new table genuinely born closed (unlike a new FUNCTION, where the
// hardwired PUBLIC=EXECUTE in acldefault means born-closed is unreachable).
//
// Two consequences, and this guard exists for both:
//   1. A new table with no GRANT is now invisible to the client SDK. That fails
//      LOUD (42501) rather than silently, but it fails at runtime, after merge.
//      This catches it at PR time.
//   2. Supabase applies this same default to existing projects on 2026-10-30
//      anyway. The rule is owed regardless of whether we keep our own revoke.
//
// WHAT THE RULE IS NOT. It does not dictate WHICH roles a table is granted to —
// a deliberately closed table (a snapshot/scratch table like the four locked by
// 20260907101000) is a perfectly good answer. It requires that the migration
// make the decision EXPLICIT, in the file that creates the table.
//
// OPT-OUT, in place and per object, matching the `-- replay-ok:` / `// authz-ok:`
// convention already used across scripts/ (no central allowlist to fall stale):
//
//     -- table-grant-ok: <object> — <why>
//
// The reason is mandatory.
//
// GREP-GRADE BY DESIGN, and these are the known edges:
//   * A `CREATE TABLE` inside a DO block IS seen — splitStatements treats a
//     dollar-quoted body as part of its statement, so the text is still
//     scanned. That is deliberate: it keeps dynamic SQL from being a silent
//     bypass, at the cost of requiring an opt-out for throwaway probe tables
//     (20260907140000 has two, and they are the reason this edge is documented
//     rather than special-cased).
//   * TEMP tables are skipped — they are session-scoped and PostgREST never
//     sees them.
//   * `PARTITION OF` is skipped. Postgres checks privileges on the table named
//     in the query, so a partition read through its parent needs no grant of
//     its own.
//   * 🚨 `SELECT … INTO <table>` creates a table and is NOT seen — measured
//     2026-09-07 as a silent fail-open and deliberately left open: the corpus
//     contains zero instances, `CREATE TABLE … AS SELECT` is the spelling this
//     repo uses (and IS seen), and a second create-shape to parse is a second
//     thing to get wrong. If that spelling ever appears, close it here.

import { stripSqlComments } from './view-invoker-matchers.mjs'
import { splitStatements, blankQuotedBodies } from './definer-grant-matchers.mjs'

/**
 * The text the GRANT scans read: comment-stripped code with every top-level
 * single-quoted STRING blanked, dollar-quoted bodies left alone.
 *
 * 🚨 A string literal is prose, not SQL, and `hasGrant` used to read it. A
 * `COMMENT ON TABLE public.t IS 'Server-only. We deliberately grant no client
 * access on t.'` contains `grant`, then `on`, then the table's own name, in
 * that order and inside one statement — so a table documented as closed read
 * as GRANTED and the guard passed it in silence. Measured as a fail-open.
 *
 * Dollar-quoted bodies deliberately survive: a `CREATE TABLE` inside a DO block
 * is in scope by this module's documented design, so the grant that answers for
 * it has to be readable in the same place.
 */
function grantScanText(code) {
  return blankQuotedBodies(code, { dollar: false })
}

/** The bare, unqualified, unquoted name — `public."t_x"` -> `t_x`. */
function bareName(name) {
  return name.replace(/"/g, '').split('.').pop().toLowerCase()
}

/**
 * Opt-out markers, read from the RAW text — the marker IS a comment, so it must
 * be collected before comments are stripped. The reason after the dash is
 * mandatory: a bare `-- table-grant-ok: t` does not register.
 *
 * Accepts an em dash, an en dash or a plain hyphen as the separator, because
 * all three are already in use across this repo's opt-out comments.
 */
function optOuts(sql) {
  const out = new Set()
  // Kept deliberately identical to `optOuts` in definer-grant-matchers.mjs.
  // The two guards are siblings and used to accept DIFFERENT marker spellings —
  // this one rejected the colon separator its sibling accepted, its sibling
  // rejected the en dash this one accepted, and neither read a block comment.
  // Every one of those was measured as a false red on a correctly-marked file.
  // 🚨 `(?!\*\/)` so a reasonless `/* table-grant-ok: t — *␘/` cannot satisfy
  // the mandatory reason with the comment terminator (the #1041 lesson).
  // 🚨 `[^\S\n]` (horizontal whitespace only), NOT `\s`. With `\s` the search
  // for the separator runs past the end of the line, so a reasonless
  //     -- table-grant-ok: widget
  //     -- any comment at all on the next line
  // was accepted: the NEXT comment's own `--` supplied both the hyphen and the
  // non-space character the mandatory reason is checked with. Measured
  // 2026-09-08 while writing the sibling plan-cache guard, which had inherited
  // it. Every real marker in this repo puts the reason on the marker's own
  // line, so tightening this removes only false acceptances.
  const re = /(?:--|\/\*)[^\S\n]*table-grant-ok:[^\S\n]*([A-Za-z0-9_."]+)[^\S\n]*[-—–:][^\S\n]*(?!\*\/)\S/g
  let m
  while ((m = re.exec(sql)) !== null) out.add(bareName(m[1]))
  return out
}

/**
 * The parenthesised column list of a `CREATE TABLE`, by balancing parens from
 * the first `(` after the match. A regex cannot do this: column definitions
 * nest parens freely (`numeric(10,2)`, `CHECK (x IN (1,2))`).
 *
 * Returns '' for `CREATE TABLE … AS SELECT`, which has no column list. That
 * case is why the `(` must be the very next non-whitespace character rather
 * than merely the next one anywhere ahead: `CREATE TABLE t AS SELECT
 * nextval('s'::regclass)` would otherwise hand back a "body" scraped out of the
 * SELECT, and a stray `serial` in it would make the guard demand a sequence
 * grant for a sequence that does not exist.
 */
function columnBody(code, fromIndex) {
  const open = code.slice(fromIndex).search(/\S/) + fromIndex
  if (code[open] !== '(') return ''
  let depth = 0
  for (let i = open; i < code.length; i++) {
    if (code[i] === '(') depth++
    else if (code[i] === ')') {
      depth--
      if (depth === 0) return code.slice(open + 1, i)
    }
  }
  return ''
}

/**
 * Every table created in one statement, with the column body that goes with it.
 *
 * Uses matchAll rather than a single exec: one statement can create several
 * tables when it is a DO block, and stopping at the first would let every
 * later table through unchecked.
 */
function findCreatedTables(statement) {
  const out = []
  const re =
    /create\s+(?:(temp|temporary|unlogged|global|local)\s+)*table\s+(?:if\s+not\s+exists\s+)?([A-Za-z0-9_."]+)/gi
  let m
  while ((m = re.exec(statement)) !== null) {
    const modifier = (m[1] || '').toLowerCase()
    if (modifier === 'temp' || modifier === 'temporary') continue
    // `CREATE TABLE pg_temp.t` is the other legal spelling of a temp table and
    // means exactly what `CREATE TEMP TABLE t` means. Skipping only the
    // modifier form demanded a GRANT on a session-scoped table PostgREST can
    // never see — a false red on correct SQL.
    if (/^pg_temp\b/i.test(m[2].replace(/"/g, ''))) continue
    const body = columnBody(statement, m.index + m[0].length)
    const tail = statement.slice(m.index, m.index + m[0].length + 200)
    if (/\bpartition\s+of\b/i.test(tail)) continue
    out.push({ name: bareName(m[2]), kind: 'table', body })
  }
  return out
}

/** Every standalone `CREATE SEQUENCE` in one statement. */
function findCreatedSequences(statement) {
  const out = []
  const re =
    /create\s+(?:(temp|temporary)\s+)*sequence\s+(?:if\s+not\s+exists\s+)?([A-Za-z0-9_."]+)/gi
  let m
  while ((m = re.exec(statement)) !== null) {
    const modifier = (m[1] || '').toLowerCase()
    if (modifier === 'temp' || modifier === 'temporary') continue
    out.push({ name: bareName(m[2]), kind: 'sequence', body: '' })
  }
  return out
}

/**
 * Does this file GRANT something on `name` to anybody?
 *
 * Matched on the bare name with word boundaries, so a grant on `guard_shifts`
 * never satisfies a `CREATE TABLE guard_shift`. A blanket
 * `GRANT … ON ALL TABLES IN SCHEMA public` also counts — it is blunt, but it is
 * an explicit decision, which is all this rule asks for.
 */
function hasGrant(code, name) {
  const text = grantScanText(code)
  // 🚨 `[^;]`, not `[\s\S]`. The blanket branch used to cross semicolons, so a
  // `GRANT USAGE ON SCHEMA public TO anon;` followed within 200 characters by a
  // `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;` — two statements,
  // and the second one a REVOKE — marked EVERY table in the file as granted.
  // That is the shape of this repo's own default-privileges migrations.
  if (/grant\b[^;]{0,200}?\ball\s+tables\s+in\s+schema\s+public\b/i.test(text)) return true
  const re = new RegExp(`grant\\b[^;]{0,400}?\\bon\\b[^;]{0,200}?\\b${name}\\b`, 'i')
  return re.test(text)
}

/** Does this file grant `name` to anon or authenticated specifically? */
function grantsToClientRole(code, name) {
  code = grantScanText(code)
  const re = new RegExp(
    `grant\\b[^;]{0,400}?\\bon\\b[^;]{0,200}?\\b${name}\\b[^;]{0,200}?\\bto\\b[^;]{0,200}?\\b(anon|authenticated)\\b`,
    'i',
  )
  return re.test(code)
}

/**
 * Does this file grant USAGE on a sequence belonging to `table`?
 *
 * Postgres names a serial column's sequence `<table>_<column>_seq`, and the
 * column is not knowable from the table name, so this matches the
 * `<table>_…_seq` shape rather than an exact identifier.
 */
function hasSequenceGrant(code, table) {
  code = grantScanText(code)
  // A blanket `GRANT … ON ALL SEQUENCES IN SCHEMA public` covers this table's
  // sequence and is the same kind of explicit decision `hasGrant`'s blanket
  // branch already accepts for tables. `\bsequence\b` cannot match the plural
  // in `ALL SEQUENCES`, so a correctly-granted serial table read as ungranted.
  if (/grant\b[^;]{0,200}?\ball\s+sequences\s+in\s+schema\s+public\b/i.test(code)) return true
  const re = new RegExp(
    // Singular only. A per-object grant is `ON SEQUENCE <name>` in every valid
    // spelling; the plural is only ever `ON ALL SEQUENCES IN SCHEMA`, which the
    // blanket branch above already answers. A `sequences?` alternation here was
    // added and then REMOVED when the positive control proved no arm could kill
    // it — an unreachable branch is a place for the next bug to hide.
    `grant\\b[^;]{0,400}?\\bon\\b[^;]{0,200}?\\bsequence\\b[^;]{0,200}?\\b${table}_[a-z0-9_]*seq\\b`,
    'i',
  )
  return re.test(code)
}

/**
 * Does this table declare a `serial` column?
 *
 * MEASURED on production, table granted and sequence deliberately not:
 *   bigserial -> INSERT fails 42501 "permission denied for sequence <t>_id_seq"
 *   identity  -> INSERT SUCCEEDS
 * Postgres does not permission-check the sequence behind a
 * `GENERATED … AS IDENTITY` column, so identity columns are correctly exempt.
 * Getting this backwards would make the guard demand a grant that does nothing.
 */
function hasSerialColumn(body) {
  // `serial` is sugar. `DEFAULT nextval('…')` is what it desugars to, what
  // pg_dump emits, and what you write when a column draws on a sequence created
  // separately — same runtime failure, same missing GRANT, and it read as no
  // sequence at all until this second arm existed.
  return /\b(small|big)?serial\b/i.test(body) || /\bnextval\s*\(/i.test(body)
}

/** The finding message for one ungranted object — identical to what the guard prints. */
function reasonFor(name, kind) {
  if (kind === 'sequence') {
    return (
      `CREATE SEQUENCE ${name} ships with no GRANT. Since 20260907140000 this ` +
      `database no longer grants anon/authenticated on new sequences, so an ` +
      `INSERT that draws from it will fail 42501. Add, in this same file:\n` +
      `      GRANT USAGE, SELECT ON SEQUENCE public.${name} TO anon, authenticated;\n` +
      `    or, if it is server-only, opt out in place:\n` +
      `      -- table-grant-ok: ${name} — <why>`
    )
  }
  return (
    `CREATE TABLE ${name} ships with no GRANT. Since 20260907140000 this ` +
    `database no longer grants anon/authenticated on new tables, so this table ` +
    `is invisible to PostgREST and supabase-js — every read returns 42501. ` +
    `(Supabase applies this same default to existing projects on 2026-10-30 ` +
    `regardless.) Add, in this same file:\n` +
    `      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.${name} TO anon, authenticated;\n` +
    `      GRANT ALL ON TABLE public.${name} TO service_role;\n` +
    `    A table that SHOULD be unreachable by clients is a fine answer — say so ` +
    `in place:\n` +
    `      -- table-grant-ok: ${name} — <why>\n` +
    `    GRANTs do not replace RLS: RLS gates rows, the GRANT decides whether ` +
    `PostgREST acknowledges the table at all.`
  )
}

/** The finding message for a serial table granted to clients without its sequence. */
function sequenceReasonFor(table) {
  return (
    `CREATE TABLE ${table} has a serial column and is granted to ` +
    `anon/authenticated, but this migration never grants USAGE on its sequence. ` +
    `Measured on prod: the table grant alone makes INSERT fail 42501 ` +
    `"permission denied for sequence ${table}_id_seq". Add:\n` +
    `      GRANT USAGE, SELECT ON SEQUENCE public.${table}_<col>_seq TO anon, authenticated;\n` +
    `    Better, prefer \`GENERATED ALWAYS AS IDENTITY\` in new tables — Postgres ` +
    `does not permission-check the sequence behind an identity column, so the ` +
    `whole failure mode goes away.`
  )
}

/**
 * Judge every table and sequence created in one migration file's SQL.
 *
 * Pure. Returns one entry per created object, in file order; `ok` is true when
 * the same file grants on it or opts out in place.
 */
function analyzeMigrationSql(sql) {
  const skip = optOuts(sql)
  const code = stripSqlComments(sql)
  const results = []

  for (const statement of splitStatements(code)) {
    const created = [...findCreatedTables(statement), ...findCreatedSequences(statement)]
    for (const { name, kind, body } of created) {
      if (skip.has(name)) continue

      if (!hasGrant(code, name)) {
        results.push({ object: name, kind, ok: false, reason: reasonFor(name, kind) })
        continue
      }

      if (kind === 'table' && hasSerialColumn(body) && grantsToClientRole(code, name) && !hasSequenceGrant(code, name)) {
        results.push({ object: name, kind, ok: false, reason: sequenceReasonFor(name) })
        continue
      }

      results.push({ object: name, kind, ok: true, reason: null })
    }
  }

  return results
}

export {
  bareName,
  grantScanText,
  optOuts,
  columnBody,
  findCreatedTables,
  findCreatedSequences,
  hasGrant,
  grantsToClientRole,
  hasSequenceGrant,
  hasSerialColumn,
  reasonFor,
  sequenceReasonFor,
  analyzeMigrationSql,
}
