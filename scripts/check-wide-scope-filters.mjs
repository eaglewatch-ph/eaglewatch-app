#!/usr/bin/env node
// Static guard: a wide-scope id list must not be inlined into a PostgREST
// `.in()` filter on a scope column.
//
// THE BUG. Every id in `.in(col, ids)` is spelled out in the request URL. Past
// roughly 8KB the proxy truncates it, PostgREST answers on the PARTIAL list, and
// nothing errors — you get plausible-but-wrong numbers, not a failure. Measured
// against prod: McDonald's is 223 detachments (+115 stores), Planet Sports 82,
// the whole org 638. The UIR queue's scope `.or()` reached 13,212 encoded chars.
//
// WHY THE COLUMN, NOT THE VARIABLE NAME. 710 call sites pass a variable to
// `.in()`; flagging by name would bury the real ones, because a supervisor scope
// (max 26) and an admin's client-wide scope (223) are spelled identically —
// `scopeIds`, `detIds`. What is reliable is the COLUMN: a filter on
// `detachment_id` / `store_id` / `client_id` is a scope filter, and a scope
// filter is exactly the thing that goes wide when an admin reaches the page.
//
// Calibrated against the 17 sites PR #785 fixed: this rule flags 17 of the 18
// files that PR touched. (The 18th is lib/supabase/chunked-in.ts — the helper
// itself, correctly not a call site.) Provenance-based detection was tried first
// and caught ZERO of them: the worst offender, lib/dtr-actions.ts's bulk UPDATE,
// receives its ids as a function PARAMETER, so nothing in that file reveals how
// wide the list is. Do not "improve" this back into dataflow analysis.
//
// NOT FLAGGED — the ways this codebase already stays safe:
//   • the shared helpers, `selectInChunks` / `selectAllInChunks` / `chunkedIn`
//     (anything inside their callback argument)
//   • the hand-rolled loop, `for (const ids of chunk(detIds, 50))` — 47 sites
//   • literal arrays and UPPER_SNAKE constants — bounded status/enum lists
//   • a single id: `.in('detachment_id', [one])` is a literal
//
// A NOTE ON WHAT "ALREADY SCOPED" DOES NOT PROVE. lib/dtr-actions.ts passed its
// ids through `intersectAllowed(detachmentIds, allowed)` and was still the worst
// site in the set, because for an admin `allowed` is null and the intersect is a
// no-op. So the guard deliberately does NOT treat "looks scoped" as safe.
//
// THE FIX IT ASKS FOR: `selectAllInChunks` (lib/supabase/chunked-in.ts), which
// batches the filter at 50 AND pages each batch. Where chunking does not compose
// — a paginated + counted query, or an `.or()` — use an RPC taking the ids as a
// `uuid[]` POST-body param; see
// supabase/migrations/20260622120000_uir_queue_scope_rpcs.sql.
//
// Escape hatch for a genuine false positive — grep-able at review time:
//   // wide-scope-ok: <why>        (on the filter line, or the line above)
//
// Grep-grade by design, like its sibling guards: pure text analysis, no DB and
// no TS compilation.
// Usage: node scripts/check-wide-scope-filters.mjs

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Columns whose id lists follow the client/org hierarchy, so they go wide the
 * moment an admin views the page. A filter on any other column is out of scope
 * for this guard — guard ids, module ids and the like are bounded by the query
 * that produced them, and flagging them would drown the signal.
 */
const SCOPE_COLS = [
  'detachment_id',
  'store_id',
  'client_id',
  'home_detachment_id',
  'prior_detachment_id',
  'detachments.client_id',
  'detachment_client_id',
  'employees.detachment_id',
]

/** Helpers whose callback argument already chunks the filter. */
const CHUNK_HELPERS = ['selectInChunks', 'selectAllInChunks', 'chunkedIn', 'chunkIds']

/** The reason must sit on the same line as the marker, as with `replay-ok:`. */
// 🚨 Defect found while auditing negative coverage: a bare `\S+` with no
// anchor is satisfied by the comment's OWN terminator. `/* wide-scope-ok: */`
// has no reason at all, but the first non-space text after the colon is `*/`
// itself — two non-space characters, which `\S+` happily matches — so a
// reasonless block-comment marker silently opted out. `(?!\*\/)` (the same
// fix tap-target-matchers.mjs's OPT_OUT already uses) rules out the marker
// matching when the next non-space token IS the terminator.
// The bare `\*` alternative is not decoration: `/** wide-scope-ok: … */` is the
// JSDoc spelling, and 1,701 files in this repo write block comments that way.
// Without it the marker is invisible and the `.in(` stays flagged — output
// identical to having written no marker at all, so the positive control on such
// a file proves nothing. check-action-authz.mjs's OPT_OUT already carries the
// same alternative, for the same reason.
const OPT_OUT = /(?:\/\/|\/\*|\*)[ \t]*wide-scope-ok:[ \t]*(?!\*\/)\S+/

