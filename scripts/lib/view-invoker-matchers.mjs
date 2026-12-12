// Matchers and pure text helpers for the view-invoker guard
// (`scripts/check-view-invoker.mjs` / `npm run lint:invoker`).
//
// They live in their own module for the same reason `tap-target-matchers.mjs`
// does: **this guard's bugs are silent by construction.** It exists to catch a
// `CREATE OR REPLACE VIEW` that resets `security_invoker` back to definer
// semantics — an RLS bypass — and a matcher that fails to see a view at all
// prints the exact same "check-view-invoker: OK" as a guard that inspected
// every statement. Three bugs of that shape have now shipped in this one
// stripper — assume a fourth, and add its fixture to
// `scripts/__tests__/view-invoker-matchers.test.ts` ("the stripper family",
// a CONTROL/HIDDEN/TRAILING triple per shape) rather than patching in place:
//
//   * The comment stripper (`sql.replace(/--[^\n]*/g, '')`) was blind to
//     string literals. A `'--'` inside a DEFAULT value or a comment string
//     that shares a line with the next statement gets treated as a real line
//     comment and everything after it — including a live `CREATE VIEW` — is
//     blanked out. The view then never enters the scan: a missing
//     `security_invoker` on it would ship undetected.
//   * The block-comment strip (`/\/\*[\s\S]*?\*\//g`) closes at the FIRST
//     `*/`. Postgres block comments nest, so a genuinely commented-out
//     `/* … CREATE VIEW … */` containing a NESTED `/* … */` resurrects
//     everything after that inner close as live code — the opposite failure:
//     a view that was never going to run gets judged (and can be flagged) as
//     if it will.
//   * The dollar-quote branch SKIPPED the body instead of stripping it, so a
//     `--` comment inside a `DO $tag$ … $tag$` block was never blanked and the
//     prose in it was scanned as DDL. Found on PR #1073: the sentence "a
//     CREATE OR REPLACE VIEW drops the option silently", written in a comment
//     inside migration 20260908010000's `DO $verify$` block, was reported as
//     `CREATE VIEW drops` and failed a migration containing no view DDL at all.
//     Both polarities matter here: blanking the body wholesale would have been
//     the OPPOSITE bug (a real `CREATE VIEW` in a plpgsql body, or in an
//     `EXECUTE '…'` literal, going unseen), so the branch RECURSES.
//
// Fixed here with a single string/dollar-quote-aware, nesting-aware stripper.
// A third lead — the options region (`rest.slice(0, firstAsIndex)`) bleeding
// past a malformed CREATE VIEW with no `AS` into the NEXT statement's options
// — was also real (verified with a synthetic two-view file) even though such
// SQL could never actually apply; `extractOptionsRegion` now also bounds at
// the next `;`, which is free for every well-formed migration (the options
// list never contains one) and only changes behaviour for SQL that was never
// going to run anyway.
//
// A fourth gap was real and is closed (PR 4 T21): the rule was "the text
// MENTIONS security_invoker", an OR of the CREATE's own options and any
// same-file `ALTER VIEW … SET (… security_invoker …)`. So `WITH (security_invoker
// = false)`, `ALTER VIEW v SET (security_invoker = false)`, a CREATE `true`
// followed by an ALTER `false`, and a CREATE `true` followed by
// `RESET (security_invoker)` all passed as "fixed". It is now a VALUE rule,
// decided in FINAL STATEMENT ORDER per view (`analyzeMigrationSql`): the events
// for a CREATE are its own `WITH (…)` list, the later `ALTER VIEW <same bare
// name> SET|RESET (…)` statements up to the next CREATE of that name, and — the
// 20260601130000 house pattern, which must keep passing — the ALTERs that
// PRECEDE it back to the previous CREATE of that name. The LAST event that
// mentions the option decides, and only a TRUE value (`securityInvokerValue`:
// true / on / 1 / t / y / yes, quoted or not, any case, or the bare option)
// passes; `false`, `off`, `0`, an unknown value and a `RESET` do not, and no
// mention at all is unfixed. The option lists are read with a quote-aware
// paren reader, not a `[^)]*` regex, so a `)` inside a quoted value cannot end
// one early.
//
// One other lead was checked and is NOT a bug — recorded so nobody
// re-investigates it:
//   * The `create` regex's `.lastIndex` is read mid-loop, but nothing else
//     shares that regex OBJECT — `alterInvokerEvents` builds its own
//     `new RegExp(...)`, and a bare `/…/i` regex literal is a fresh object on
//     every evaluation — so there is no cross-contamination.
//
// The directory read, the BASELINE stamp filter, and the reporting /
// `process.exit` stay in the guard script.

