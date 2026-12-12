#!/usr/bin/env node
// Static guard: a migration that repairs PRODUCTION data must no-op off-prod.
//
// e2e CI rebuilds a throwaway Supabase and replays every migration from zero
// (.github/workflows/e2e.yml). A one-time data repair keyed to production rows
// finds nothing on that empty database. If its pre-flight then RAISEs — "expected
// exactly 1, found 0", "72 target rows missing" — `supabase db reset` dies and
// the whole Playwright suite stops reporting. It is not a test failure; it is the
// replay step, so the suite goes dark rather than red-with-a-reason.
//
// This has taken main down three times:
//   • 20260727200000_backfill_reseed_exit_dates   (#735 → fixed in #742)
//   • 20260728010200 episode exit-date repair  (#751 → fixed in #754)
//   • …and the same shape once before that.
// Every time, the repair was correct against prod and impossible anywhere else.
// e2e only runs on push-to-main, never on PRs, so none of them was catchable
// before landing. Hence a static guard rather than a fourth memory line.
//
// THE FIX THE GUARD ASKS FOR — the shape both live migrations now use:
//
//   IF v_matched = 0 THEN
//     RAISE NOTICE '…: no target rows present — not the production database, skipping';
//     RETURN;
//   END IF;
//   IF v_matched <> 1 THEN
//     RAISE EXCEPTION 'expected exactly 1 …, found %', v_matched;   -- still loud on prod
//   END IF;
//
// Nothing found ⇒ not prod ⇒ nothing to repair ⇒ skip. Something found but the
// wrong amount ⇒ prod drifted ⇒ fail exactly as loudly as before.
//
// WHAT IT FLAGS (top-level `DO` blocks only — a RAISE inside CREATE FUNCTION is
// runtime code, not a replay pre-flight, and is never considered):
//
//   A. "expects a positive count" — a RAISE EXCEPTION guarded by a condition
//      that is TRUE when every data count in the block is 0: `v <> 1`, `v < 1`,
//      `v = 0`, `v <= 0`, `NOT FOUND`. Only variables filled from a query over a
//      real table (`SELECT count(*) … INTO v FROM public.…`) or from
//      `GET DIAGNOSTICS v = ROW_COUNT` count — assertions over `pg_catalog` /
//      `information_schema`, and text math on `pg_get_functiondef`, describe the
//      SCHEMA, which the replay does build, so they are correct to raise.
//
//   B. "prod-keyed" — the file hardcodes production row UUIDs and has any
//      top-level DO block that RAISEs. This is the 20260727200000 shape, whose
//      pre-flight reads `IF v_missing > 0 THEN RAISE` — perfectly innocent-looking,
//      since it is the hardcoded id list, not the database, supplying the rows
//      that go missing. Rule A cannot see that; the id literals give it away.
//
//   C. "generated" — a script under scripts/ that EMITS migration SQL whose
//      pre-flight raises. Two of the three breakages came from such a generator
//      (`scripts/backfill_exit_dates_2026_07_27.py` writes straight into
//      supabase/migrations/ and its header says "do not hand-edit; re-run the
//      script to regenerate"), so hand-fixing only the .sql leaves the template
//      broken and the next run silently reintroduces the bug. A generator emits
//      a repair precisely because the ids come from production, so any raising
//      pre-flight in emitted SQL needs the escape — rule C does not wait for
//      rule A or B to recognise the shape.
//
// SATISFIED BY: an early `RETURN` under a zero-check (`IF v = 0 THEN … RETURN;`,
// `IF NOT EXISTS (…) THEN … RETURN;`) — in the same DO block for A and C,
// anywhere in the file for B. Escape hatch for a genuine false positive: a
// `-- replay-ok: <reason>` comment (`#` and `//` also accepted, for generators),
// which is grep-able at review time.
//
// Grep-grade by design (mirrors check-migration-versions.mjs): pure SQL text
// parsing, no DB and no TS compilation.
// Usage: node scripts/check-migration-replay-guard.mjs

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const UUID_LITERAL = /'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'/g
// The reason must sit on the same line as the marker — `\s*` would happily walk
// past the newline and accept the next statement as the justification. `#` and
// `//` are accepted so a generator can carry the marker in its own comment style.
// `/*` and a bare `*` alongside the line-comment prefixes: a Postgres block
// comment is ordinary SQL (five migrations in this tree already use one), and
// without them a perfectly good `/* replay-ok: <why> */` reads as no marker at
// all — the guard's output is identical either way. The `(?!\*\/)` is the other
// half of that: it stops a reasonless `/* replay-ok: */` from satisfying `\S+`
// with the comment terminator, which is the bug check-action-authz.mjs and
// check-wide-scope-filters.mjs both shipped.
const OPT_OUT = /(?:--|#|\/\/|\/\*|\*)[ \t]*replay-ok:[ \t]*(?!\*\/)\S+/

// ---------------------------------------------------------------------------
// Offset-preserving SQL scanner.
//
// Every transform below replaces characters with spaces rather than deleting
// them, so an index into any derived string is still an index into the original
// file — that is what makes the reported line numbers trustworthy.
// ---------------------------------------------------------------------------

/**
 * One left-to-right pass that understands the four things that can hide a `$$`
 * or a `;` from us: line comments, block comments, single-quoted strings and
 * dollar-quoted strings.
 *
 * @returns {{spans: Array<{tag:string,openStart:number,bodyStart:number,bodyEnd:number}>, comments: Array<[number,number]>, strings: Array<[number,number]>}}
 *   `spans` are the dollar-quoted regions found at THIS nesting level (the
 *   scanner jumps over a span rather than descending into it, so a `$q$…$q$`
 *   inside a `$mig$…$mig$` body is not reported here — rescan the body for it).
 */
function scanSql(sql) {
  const spans = []
  const comments = []
  const strings = []
  const n = sql.length
  let i = 0

  while (i < n) {
    const c = sql[i]

    if (c === '-' && sql[i + 1] === '-') {
      let j = sql.indexOf('\n', i)
      if (j === -1) j = n
      comments.push([i, j])
      i = j
      continue
    }

    if (c === '/' && sql[i + 1] === '*') {
      // Postgres block comments nest.
      let depth = 1
      let j = i + 2
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') {
          depth++
          j += 2
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth--
          j += 2
        } else {
          j++
        }
      }
      comments.push([i, j])
      i = j
      continue
    }

    if (c === "'") {
      let j = i + 1
      while (j < n) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") j += 2 // '' is an escaped quote, not the end
          else {
            j++
            break
          }
        } else j++
      }
      strings.push([i + 1, j - 1])
      i = j
      continue
    }

    if (c === '$') {
      const m = /^\$([A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 64))
      if (m) {
        const tag = m[0]
        const bodyStart = i + tag.length
        const close = sql.indexOf(tag, bodyStart)
        if (close === -1) {
          i += tag.length
          continue
        }
        spans.push({ tag, openStart: i, bodyStart, bodyEnd: close })
        i = close + tag.length
        continue
      }
    }

    i++
  }

  return { spans, comments, strings }
}

