// scripts/rls-admin-tier/dry-run-wrap.mjs
//
// Wraps a migration file so that running it on production applies every statement, runs every
// postcondition, and then ALWAYS rolls back, because the wrapper ends in RAISE EXCEPTION. That makes
// the dry run safe under any execution path: it does not depend on whether execute_sql honours
// BEGIN/ROLLBACK or autocommits. Success is the error text "DRY-RUN-OK: …". Any other error is the
// unit's own failure. It takes the same locks as the real apply, so a unit that locks a table is
// dry-run inside the quiet window too.
//
//   node scripts/rls-admin-tier/dry-run-wrap.mjs supabase/migrations/<file>.sql > /tmp/dry.sql
//   node scripts/rls-admin-tier/dry-run-wrap.mjs --section=<label> docs/runbooks/<restore>.sql > /tmp/dry.sql
//        wraps only the `-- BEGIN RESTORE <label>` … `-- END RESTORE <label>` section (a restore file holds one per unit)
//   node scripts/rls-admin-tier/dry-run-wrap.mjs --section=<label> --extract-only docs/runbooks/<restore>.sql
//        prints that section's raw SQL, no wrapper: the text to apply for real
// Exit: 0 ok, 1 unreadable markers (checked first, so they win over an unknown label), 2 usage / unknown label (the labels are listed).
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseSections, restoreSectionSql } from './sections.mjs'

// First word(s) of a top-level statement that controls the transaction. Any of these inside the
// wrapper would at best error and at worst end the wrapper's transaction early, so refuse them all,
// whatever case, spacing or trailing words (COMMIT WORK, ROLLBACK AND CHAIN, PREPARE TRANSACTION …).
const TXN_CONTROL = /^(BEGIN|COMMIT|ROLLBACK|ABORT|END|START\s+TRANSACTION|SAVEPOINT|RELEASE|PREPARE\s+TRANSACTION)\b/i

function freeTag(sql, base) {
  let tag = base
  while (sql.includes(`$${tag}$`)) tag += '_x'
  return tag
}

// A dollar-quote tag per Postgres: $$ or $ + letter/underscore + letters/digits/underscores + $.
// ($1 is a positional parameter, not a tag.)
const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/

// Top-level statements, found by ONE left-to-right pass that knows every quoting form, so nothing inside
// a quote or comment can end a statement or start one: a plpgsql BEGIN/END, a 'COMMIT;' or '--' inside a
// string, a "ident;" identifier, a $fn1$ body, a nested /* /* */ */ comment. Quoted content is blanked in
// the output (only the statement's leading words matter). An unterminated quote or comment throws: the
// wrapper cannot reason about such input, so it refuses it rather than guess. Known false refusal (safe
// direction): a SQL-standard BEGIN ATOMIC … END function body is split at its inner semicolons and its END
// reads as transaction control; no migration in this repo uses BEGIN ATOMIC.
export function topLevelStatements(sql) {
  const out = []
  let cur = ''
  let i = 0
  const n = sql.length
  const fail = (what, at) => { throw new Error(`dry-run-wrap: unterminated ${what} starting at offset ${at}`) }
  while (i < n) {
    const c = sql[i]
    const next = sql[i + 1]
    // -- line comment
    if (c === '-' && next === '-') { const e = sql.indexOf('\n', i); i = e === -1 ? n : e; cur += ' '; continue }
    // /* block comment */, nested as in Postgres
    if (c === '/' && next === '*') {
      const start = i
      let depth = 1
      i += 2
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2 } else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2 } else i++
      }
      if (depth > 0) fail('block comment', start)
      cur += ' '
      continue
    }
    // 'string' ('' escapes), or E'string' (backslash escapes too). E must start a token.
    if (c === "'") {
      const start = i
      const escaped = /[Ee]$/.test(cur) && !/[A-Za-z0-9_$][Ee]$/.test(cur)
      i++
      for (;;) {
        if (i >= n) fail('string', start)
        if (escaped && sql[i] === '\\') { i += 2; continue }
        if (sql[i] === "'") { if (sql[i + 1] === "'") { i += 2; continue } i++; break }
        i++
      }
      cur += "''"
      continue
    }
    // "identifier" ("" escapes)
    if (c === '"') {
      const start = i
      i++
      for (;;) {
        if (i >= n) fail('quoted identifier', start)
        if (sql[i] === '"') { if (sql[i + 1] === '"') { i += 2; continue } i++; break }
        i++
      }
      cur += '""'
      continue
    }
    // $tag$ … $tag$ (a $ inside an identifier such as a$b is not a tag start)
    if (c === '$' && !/[A-Za-z0-9_]$/.test(cur)) {
      const m = sql.slice(i).match(DOLLAR_TAG)
      if (m) {
        const end = sql.indexOf(m[0], i + m[0].length)
        if (end === -1) fail(`dollar-quoted body ${m[0]}`, i)
        cur += '$$'
        i = end + m[0].length
        continue
      }
    }
    if (c === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; i++; continue }
    cur += c
    i++
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

export function wrapForDryRun(sql, label) {
  const bad = topLevelStatements(sql).find((s) => TXN_CONTROL.test(s))
  if (bad) throw new Error(`dry-run-wrap: refusing input with top-level transaction control: ${bad.split('\n')[0]}`)
  const body = freeTag(sql, 'dryrun_body')
  const outer = freeTag(sql, 'dryrun')
  const quotedLabel = `'${String(label).replace(/'/g, "''")}'`
  return `DO $${outer}$
BEGIN
  EXECUTE $${body}$
${sql}
$${body}$;
  RAISE EXCEPTION 'DRY-RUN-OK: % applied and its postconditions passed; rolled back', ${quotedLabel};
END
$${outer}$;
`
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const sectionArg = args.find((a) => a === '--section' || a.startsWith('--section='))
  const extractOnly = args.includes('--extract-only')
  const files = args.filter((a) => !a.startsWith('--'))
  if (files.length !== 1 || (sectionArg !== undefined && !sectionArg.includes('=')) || (extractOnly && sectionArg === undefined)) {
    console.error('usage: node scripts/rls-admin-tier/dry-run-wrap.mjs [--section=<label> [--extract-only]] <file.sql>')
    process.exit(2)
  }
  const file = files[0]
  let sql = readFileSync(file, 'utf8')
  let label = file.split('/').pop()
  if (sectionArg !== undefined) {
    const want = sectionArg.slice('--section='.length)
    const got = restoreSectionSql(sql, want, file)
    if (got.error !== undefined) {
      console.error(`dry-run-wrap: ${got.error}`)
      console.error(`  restore sections in this file: ${got.labels.join(', ') || '(none)'}`)
      // Marker problems first: a file whose markers cannot be read has no trustworthy label list.
      process.exit(parseSections(sql, file).problems.length > 0 || got.labels.includes(want) ? 1 : 2)
    }
    sql = got.sql
    label = `${label} section ${want}`
  }
  process.stdout.write(extractOnly ? sql : wrapForDryRun(sql, label))
}