// ---------------------------------------------------------------------------
// Offset-preserving scanner. Characters are replaced with spaces rather than
// deleted (as in check-migration-replay-guard.mjs), so an index into the
// scrubbed text is still an index into the original file and the reported line
// numbers are trustworthy.
// ---------------------------------------------------------------------------

function scrub(src) {
  const out = src.split('')
  const n = src.length
  let i = 0
  const blank = (a, b) => {
    for (let k = a; k < Math.min(b, n); k++) if (out[k] !== '\n') out[k] = ' '
  }

  while (i < n) {
    const c = src[i]
    const d = src[i + 1]

    if (c === '/' && d === '/') {
      let j = src.indexOf('\n', i)
      if (j === -1) j = n
      blank(i, j)
      i = j
      continue
    }
    if (c === '/' && d === '*') {
      const j = src.indexOf('*/', i + 2)
      const end = j === -1 ? n : j + 2
      blank(i, end)
      i = end
      continue
    }
    // 🚨 Defect found while auditing negative coverage: single/double-quoted
    // strings were previously left completely unrecognized by this scanner (on
    // purpose — see the comment on the backtick branch below — so that a
    // literal `.in('detachment_id', …)` still matches after scrubbing). But
    // that means a `//` or `/*` embedded INSIDE such a string — a URL constant
    // (`'https://x.com/callback'`) or an example pattern (`'a/*b'`) anywhere
    // else in the same file — was read as a real comment opener. A `//` mid-
    // string blanks the rest of that line (which can eat a real `.in()` call
    // sharing the line); an unterminated `/*` with no later `*/` anywhere in
    // the file blanks EVERYTHING after it, silently hiding every subsequent
    // wide-scope filter. This is the tap-target guard's
    // `accept="image/*"`-never-closes bug, in this guard's own scanner.
    // Skip the whole string in one step, WITHOUT blanking it — content must
    // stay intact for the main regex, only comment-detection must not fire
    // inside it.
    if (c === "'" || c === '"') {
      let j = i + 1
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === c) { j++; break }
        if (src[j] === '\n') break // unterminated — bail rather than eat the newline
        j++
      }
      i = j
      continue
    }
    // Template literals only: their `${…}` must not be read as code. Single and
    // double quotes are left intact so `.in('detachment_id', …)` still matches.
    if (c === '`') {
      let j = i + 1
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === '`') break
        j++
      }
      blank(i + 1, j)
      i = j + 1
      continue
    }
    i++
  }
  return out.join('')
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length

/** [start, end) of the balanced parenthesis group opening at `open`. */
function balancedRange(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')') {
      depth--
      if (depth === 0) return [open, i + 1]
    }
  }
  return null
}

/** Byte ranges of every shared-chunk-helper call — filters inside are safe. */
function chunkHelperRanges(text) {
  const ranges = []
  for (const helper of CHUNK_HELPERS) {
    // Optional generic argument: selectAllInChunks<Row>(…)
    const re = new RegExp(`\\b${helper}\\s*(?:<[^<>()]*>\\s*)?\\(`, 'g')
    let m
    while ((m = re.exec(text))) {
      const open = text.indexOf('(', m.index)
      if (open === -1) continue
      const range = balancedRange(text, open)
      if (range) ranges.push(range)
    }
  }
  return ranges
}

/**
 * Variables bound to one batch by a hand-rolled chunk loop — the 47-site
 * pattern `for (const ids of chunk(detIds, 50))`. Any callee whose name
 * contains "chunk" counts, which covers chunk/chunkIds/chunkArray alike.
 */