/**
 * Blank out SQL comments while leaving every non-comment character — including
 * string and quoted-identifier contents — untouched.
 *
 * String/identifier-aware so a `--` or `/*` living inside a `'...'` or `"..."`
 * literal (a DEFAULT value, a descriptive comment column) is never mistaken
 * for a comment start. Dollar-quoted regions ($$...$$ / $tag$...$tag$, the
 * plpgsql function-body delimiter) get their DELIMITERS honoured and their
 * body stripped RECURSIVELY — the body is source, so its own comments are
 * real comments, while any live DDL in it stays visible. Block comments are
 * NESTING-aware, matching real Postgres comment semantics — a naive
 * `/\/\*[\s\S]*?\*\//` closes on the first `*/`, which un-comments the tail
 * of a nested `/* … /* … *\/ … *\/`.
 */
function stripSqlComments(sql) {
  const out = sql.split('')
  let i = 0
  while (i < sql.length) {
    const c = sql[i]
    if (c === "'" || c === '"') {
      // Single-quoted string literal / double-quoted identifier. SQL escapes
      // an embedded quote by doubling it (`''` / `""`), never backslash.
      i++
      while (i < sql.length) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) { i += 2; continue }
          i++
          break
        }
        i++
      }
      continue
    }
    if (c === '$') {
      // Dollar-quoted string: `$$ … $$` or `$tag$ … $tag$` (the plpgsql
      // function-body delimiter). `$1` / `$2` positional params don't match —
      // the tag, if present, must start with a letter or underscore.
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (m) {
        const delim = m[0]
        const bodyStart = i + delim.length
        const end = sql.indexOf(delim, bodyStart)
        const bodyEnd = end === -1 ? sql.length : end
        // RECURSE into the body rather than skipping it. A `DO $$ … $$` /
        // `CREATE FUNCTION … $tag$ … $tag$` body is SQL/plpgsql SOURCE, not
        // data: its `--` and `/* */` comments are real comments. Leaving them
        // verbatim let prose inside one ("a CREATE OR REPLACE VIEW drops the
        // option silently") be scanned as a real statement. Recursing — rather
        // than blanking the body wholesale — keeps the OTHER polarity safe: a
        // live `CREATE VIEW` inside a plpgsql body, or inside an
        // `EXECUTE '…'` literal there, must still be seen and judged.
        const inner = stripSqlComments(sql.slice(bodyStart, bodyEnd))
        for (let j = 0; j < inner.length; j++) out[bodyStart + j] = inner[j]
        i = end === -1 ? sql.length : end + delim.length
        continue
      }
    }
    const two = sql.slice(i, i + 2)
    if (two === '/*') {
      // Nesting-aware: track depth so an inner `/* … */` doesn't close the
      // outer comment early.
      let depth = 1
      let k = i + 2
      while (k < sql.length && depth > 0) {
        const pair = sql.slice(k, k + 2)
        if (pair === '/*') { depth++; k += 2; continue }
        if (pair === '*/') { depth--; k += 2; continue }
        k++
      }
      for (let j = i; j < k; j++) if (out[j] !== '\n') out[j] = ' '
      i = k
      continue
    }
    if (two === '--') {
      let k = i
      while (k < sql.length && sql[k] !== '\n') { out[k] = ' '; k++ }
      i = k
      continue
    }
    i++
  }
  return out.join('')
}

/**
 * Find every `CREATE [OR REPLACE] VIEW [IF NOT EXISTS] <name>` in already
 * comment-stripped SQL. `<name>` may be schema-qualified (`public.v_x`) and/or
 * quoted (`"v_x"`).
 *
 * Deliberately does NOT match `CREATE MATERIALIZED VIEW` — there is no
 * "materialized" alternative in the pattern, and Postgres materialized views
 * can't take `security_invoker` anyway (they're skipped by design, not by
 * accident — revoke `anon` on those by hand instead).
 *
 * A fresh `RegExp` is built on every call — the guard, and any test driving
 * this function repeatedly, must never share one `/g` instance's `lastIndex`
 * across separate scans.
 */
