#!/usr/bin/env node
// scripts/check-log-args.mjs — `npm run lint:log-args`
//
// Server console.error / console.warn lines are forwarded to Sentry Logs by
// lib/monitoring/scrub-log.ts, which keeps a 160-char window of the MESSAGE and
// reads values only from structured object arguments (PARAMETER_KEY_ALLOW_LIST).
// A value interpolated into the message (a name, an email, a narrative) rides
// along in that window and no pattern scrubber can recognise it.
//
// The first argument must therefore be a CONSTANT string; pass the values as an
// object:  console.error('[ci-status] update failed', { ciId, code: error.code, error })
//
//   L1 — template literal with `${…}`      L2 — string concatenation
//   L3 — non-literal (`console.error(err)`, `console.error(error.message)`)
//   L4 — a console format placeholder (`%s %d %o …`) in the constant: @sentry/core then
//        skips the template/parameter attributes and scrubLog sees the formatted message
//   L5 — a 2nd+ POSITIONAL string (`'x'`, `` `x` ``, `….message`, `xId`, `a.id`): scrubLog
//        drops string parameters, so the id never reaches Sentry and a .message is free text
//
// 'use client' files are skipped: the browser SDK has no Sentry Logs / scrubLog.
// The rules and what the scan cannot see: scripts/lib/log-args-matchers.mjs.
//
// Anti-blindness, per file: the matcher reports every call it REACHED; an independent regex
// finds every `console.error(` / `console.warn(` in the raw text. Each regex hit must be a
// reached call, sit on a comment line / after `//` / on another object, or lie inside
// comment/string/template text the tokenizer skipped AND the tokenizer ended the file clean.
// A hit that is none of these is a call a desync swallowed, and fails the run naming
// file:line — no tolerance. Known gap: scripts/lib/log-args-matchers.mjs (unaccountedCalls).
// NO BASELINE — every site was converted; this sits at zero.
//
// Opt-out: `// log-args-ok: <reason>` on the call's line or the comment line
// directly above. The reason is REQUIRED.
//
// Usage:
//   node scripts/check-log-args.mjs            # scan tracked app/ components/ lib/ hooks/
//   node scripts/check-log-args.mjs <file...>  # scan specific files
// Exit 1 on any finding, 0 otherwise.

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { applyOptOuts, findLogArgViolations, scanLogCalls, unaccountedCalls } from './lib/log-args-matchers.mjs'

const FIX =
  "  Fix: a constant message + ONE structured object, e.g.\n" +
  "    console.error('[tag] what failed', { employeeId, code: error.code, error })\n" +
  '  Pass the Error itself (`error`), never `.message`; ids/values as keys, never extra positional strings.\n' +
  '  Ids and enums go in the object under a key in PARAMETER_KEY_ALLOW_LIST\n' +
  '  (lib/monitoring/scrub-log.ts); add a new id/enum key there, never a free-text one.\n' +
  '  The message must not carry names, emails, narratives or error text.\n' +
  '  Genuinely constant-by-contract: `// log-args-ok: <reason>` on the line, or the\n' +
  '  comment line directly above.\n'

/** Directories, not globs — a git pathspec `lib/**\/*.ts` skips every file directly in lib/. */
function trackedFiles() {
  const out = execSync('git ls-files app components lib hooks', { encoding: 'utf8' })
  return out
    .split('\n')
    .filter(Boolean)
    .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f))
    .filter((f) => !f.includes('__tests__') && !/\.(test|spec)\.[tj]sx?$/.test(f))
}

/** A module-level 'use client' directive (the prologue is string statements and comments only). */
function isClientFile(text) {
  return /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|(['"])[^'"\n]*\1;?)*?(['"])use client\2/.test(text)
}

/** Anti-blindness: a matcher that matches nothing prints the same clean run as one that inspected everything. */
const CALL_FLOOR = 550 // 585 console.error/warn calls reached in the server tree when this was set; raise it, never lower it
const PLANTED = [
  ['console.error(`[x] failed for ${name}`)', 'L1'],
  ["console.warn('[x] failed for ' + name)", 'L2'],
  ['console.error(err)', 'L3'],
  ["console.error('[x] failed %o', { name })", 'L4'],
  ["console.error('[x] failed', b.id, err.message)", 'L5'],
  ['`${console.error(err.message)}`', 'L3'], // a call inside a template interpolation must be walked
]

function selfTest() {
  for (const [src, rule] of PLANTED) {
    const got = findLogArgViolations(src).map((v) => v.rule)
    if (got.length !== 1 || got[0] !== rule) {
      console.error(`✗ log-args guard: self-test failed — planted ${rule} fixture read as [${got}] (the matcher is blind)`)
      process.exit(1)
    }
  }
}

function main() {
  selfTest()
  const explicit = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const files = explicit.length ? explicit : trackedFiles()

  const errors = []
  const byRule = { L1: 0, L2: 0, L3: 0, L4: 0, L5: 0 }
  let scanned = 0
  let calls = 0
  const lost = []
  for (const f of files) {
    let text
    try {
      text = readFileSync(f, 'utf8')
    } catch {
      continue
    }
    if (isClientFile(text)) continue
    scanned++
    const scan = scanLogCalls(text)
    calls += scan.calls.length
    for (const u of unaccountedCalls(text, scan)) lost.push(`${f}:${u.line}  ${u.text}`)
    for (const v of applyOptOuts(text, scan.violations)) {
      byRule[v.rule]++
      errors.push(`${f}:${v.line}  [${v.rule}]\n    ${v.text}`)
    }
  }

  if (lost.length) {
    console.error(`✗ log-args guard: the scanner lost ${lost.length} console.error/warn call(s) it should have reached (tokenizer desync — a swallowed region reads as clean):\n`)
    for (const l of lost) console.error(`  ${l}`)
    process.exit(1)
  }

  if (!explicit.length && calls < CALL_FLOOR) {
    console.error(`✗ log-args guard: only ${calls} console.error/warn call(s) seen across ${scanned} files (floor ${CALL_FLOOR}) — the scan is blind`)
    process.exit(1)
  }

  if (errors.length) {
    console.error(`\n✗ log-args guard: ${errors.length} finding(s) (${byRule.L1} L1, ${byRule.L2} L2, ${byRule.L3} L3, ${byRule.L4} L4, ${byRule.L5} L5)\n`)
    for (const e of errors) console.error(`  ${e}`)
    console.error('\n' + FIX)
    process.exit(1)
  }

  console.log(`✓ log-args guard: no violations (${calls} call(s) in ${scanned} server file(s))`)
}

main()