function chunkLoopVars(text) {
  const vars = new Set()
  for (const m of text.matchAll(/\bfor\s*\(\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s+of\s+[\w$.]*[Cc]hunk\w*\s*\(/g)) {
    vars.add(m[1])
  }
  // `chunkIds(ids).map((chunk) => …)` / `.forEach((chunk) => …)`
  for (const m of text.matchAll(/[\w$.]*[Cc]hunk\w*\s*\([^()]*\)\s*\.\s*(?:map|forEach|flatMap)\s*\(\s*(?:async\s*)?\(?\s*([A-Za-z_$][\w$]*)/g)) {
    vars.add(m[1])
  }
  // `const chunk = ids.slice(i, i + N)` — the manual slice form.
  for (const m of text.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*[\w$.]+\.slice\(/g)) {
    vars.add(m[1])
  }
  return vars
}

// ---------------------------------------------------------------------------
// Per-file analysis
// ---------------------------------------------------------------------------

/**
 * @param {string} src raw TS/TSX source
 * @returns {{problems: Array<{line:number, col:string, varName:string, detail:string}>}}
 */
export function analyzeSource(src) {
  const text = scrub(src)
  const problems = []
  if (!/\.in\(/.test(text)) return { problems }

  const safeRanges = chunkHelperRanges(text)
  const loopVars = chunkLoopVars(text)
  const srcLines = src.split('\n')
  // The marker may sit anywhere in the STATEMENT the `.in(` belongs to, not
  // just on the line above it. In a chained builder —
  //
  //     // wide-scope-ok: bounded to one client
  //     const rows = await supabase
  //       .from('t')
  //       .select('*')
  //       .in('detachment_id', ids)
  //
  // — the natural place to write it is above the statement, three lines up, and
  // a two-line lookback could not see it. 633 `.in(` calls in this tree sit on
  // their own chained line, so this is the common shape, not the exotic one.
  //
  // Walked, not widened to a fixed N: step up through chain continuations to
  // the statement's first line, then through the contiguous comment/blank lines
  // above it, and stop. A fixed lookback would let one marker silently exempt
  // an unrelated `.in(` in the PREVIOUS statement — and a scope filter answered
  // on a truncated list is a wrong number, not a small tap target.
  const optedOutAt = (line) => {
    let i = line - 1 // 0-based index of the `.in(` line
    if (OPT_OUT.test(srcLines[i] ?? '')) return true
    while (i > 0 && /^\s*[.?]/.test(srcLines[i] ?? '')) i-- // up the chain
    for (let k = i; k >= 0; k--) {
      const t = (srcLines[k] ?? '').trim()
      if (OPT_OUT.test(t)) return true
      if (k === i) continue // the statement's own first line
      if (t === '' || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue
      break
    }
    return false
  }

  const cols = SCOPE_COLS.map((c) => c.replace('.', '\\.')).join('|')
  const re = new RegExp(`\\.in\\(\\s*(['"])(${cols})\\1\\s*,\\s*([A-Za-z_$][\\w$.?\\[\\]]*)`, 'g')

  let m
  while ((m = re.exec(text))) {
    const col = m[2]
    const varExpr = m[3]
    const root = varExpr.replace(/[?[\]]/g, '').split('.')[0]

    // A batch variable, however it was produced.
    if (loopVars.has(root) || root === 'chunk' || root === 'batch') continue
    // A bounded constant list: UPPER_SNAKE by convention.
    if (/^[A-Z][A-Z0-9_]*$/.test(root)) continue
    // Already inside a shared chunk helper's callback.
    if (safeRanges.some(([a, b]) => m.index >= a && m.index < b)) continue

    const line = lineOf(text, m.index)
    if (optedOutAt(line)) continue

    problems.push({
      line,
      col,
      varName: varExpr,
      detail:
        `\`.in('${col}', ${varExpr})\` inlines every id into the request URL. ` +
        `A scope filter goes wide as soon as an admin reaches it — 223 detachments ` +
        `for McDonald's, 638 org-wide — and a truncated URL is answered on the ` +
        `partial list with no error`,
    })
  }

  return { problems }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HOW_TO_FIX = `
How to fix — chunk the filter AND page each chunk:

  import { selectAllInChunks } from '@/lib/supabase/chunked-in'

  const rows = await selectAllInChunks<Row>(detachmentIds, (chunk) =>
    supabase.from('dtr_entries').select('…').in('detachment_id', chunk))

Prefer selectAllInChunks over selectInChunks wherever the row count matters —
the latter drops a failed chunk's rows silently, which is the same symptom as
the truncation it exists to prevent.

Chunking does NOT compose with a paginated + counted query, or with .or().
There, filter server-side via an RPC taking the ids as a uuid[] POST-body param
— see supabase/migrations/20260622120000_uir_queue_scope_rpcs.sql.

If the list is genuinely bounded — a supervisor scope caps at 26, an SA scope at
27 — annotate the line:

  // wide-scope-ok: supervisor scope, max 26 detachments
  .in('detachment_id', scopeIds)

Note that passing ids through an intersect does NOT make them narrow: for an
admin the allow-list is null and the intersect is a no-op. That is exactly how
lib/dtr-actions.ts's bulk UPDATE became the worst site in PR #785.

Why this matters: past ~8KB the proxy truncates the query string and PostgREST
answers on a PARTIAL id list. Nothing errors — the numbers are just wrong. See
docs/agent-guide/hard-rules.md#h12.
`

const SCAN_DIRS = ['app', 'lib', 'components']
const EXT = new Set(['.ts', '.tsx'])

function sourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') sourceFiles(full, out)
    } else if (EXT.has(path.extname(entry.name)) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

function main() {
  const root = process.cwd()
  const failures = []
  let scanned = 0

  for (const dir of SCAN_DIRS) {
    for (const full of sourceFiles(path.join(root, dir)).sort()) {
      scanned++
      const src = fs.readFileSync(full, 'utf8')
      if (!/\.in\(/.test(src)) continue
      for (const p of analyzeSource(src).problems) {
        failures.push({ file: path.relative(root, full), ...p })
      }
    }
  }

  if (failures.length > 0) {
    console.error(`\nWide-scope filter guard FAILED (${failures.length} problem(s)):\n`)
    for (const f of failures) {
      console.error(`  • ${f.file}:${f.line}`)
      console.error(`    ${f.detail}`)
    }
    console.error(HOW_TO_FIX)
    process.exit(1)
  }

  console.log(`✓ ${scanned} source files, no wide id list inlined into a scope-column .in() filter`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main()
