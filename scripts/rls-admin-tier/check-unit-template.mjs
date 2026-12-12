#!/usr/bin/env node
// scripts/rls-admin-tier/check-unit-template.mjs
//
// Checks migration and restore files against the ONE unit template, T1 (owner 2026-10-09;
// docs/rls/apply-path-findings.md). Every `-- BEGIN UNIT` … `-- END UNIT` (or `-- BEGIN RESTORE x` …
// `-- END RESTORE x`) section must hold exactly one top-level statement, a DO block, whose first two
// statements are the lock_timeout and transaction_timeout caps below, and nothing after them may reset
// either cap or catch an exception (a handler can turn a lock timeout into silent success).
// Markers must pair up by name. Without --only the WHOLE file must be nothing but those DO blocks: any
// other top-level statement (SET, ALTER, CREATE INDEX, WITH … DELETE, …) fails, wherever it sits. DROP,
// DELETE and TRUNCATE are named in the message: measured 2026-10-09 (docs/rls/apply-path-findings.md, P6),
// the Supabase MCP refuses a top-level DROP ("Invalid or expired requestState") but applies DROP inside a
// DO block, and words in comments or strings. B units' DROP POLICY IF EXISTS lives inside the DO block.
// Reads quotes with the dry-run wrapper's lexer. Used by admin-tier PR 1 and every B batch.
//
//   node scripts/rls-admin-tier/check-unit-template.mjs [--only="RESTORE B"] <file.sql> [...]
// --only checks one section label and ignores other sections' contents (a restore file's §(a) is no-lock
// function DDL, like unit (a), not T1); it still checks marker pairing and top-level DROP/DELETE/TRUNCATE.
// Exit: 0 ok, 1 problems found, 2 usage or unreadable file.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { topLevelStatements } from './dry-run-wrap.mjs'
import { parseSections } from './sections.mjs'

export const T1_CAPS = [
  "PERFORM set_config('lock_timeout', '2s', true);",
  "PERFORM set_config('transaction_timeout', '20s', true);",
]

const IS_DO = /^DO\s+\$\$$/i
const DANGER = /^(DROP|DELETE|TRUNCATE)\b/i
const words = (s, n = 3) => s.split(/\s+/).slice(0, n).join(' ')

/** Removes -- and nested block comments, keeping quoted text and dollar-quoted bodies as they are. */
function stripComments(sql) {
  let out = ''
  let i = 0
  const n = sql.length
  while (i < n) {
    const c = sql[i]
    if (c === '-' && sql[i + 1] === '-') { const e = sql.indexOf('\n', i); i = e === -1 ? n : e; continue }
    if (c === '/' && sql[i + 1] === '*') {
      let depth = 1
      i += 2
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2 } else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2 } else i++
      }
      out += ' '
      continue
    }
    if (c === "'" || c === '"') {
      const e = (() => { let j = i + 1; while (j < n) { if (sql[j] === c) { if (sql[j + 1] === c) { j += 2; continue } return j + 1 } j++ } return n })()
      out += sql.slice(i, e)
      i = e
      continue
    }
    if (c === '$' && !/[A-Za-z0-9_]$/.test(out)) {
      const t = sql.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)
      if (t) {
        const e = sql.indexOf(t[0], i + t[0].length)
        const stop = e === -1 ? n : e + t[0].length
        out += sql.slice(i, stop)
        i = stop
        continue
      }
    }
    out += c
    i++
  }
  return out
}

/** The text inside the section's single DO $tag$ … $tag$, comments stripped; null when it cannot be found. */
function doBody(text) {
  const m = stripComments(text).trim().match(/^DO\s+(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)/i)
  if (!m) return null
  const stripped = stripComments(text).trim()
  const start = m[0].length
  const end = stripped.indexOf(m[1], start)
  // the body is itself a dollar-quote, so its own plpgsql comments are still there: strip them too
  return end === -1 ? null : stripComments(stripped.slice(start, end))
}