function findCreateViews(code) {
  const re = /create\s+(?:or\s+replace\s+)?view\s+(?:if\s+not\s+exists\s+)?([a-z0-9_."]+)/gi
  const hits = []
  let m
  while ((m = re.exec(code)) !== null) {
    hits.push({ viewName: m[1], startIndex: m.index, afterIndex: re.lastIndex })
  }
  return hits
}

/**
 * The view's options live between its name and the `AS` that opens the query
 * body — `rest` is the stripped code starting right after the matched name.
 *
 * Bounded at the first top-level `;` as well as the first `AS`: a view's
 * `WITH (...)` options list can never legally contain a semicolon, so this is
 * a no-op for every well-formed migration, but it stops a malformed
 * `CREATE VIEW` with no `AS` at all from reading the options of the NEXT
 * statement in the file as its own.
 */
function extractOptionsRegion(rest) {
  const asMatch = /\bas\b/i.exec(rest)
  const asIdx = asMatch ? asMatch.index : -1
  const semiIdx = rest.indexOf(';')
  if (asIdx === -1 && semiIdx === -1) return rest
  if (asIdx === -1) return rest.slice(0, semiIdx)
  if (semiIdx === -1) return rest.slice(0, asIdx)
  return rest.slice(0, Math.min(asIdx, semiIdx))
}

/** The unqualified, unquoted tail of a (possibly `"schema"."name"`) view name. */
function bareViewName(viewName) {
  return viewName.replace(/"/g, '').split('.').pop()
}

/**
 * Read the text inside the parenthesis that opens at `openIdx` (the index of
 * the `(` itself) in comment-stripped `code`.
 *
 * Quote-aware, so a `)` or `,` inside a `'…'` / `"…"` value does not end or
 * split the list, and nesting-aware. Returns `null` for an unterminated list
 * (a malformed statement that could never apply) rather than reading on into
 * whatever statement follows — the caller then skips it.
 */
function readParenList(code, openIdx) {
  let depth = 0
  let i = openIdx
  while (i < code.length) {
    const c = code[i]
    if (c === "'" || c === '"') {
      i++
      while (i < code.length) {
        if (code[i] === c) {
          if (code[i + 1] === c) { i += 2; continue }
          break
        }
        i++
      }
      i++
      continue
    }
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return code.slice(openIdx + 1, i)
    }
    i++
  }
  return null
}

/** Split an option list on its top-level commas (quote- and paren-aware). */
function splitOptionList(list) {
  const items = []
  let depth = 0
  let cur = ''
  let i = 0
  while (i < list.length) {
    const c = list[i]
    if (c === "'" || c === '"') {
      let j = i + 1
      while (j < list.length) {
        if (list[j] === c) {
          if (list[j + 1] === c) { j += 2; continue }
          break
        }
        j++
      }
      cur += list.slice(i, j + 1)
      i = j + 1
      continue
    }
    if (c === '(') depth++
    else if (c === ')') depth--
    if (c === ',' && depth === 0) {
      items.push(cur)
      cur = ''
    } else {
      cur += c
    }
    i++
  }
  items.push(cur)
  return items
}

// One `name [= value]` entry of a reloption list. The name may be quoted.
const OPTION_ITEM_RE = /^\s*(?:"([^"]*)"|([A-Za-z0-9_.]+))\s*(?:=\s*([\s\S]*?))?\s*$/

// What Postgres's `parse_bool` reads as true (it takes any prefix of `true` and
// `yes` from one letter, and `on` only in full — a lone `o` is ambiguous).
// Everything else — `false`, `off`, `0`, `no`, an unknown word — is not true.
const TRUE_VALUE_RE = /^(?:t(?:r(?:ue?)?)?|y(?:es?)?|on|1)$/i

function isTrueValue(rawValue) {
  let v = rawValue.trim()
  // `'true'` / `"on"`; a run of quotes (`''true''`) is how the same option looks
  // inside an EXECUTE '…' literal, where the scan still reads it.
  const quoted = /^(['"]+)([\s\S]*?)\1$/.exec(v)
  if (quoted) v = quoted[2]
  return TRUE_VALUE_RE.test(v)
}

/**
 * The value of `security_invoker` in one reloption LIST — the text between the
 * parentheses of `WITH (…)` / `SET (…)` / `RESET (…)`, not the whole clause.
 *
 *   true  — a TRUE value (`true`, `on`, `1`, `t`, `y`, `yes`; quoted or not, any
 *           case) or the bare option, which Postgres reads as true
 *   false — any other value: `false`, `off`, `0`, an unknown word, an empty value
 *   null  — the list does not mention `security_invoker` at all
 *
 * If the list names it more than once the LAST mention wins. For a `RESET (…)`
 * list any non-null result means "reset", which the caller maps to false.
 */
function securityInvokerValue(optionsText) {
  let value = null
  for (const item of splitOptionList(optionsText)) {
    const m = OPTION_ITEM_RE.exec(item)
    if (!m) continue
    const key = (m[1] ?? m[2]).toLowerCase()
    if (key !== 'security_invoker') continue
    value = m[3] === undefined ? true : isTrueValue(m[3])
  }
  return value
}

/** `securityInvokerValue` of a CREATE VIEW's own `WITH (…)` list, from its options region. */
function createOptionsValue(optionsRegion) {
  const w = /\bwith\s*\(/i.exec(optionsRegion)
  if (!w) return null
  const list = readParenList(optionsRegion, w.index + w[0].length - 1)
  return list === null ? null : securityInvokerValue(list)
}

/**
 * Every `ALTER VIEW <name> SET (…)` / `RESET (…)` for this view that mentions
 * `security_invoker`, in file order, as `{ index, value }` — `value` is true
 * for a SET of a true value, false for a SET of any other value and for a
 * RESET (which restores the default, false). An ALTER that does not mention the
 * option yields no event.
 *
 * `code` must already be comment-stripped. `viewName` may be schema-qualified
 * and/or quoted; only the bare (unqualified, unquoted) tail is matched, so an
 * `ALTER VIEW public.v_x` belongs to a `CREATE VIEW v_x` and vice versa.
 */
function alterInvokerEvents(code, viewName) {
  const bare = bareViewName(viewName)
  const re = new RegExp(
    // The schema qualifier may itself be QUOTED — `ALTER VIEW "public"."v_x"`,
    // which is how pg_dump and the Supabase SQL editor spell it. The alternative
    // used to be `(?:[a-z0-9_]+\\.)?`, unquoted-only, so that spelling read as no
    // ALTER at all and a view fixed by the house pattern was reported as unfixed.
    `alter\\s+view\\s+(?:if\\s+exists\\s+)?(?:(?:"[^"\\n]+"|[a-z0-9_]+)\\s*\\.\\s*)?"?${bare}"?\\s+(set|reset)\\s*\\(`,
    'gi',
  )
  const events = []
  let m
  while ((m = re.exec(code)) !== null) {
    const list = readParenList(code, re.lastIndex - 1)
    if (list === null) continue
    const mentioned = securityInvokerValue(list)
    if (mentioned === null) continue
    events.push({ index: m.index, value: m[1].toLowerCase() === 'reset' ? false : mentioned })
  }
  return events
}

/**
 * Do the same-file ALTERs for this view END on a TRUE `security_invoker`?
 * `from`/`to` bound the statements considered (a character range of `code`);
 * by default the whole text. The last mention decides, so a later
 * `SET (security_invoker = false)` or `RESET (security_invoker)` undoes an
 * earlier `= true`.
 */
function alterSetsInvoker(code, viewName, from = 0, to = code.length) {
  const events = alterInvokerEvents(code, viewName).filter((e) => e.index >= from && e.index < to)
  return events.length > 0 && events[events.length - 1].value === true
}

/** The finding message for one unguarded view — identical to what the guard prints. */
function reasonFor(viewName) {
  return (
    `CREATE VIEW ${viewName} without WITH (security_invoker = true) — ` +
    `a replace RESETS the flag and reverts the view to definer semantics ` +
    `(RLS bypass; advisor lint 0010). Restate the option and the grants.`
  )
}

/**
 * Judge every `CREATE VIEW` in one migration file's SQL, independently.
 *
 * Pure — no filesystem, no `process.exit` — so a test can drive the rule with
 * a synthetic SQL string. Returns one entry per `CREATE VIEW` found, in file
 * order.
 *
 * `ok` is decided in FINAL STATEMENT ORDER per view: the events for one CREATE
 * are its own `WITH (…)` options, every `ALTER VIEW <same bare name> SET|RESET
 * (…)` after it (up to the next CREATE of that name), and — the 20260601130000
 * house pattern — the ALTERs that PRECEDE it back to the previous CREATE of
 * that name. The LAST event that mentions `security_invoker` decides, and it
 * must be a TRUE value; none at all means unfixed. (The rule used to be "the
 * text mentions the option anywhere", an OR, which passed `= false`, and a
 * CREATE `true` followed by an ALTER `false` or `RESET`.)
 */
function analyzeMigrationSql(sql) {
  const code = stripSqlComments(sql)
  const hits = findCreateViews(code)
  const bares = hits.map((h) => bareViewName(h.viewName).toLowerCase())
  const results = []
  hits.forEach((hit, k) => {
    // The window of statements that belong to THIS create: from the previous
    // CREATE of the same bare name to the next one.
    let lo = 0
    for (let j = k - 1; j >= 0; j--) {
      if (bares[j] === bares[k]) { lo = hits[j].startIndex; break }
    }
    let hi = code.length
    for (let j = k + 1; j < hits.length; j++) {
      if (bares[j] === bares[k]) { hi = hits[j].startIndex; break }
    }
    const events = alterInvokerEvents(code, hit.viewName).filter((e) => e.index >= lo && e.index < hi)
    const own = createOptionsValue(extractOptionsRegion(code.slice(hit.afterIndex)))
    if (own !== null) events.push({ index: hit.startIndex, value: own })
    events.sort((a, b) => a.index - b.index)
    const ok = events.length > 0 && events[events.length - 1].value === true
    results.push({ viewName: hit.viewName, ok, reason: ok ? '' : reasonFor(hit.viewName) })
  })
  return results
}

export {
  stripSqlComments,
  findCreateViews,
  extractOptionsRegion,
  securityInvokerValue,
  alterInvokerEvents,
  alterSetsInvoker,
  reasonFor,
  analyzeMigrationSql,
}