/** Replace every character in `ranges` with a space, keeping newlines (and length). */
function blank(text, ranges) {
  const out = text.split('')
  for (const [a, b] of ranges) {
    for (let k = Math.max(0, a); k < Math.min(out.length, b); k++) {
      if (out[k] !== '\n') out[k] = ' '
    }
  }
  return out.join('')
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length

// ---------------------------------------------------------------------------
// plpgsql block structure
// ---------------------------------------------------------------------------

/**
 * Walk a scrubbed plpgsql body and return every RAISE EXCEPTION / RETURN with
 * the IF condition that guards it, tracking nesting via an explicit stack so
 * `END IF` closes the right scope.
 *
 * @returns {Array<{kind:'raise'|'return', index:number, cond:string|null}>}
 */
function guardedStatements(body) {
  const re = /\b(END\s+IF|ELSIF|IF|RAISE\s+EXCEPTION|RETURN)\b/gi
  const stack = []
  const out = []
  let m

  while ((m = re.exec(body))) {
    const token = m[1].toUpperCase().replace(/\s+/g, ' ')

    if (token === 'END IF') {
      stack.pop()
      continue
    }

    if (token === 'IF' || token === 'ELSIF') {
      const then = /\bTHEN\b/i.exec(body.slice(m.index))
      const cond = then ? body.slice(m.index + m[1].length, m.index + then.index) : ''
      if (token === 'ELSIF') stack.pop()
      stack.push(cond.replace(/\s+/g, ' ').trim())
      // Skip the condition text so a `RETURN` inside e.g. `EXISTS (…)` is not
      // mistaken for a statement.
      if (then) re.lastIndex = m.index + then.index + 4
      continue
    }

    out.push({
      kind: token === 'RETURN' ? 'return' : 'raise',
      index: m.index,
      cond: stack.length ? stack[stack.length - 1] : null,
    })
  }

  return out
}

/**
 * Variables holding a count of DATA rows, as opposed to a fact about the schema.
 *
 * `SELECT count(*) INTO v FROM public.employees` counts data — zero on a replay.
 * `SELECT … INTO v FROM pg_proc`, or `v := length(v_def) - length(replace(…))`
 * over a `pg_get_functiondef`, asks about objects the replay genuinely creates,
 * so an assertion on it is correct to fire and must not be flagged.
 */
function dataCountVars(body) {
  const vars = new Set()

  // Statement splitting is safe here: string contents are already blanked, so
  // no `;` is hiding inside a literal.
  for (const stmt of body.split(';')) {
    const into = /\bSELECT\b[\s\S]*?\bINTO\s+(?:STRICT\s+)?([a-z_]\w*)/i.exec(stmt)
    if (into) {
      const relations = [...stmt.matchAll(/\b(?:FROM|JOIN)\s+([\w."]+)/gi)].map((r) =>
        r[1].toLowerCase().replace(/"/g, ''),
      )
      const touchesData = relations.some(
        (rel) => !rel.startsWith('pg_') && !rel.startsWith('information_schema.'),
      )
      if (touchesData) vars.add(into[1].toLowerCase())
    }

    const diag = /\bGET\s+DIAGNOSTICS\s+([a-z_]\w*)\s*=\s*ROW_COUNT/i.exec(stmt)
    if (diag) vars.add(diag[1].toLowerCase())
  }

  return vars
}

// ---------------------------------------------------------------------------
// Condition evaluation
// ---------------------------------------------------------------------------

/**
 * Rewrite `IS [NOT] DISTINCT FROM` into the comparison operator it is. For a
 * non-null count they are exactly `<>` and `=`, and plpgsql authors reach for
 * them freely — `v_matched IS DISTINCT FROM 1` was invisible to the assertion
 * reader below, which is the SILENT direction: the migration kills
 * `supabase db reset` on a from-zero replay and the guard prints ✓.
 *
 * A FUNCTION replacement, never a string: `.replace(re, '=')` is safe here but
 * the habit is not — `$&`, `$\`` and `$'` expand in a string replacement and
 * have corrupted a guard header and a memory file in this repo.
 */
const normalizeDistinct = (cond) =>
  cond
    .replace(/\bIS\s+NOT\s+DISTINCT\s+FROM\b/gi, () => '=')
    .replace(/\bIS\s+DISTINCT\s+FROM\b/gi, () => '<>')

/**
 * Peel a condition that is entirely wrapped in `NOT ( … )`, reporting the
 * polarity. Both readers below were blind to the wrapper, in OPPOSITE ways:
 * `IF NOT (v > 0) THEN RETURN` (a perfectly ordinary way to write the off-prod
 * escape) was not recognised as one, so a correct migration was reported; and
 * `IF NOT (v = 0) THEN RAISE` — which is FALSE at zero and cannot fire on a
 * replay — was reported because the reader saw the bare `v = 0` inside it.
 *
 * The closing paren must be the LAST character, matched by balance: a
 * `NOT (a) AND (b)` is not a wrapped condition and a greedy `\)\s*$` would
 * mis-read it as one.
 */
function unwrapNot(cond) {
  let c = cond.trim()
  let negated = false
  for (;;) {
    const m = /^NOT\s*\(/i.exec(c)
    if (!m) break
    let depth = 0
    let close = -1
    for (let i = m[0].length - 1; i < c.length; i++) {
      if (c[i] === '(') depth++
      else if (c[i] === ')') {
        depth--
        if (depth === 0) { close = i; break }
      }
    }
    if (close === -1 || c.slice(close + 1).trim() !== '') break
    c = c.slice(m[0].length, close).trim()
    negated = !negated
  }
  return { cond: c, negated }
}

/**
 * Does this condition mean "there IS something here"? Only used to read a
 * negated escape (`IF NOT (v > 0) THEN RETURN`), so it must be as exact as
 * `isEmptyCheck` itself — reading an escape that is not one is the silent
 * direction.
 */
function isPositiveCheck(cond) {
  if (/\bNOT\s+(?:EXISTS|FOUND)\b/i.test(cond)) return false
  return (
    /(?:\b[a-z_]\w*|\))\s*(?:>\s*0|>=\s*1)\b/i.test(cond) ||
    /\b0\s*<\s*[a-z_]\w*/i.test(cond) ||
    /\bEXISTS\s*\(/i.test(cond) ||
    /\bFOUND\b/i.test(cond)
  )
}

/** Is `0 <op> n` true? i.e. does this comparison fire when the count is zero? */
function firesAtZero(op, n) {
  switch (op) {
    case '<>':
    case '!=':
      return n >= 1
    case '=':
      return n === 0
    case '<':
      return n >= 1
    case '<=':
      return n >= 0
    case '>':
      return false
    case '>=':
      return n === 0
    default:
      return false
  }
}

const MIRROR = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '=': '=', '<>': '<>', '!=': '!=' }

/**
 * Comparisons in `cond` that are TRUE when every data count is 0 — the
 * assertions that can only ever pass against production.
 */
function positiveCountAssertions(cond, countVars) {
  if (!cond) return []
  const hits = []

  // A wrapping `NOT ( … )` inverts every comparison inside it. For a condition
  // with an AND/OR inside the wrapper that per-comparison inversion is only
  // approximate (De Morgan) — deliberately in the OVER-reporting direction,
  // which fails loud, never silent.
  const { cond: inner, negated } = unwrapNot(normalizeDistinct(cond))
  const fires = (op, n) => (negated ? !firesAtZero(op, n) : firesAtZero(op, n))

  const notFound = /\bNOT\s+FOUND\b/i.test(inner)
  const bareFound = !notFound && /\bFOUND\b/i.test(inner)
  if (negated ? bareFound : notFound) hits.push(negated ? 'NOT (FOUND)' : 'NOT FOUND')

  for (const m of inner.matchAll(/\b([a-z_]\w*)\s*(<>|!=|<=|>=|<|>|=)\s*(\d+)\b/gi)) {
    if (countVars.has(m[1].toLowerCase()) && fires(m[2], Number(m[3]))) hits.push(m[0].trim())
  }
  for (const m of inner.matchAll(/\b(\d+)\s*(<>|!=|<=|>=|<|>|=)\s*([a-z_]\w*)\b/gi)) {
    if (countVars.has(m[3].toLowerCase()) && fires(MIRROR[m[2]], Number(m[1])))
      hits.push(m[0].trim())
  }

  return hits
}

/**
 * Does this condition mean "there is nothing here"? — the off-prod escape.
 * Accepts both the `SELECT … INTO v_present; IF v_present = 0` form and an
 * inline `IF (SELECT count(*) …) = 0` subquery, hence the `)` alternative.
 */
function isEmptyCheck(cond) {
  if (!cond) return false
  const { cond: inner, negated } = unwrapNot(normalizeDistinct(cond))
  // `IF NOT (v > 0) THEN RETURN` is an empty check; `IF NOT (v = 0) THEN` is
  // its opposite. Only a SINGLE negated comparison is read — with an AND/OR
  // inside the wrapper the inversion is approximate, and an escape read too
  // generously is the one mistake this guard cannot afford (it skips the whole
  // block), so the compound case stays unrecognised and fails loud.
  if (negated) return !/\b(?:and|or)\b/i.test(inner) && isPositiveCheck(inner)
  return (
    /(?:\b[a-z_]\w*|\))\s*(?:=\s*0|<\s*1|<=\s*0)\b/i.test(inner) ||
    /\b0\s*=\s*[a-z_]\w*/i.test(inner) ||
    /\bNOT\s+EXISTS\b/i.test(inner) ||
    /\bNOT\s+FOUND\b/i.test(inner) ||
    /\b[a-z_]\w*\s+IS\s+NULL\b/i.test(inner)
  )
}

/**
 * `DO $tag$ … $tag$` blocks found by pattern alone, for SQL embedded in a host
 * language whose own quoting we deliberately do not parse.
 */
function embeddedDoSpans(source) {
  const spans = []
  for (const m of source.matchAll(/\bDO\s*(\$\w*\$)/gi)) {
    const tag = m[1]
    const bodyStart = m.index + m[0].length
    const close = source.indexOf(tag, bodyStart)
    if (close !== -1) spans.push({ tag, openStart: m.index, bodyStart, bodyEnd: close })
  }
  return spans
}

// ---------------------------------------------------------------------------
// Per-file analysis
// ---------------------------------------------------------------------------

/**
 * @param {string} sql raw migration text — or, for a generator, its whole source;
 *   the SQL scanner finds the embedded `DO $$ … $$` regardless of the host
 *   language's own quoting, because it keys on the `DO` before the opening tag.
 * @param {{generator?: boolean}} [options] a generator is held to rule C instead
 *   of A/B: emitted SQL that raises from a pre-flight always needs the escape.
 * @returns {{problems: Array<{rule:'A'|'B'|'C', line:number, detail:string}>, optedOut: boolean}}
 */
export function analyzeMigration(sql, options = {}) {
  const { generator = false } = options
  const top = scanSql(sql)
  const optedOut = OPT_OUT.test(sql)

  // A dollar-quoted region is a pre-flight block when the word immediately
  // before its opening tag is `DO`; anything else is a function body. Only the
  // top level matters here, so top-level comment blanking is enough to stop a
  // `-- … DO` comment from promoting a function body.
  //
  // A generator's SQL is embedded in Python or JS, whose quoting the SQL scanner
  // cannot read — one apostrophe in a docstring ("don't") throws off every quote
  // pair after it and the template disappears. Dollar-quoting is unambiguous and
  // effectively unique to SQL, so for generators find `DO $tag$ … $tag$` directly
  // and let the host language be whatever it likes.
  const topText = blank(sql, top.comments)
  const doBlocks = (generator ? embeddedDoSpans(sql) : top.spans.filter((s) => /\bDO\s*$/i.test(topText.slice(0, s.openStart))))
    .map((span) => ({ span, inner: scanSql(sql.slice(span.bodyStart, span.bodyEnd)) }))

  // File text with every comment removed — including those nested inside a DO
  // block — but literals intact, so hardcoded ids are visible and commented-out
  // ones are not.
  const withoutComments = blank(sql, [
    ...top.comments,
    ...doBlocks.flatMap(({ span, inner }) =>
      inner.comments.map(([a, b]) => [a + span.bodyStart, b + span.bodyStart]),
    ),
  ])

  const problems = []
  let fileHasRaise = false
  let fileHasEscape = false
  const blocks = []

  for (const { span, inner } of doBlocks) {
    // Blank comments, string contents and nested dollar-quoted constants so the
    // remaining text is pure plpgsql structure.
    const body = blank(sql.slice(span.bodyStart, span.bodyEnd), [
      ...inner.comments,
      ...inner.strings,
      ...inner.spans.map((s) => [s.bodyStart, s.bodyEnd]),
    ])

    const countVars = dataCountVars(body)
    const statements = guardedStatements(body)

    const escape = statements.some((s) => s.kind === 'return' && isEmptyCheck(s.cond))
    const raises = statements.filter((s) => s.kind === 'raise')

    if (raises.length) fileHasRaise = true
    if (escape) fileHasEscape = true

    blocks.push({ span, body, countVars, statements, escape, raises })

    if (escape || generator) continue

    for (const raise of raises) {
      const hits = positiveCountAssertions(raise.cond, countVars)
      if (hits.length) {
        problems.push({
          rule: 'A',
          line: lineOf(sql, span.bodyStart + raise.index),
          detail:
            `RAISE EXCEPTION guarded by \`${hits.join(', ')}\` — this asserts a POSITIVE row ` +
            `count, so it fires on a from-zero replay where the count is 0`,
        })
      }
    }
  }

  // Rule C. File-level, like rule B: one escape covers the emitted repair. The
  // post-assert block of a generated backfill legitimately has none of its own —
  // it counts rows it just wrote, which is 0 on an empty database either way.
  if (generator && fileHasRaise && !fileHasEscape) {
    const first = blocks.find((b) => b.raises.length)
    problems.push({
      rule: 'C',
      line: lineOf(sql, first.span.bodyStart + first.raises[0].index),
      detail:
        `emits a pre-flight DO block that RAISEs with no off-prod escape — regenerating ` +
        `would write a migration that can only ever succeed against production`,
    })
  }

  // Skipped for generators: rule C already covers every raising pre-flight they
  // emit, and their ids arrive at runtime rather than as literals anyway.
  const uuids = generator ? [] : [...withoutComments.matchAll(UUID_LITERAL)]
  if (uuids.length && fileHasRaise && !fileHasEscape) {
    // Point at the assertion, not at the id list — that is where the fix goes.
    const first = blocks.find((b) => b.raises.length)
    problems.push({
      rule: 'B',
      line: lineOf(sql, first.span.bodyStart + first.raises[0].index),
      detail:
        `hardcodes ${uuids.length} production row id${uuids.length === 1 ? '' : 's'} and RAISEs ` +
        `from a pre-flight DO block — on a from-zero replay every one of those rows is absent`,
    })
  }

  return { problems, optedOut }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HOW_TO_FIX = `
How to fix — add the off-prod early return ABOVE the assertion, inside the same
DO block:

  IF v_matched = 0 THEN
    RAISE NOTICE '<migration>: no target rows present — not the production database, skipping';
    RETURN;
  END IF;
  IF v_matched <> 1 THEN
    RAISE EXCEPTION 'expected exactly 1 …, found %', v_matched;
  END IF;

Nothing found means it is not prod and there is nothing to repair. A wrong
non-zero count still fails loudly, so real production drift is caught exactly
as before. If the check is genuinely safe on an empty database, annotate the
file with a \`-- replay-ok: <why>\` comment (\`#\` and \`//\` also accepted).

For a [rule C] hit, fix the GENERATOR's template and re-run it — patching only
the .sql it emitted leaves the next run free to reintroduce the bug.

Why this matters: CI rebuilds a throwaway Supabase and replays every migration
from zero. One raise in the replay step kills \`supabase db reset\`. See
.github/workflows/migration-replay.yml (every migration PR) and e2e.yml.
`

const GENERATOR_EXT = new Set(['.py', '.mjs', '.js', '.ts'])
// The lint scripts quote SQL in their own comments and docs; they generate nothing.
const NOT_A_GENERATOR = /^check-.*\.mjs$/

/**
 * Every candidate generator under scripts/, recursively.
 *
 * `__tests__` is skipped, and that is load-bearing rather than tidiness. A
 * guard's own unit test embeds migration SQL as a FIXTURE — that is the whole
 * point of it — including the raising pre-flights this guard exists to catch.
 * `GENERATOR_EXT` covers `.ts`, so without this skip the next test to carry a
 * `DO $$ … RAISE EXCEPTION … $$` fixture would be read as a generator emitting
 * a prod-only repair, and rule C would fail the build on a string that never
 * reaches a database.
 *
 * This guard's own test now lives at `scripts/__tests__/`, co-located with
 * every other guard's test. It used to sit in `__tests__/scripts/`, where it
 * escaped the scan for the accidental reason that it was outside `scripts/`
 * at all; the skip above is what carries it now, deliberately.
 *
 * Positive-controlled both directions when the tests were moved, because a
 * green run proves nothing on its own: drop a `.test.ts` carrying a raising
 * `DO` block into `scripts/__tests__/`, delete the `'__tests__'` term below,
 * and `npm run lint:replay` fails with `[rule C]` on that file; restore the
 * term and it passes with the scan count unchanged (83 scripts). Note the
 * count is the tell — the co-located tests must never be scanned, so if it
 * jumps to 96 the skip has stopped matching.
 *
 * One trap if you re-run that control: this guard's own test contains
 * `replay-ok:` inside a fixture (it tests the opt-out path), so the whole file
 * reads as opted-out and stays green even unskipped. Use a FRESH file with no
 * `replay-ok:` anywhere, or the control silently proves nothing.
 */
function generatorFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '__tests__') generatorFiles(full, out)
    } else if (GENERATOR_EXT.has(path.extname(entry.name)) && !NOT_A_GENERATOR.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

function main() {
  const root = process.cwd()
  const migrationsDir = path.join(root, 'supabase', 'migrations')
  const scriptsDir = path.join(root, 'scripts')

  const targets = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => ({ file: path.join('supabase/migrations', f), full: path.join(migrationsDir, f), generator: false }))

  if (fs.existsSync(scriptsDir)) {
    for (const full of generatorFiles(scriptsDir).sort()) {
      targets.push({ file: path.relative(root, full), full, generator: true })
    }
  }

  const failures = []
  let optedOutCount = 0
  let migrationCount = 0
  let generatorCount = 0

  for (const { file, full, generator } of targets) {
    const source = fs.readFileSync(full, 'utf8')
    if (generator) generatorCount++
    else migrationCount++
    if (!/RAISE\s+EXCEPTION/i.test(source)) continue

    const { problems, optedOut } = analyzeMigration(source, { generator })
    if (!problems.length) continue
    if (optedOut) {
      optedOutCount++
      continue
    }
    for (const p of problems) failures.push({ file, ...p })
  }

  if (failures.length > 0) {
    console.error(`\nMigration replay guard FAILED (${failures.length} problem(s)):\n`)
    for (const f of failures) {
      console.error(`  • ${f.file}:${f.line}  [rule ${f.rule}]`)
      console.error(`    ${f.detail}`)
    }
    console.error(HOW_TO_FIX)
    process.exit(1)
  }

  console.log(
    `✓ ${migrationCount} migrations + ${generatorCount} scripts, no prod-only pre-flight assertions` +
      (optedOutCount ? ` (${optedOutCount} opted out via replay-ok:)` : ''),
  )
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main()