function sectionProblems(label, text, file) {
  const problems = []
  let top
  try { top = topLevelStatements(text) } catch (e) {
    return [`${file} [${label}]: cannot read the section as SQL (${e.message}); a stray marker line inside the DO body ends the section early`]
  }
  if (top.length !== 1 || !IS_DO.test(top[0])) {
    return [`${file} [${label}]: expected exactly one top-level DO block, found: ${top.map((s) => words(s)).join(' | ') || 'nothing'}`]
  }
  const body = doBody(text)
  const begin = body === null ? null : body.match(/^\s*BEGIN\s*$/im)
  if (body === null || begin === null) return [`${file} [${label}]: cannot find the DO block's body (expected DO $tag$ … BEGIN … END $tag$)`]
  const lines = body.slice(begin.index + begin[0].length).split('\n').map((l) => l.trim()).filter(Boolean)
  if (lines[0] !== T1_CAPS[0] || lines[1] !== T1_CAPS[1]) {
    problems.push(`${file} [${label}]: the DO block must open with\n      ${T1_CAPS.join('\n      ')}\n    found\n      ${lines.slice(0, 2).join('\n      ')}`)
    return problems
  }
  const rest = lines.slice(2).join('\n')
  if (/set_config\s*\(\s*'(lock_timeout|transaction_timeout)'/i.test(rest) || /\bSET\s+(LOCAL\s+|SESSION\s+)?(lock_timeout|transaction_timeout)\b/i.test(rest)) {
    problems.push(`${file} [${label}]: lock_timeout / transaction_timeout is set again after the opening caps (it could lift the cap)`)
  }
  if (/\bEXCEPTION\s+WHEN\b/i.test(rest)) {
    problems.push(`${file} [${label}]: an EXCEPTION WHEN handler in a unit can turn a lock timeout into silent success`)
  }
  return problems
}

/**
 * @param {string} sql
 * @param {string} [file]
 * @param {string | null} [only]
 * @returns {string[]}
 */
export function templateProblems(sql, file = 'input', only = null) {
  const parsed = parseSections(sql, file)
  const problems = [...parsed.problems]
  const sections = parsed.sections.filter(([label]) => only === null || label === only)
  if (sections.length === 0) problems.push(`${file}: no "-- BEGIN ${only ?? 'UNIT'}" / "-- END ${only ?? 'UNIT'}" section`)
  for (const [label, text] of sections) problems.push(...sectionProblems(label, text, file))
  // Top level of the WHOLE file (quotes, comments and DO bodies blanked by the lexer).
  let whole
  try { whole = topLevelStatements(sql) } catch (e) {
    problems.push(`${file}: cannot read the file as SQL (${e.message})`)
    return problems
  }
  for (const stmt of whole) {
    if (DANGER.test(stmt)) {
      problems.push(`${file}: top-level "${words(stmt)} …" (the Supabase MCP refuses a top-level DROP; put it inside the unit's DO block)`)
    } else if (only === null && !IS_DO.test(stmt)) {
      problems.push(`${file}: top-level statement outside the unit DO blocks: "${words(stmt)} …" (every statement belongs inside a unit's DO block)`)
    }
  }
  if (only === null && whole.every((s) => IS_DO.test(s)) && whole.length !== parsed.sections.length) {
    problems.push(`${file}: ${whole.length} top-level DO block(s) but ${parsed.sections.length} marked section(s); a DO block sits outside the markers`)
  }
  return problems
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const onlyArg = process.argv.find((a) => a.startsWith('--only='))
  const only = onlyArg ? onlyArg.slice('--only='.length) : null
  const files = process.argv.slice(2).filter((a) => !a.startsWith('--only='))
  if (files.length === 0) { console.error('usage: node scripts/rls-admin-tier/check-unit-template.mjs [--only="RESTORE B"] <file.sql> [...]'); process.exit(2) }
  const texts = []
  for (const f of files) {
    try { texts.push(readFileSync(f, 'utf8')) } catch (e) { console.error(`unit-template: cannot read ${f}: ${e.code ?? e.message}`); process.exit(2) }
  }
  const problems = files.flatMap((f, i) => templateProblems(texts[i], f, only))
  if (problems.length) { console.error(`unit-template: FAIL\n${problems.map((p) => `  • ${p}`).join('\n')}`); process.exit(1) }
  console.log(`unit-template: OK (${files.length} files)`)
}
