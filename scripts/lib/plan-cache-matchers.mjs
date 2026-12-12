// Matchers for the plan-cache pin guard (`scripts/check-plan-cache-pins.mjs`,
// `npm run lint:plan-cache`). Pure text, no filesystem, no DB — so
// scripts/__tests__/plan-cache-matchers.test.ts can drive every rule with
// synthetic migration strings.
//
// WHY THIS RULE EXISTS
//
// Postgres builds a GENERIC plan on the sixth execution of a cached statement.
// In a plpgsql function every filter arrives as a plan parameter, so under a
// generic plan nothing folds to a constant, every row estimate collapses to
// rows=1, and the planner picks nested loops re-executed once per row. Measured
// on production 2026-09-07, `uir_stats` on ONE pooled connection:
//
//   1,734 · 1,745 · 1,712 · 1,567 · 1,567 · 16,094 · 11,538 ms
//                                            ^^^^^^ the sixth call
//
// and 2026-09-08, `ci_stats` on its real 90-day payload: 421 ms custom vs
// 6,485 ms generic. The fix is a function-level `SET plan_cache_mode =
// 'force_custom_plan'`, not another query rewrite.
//
// 🚨 THE TRAP THIS GUARD EXISTS FOR. `CREATE OR REPLACE FUNCTION … SET
// search_path = public` REPLACES THE WHOLE proconfig ARRAY. It does not merge.
// So a later migration that restates the body — for a reason that has nothing
// to do with performance — SILENTLY DROPS the plan_cache_mode pin, with no
// error, no warning and no visible change until the sixth page load on a
// PostgREST connection weeks later. Verified on prod inside a rolled-back
// transaction:
//
//   after create   proconfig = {search_path=public}
//   after alter    proconfig = {search_path=public,plan_cache_mode=force_custom_plan}
//   after replace  proconfig = {search_path=public}          <-- pin gone
//
// Same family as the `security_invoker` flag a `CREATE OR REPLACE VIEW` resets,
// which is what check-view-invoker.mjs exists for.
//
// THE RULE. Once any migration has established a function-level SET on a
// function that is (at any point in the history) plan-cache-pinned, no later
// `CREATE OR REPLACE FUNCTION` of that function may drop it. Both options are
// covered, not just plan_cache_mode: `search_path` lives in the same proconfig
// array and is dropped by exactly the same replace, and losing it is a security
// regression smuggled in by a performance one.
//
// It is expressed as a REPLAY of the proconfig array across the whole migration
// history in stamp order, because that is literally what Postgres does:
//
//   CREATE [OR REPLACE] FUNCTION f … SET a … SET b   ->  state[f] = {a, b}   (replaces)
//   ALTER FUNCTION f SET c = …                       ->  state[f] += {c}     (merges)
//   ALTER FUNCTION f RESET c / RESET ALL             ->  state[f] -= {c} / {}
//   DROP FUNCTION f                                  ->  state[f] forgotten
//
// A violation is a CREATE whose option set is missing something the state
// carried a moment before. Migrations older than the first pin are therefore
// grandfathered automatically, with no BASELINE constant to fall stale: at the
// time they ran, there was nothing to drop.
//
// SAME-FILE REMEDIATION IS ACCEPTED. A migration that restates the body and
// then re-pins it with an `ALTER FUNCTION` later in the SAME file ends with the
// right proconfig, and migrations run in a transaction, so there is no window.
// It is accepted and the finding is suppressed. The definition form is still
// the one to prefer, and the finding text says so, because the alter form is
// what leaves the next author's replace unprotected.
//
// OPT-OUT, in place and per function, matching the `-- table-grant-ok:` /
// `-- replay-ok:` convention already used across this repo (no central
// allowlist to fall stale):
//
//     -- plan-cache-ok: <function> — <why>
//
// The reason is mandatory.
//
// GREP-GRADE BY DESIGN, and these are the known edges:
//   * Keyed on the BARE function name, not the full signature. Two overloads of
//     the same name are treated as one function, so pinning `f(jsonb)` and then
//     creating `f(text)` would read as a drop. There are no overloads in the
//     pinned family; if one ever appears, this is the line to change.
//   * Dollar-quoted bodies are blanked before any STRUCTURAL match, so prose
//     and plpgsql inside a body cannot be read as DDL. The one exception is read
//     on purpose: an `execute $head$create or replace function …` inside a DO
//     block — the live-body edit the stats RPCs are maintained with — is a real
//     replace and is replayed like one (`dynamicCreateEvents`). Until 2026-09-30
//     this note said "the corpus contains none"; it held eleven, all on pinned
//     functions, and deleting the pin from one of them left this guard green.
//     `execute format(…)` with a literal function name is read too; a header
//     whose NAME is a format placeholder, or one executed from a variable, is
//     still not seen.
//   * It reads migration TEXT, so it only ever proves the REPOSITORY is right.
//     The live half of the invariant is asserted inside
//     20260907230000_uir_stats_force_custom_plan.sql (and its ci_stats sibling),
//     which the from-zero replay job executes against a real Postgres.

import { stripSqlComments } from './view-invoker-matchers.mjs'
import { splitStatements, blankQuotedBodies, bareName } from './definer-grant-matchers.mjs'

/**
 * The functions this repo has MEASURED the generic-plan cliff on.
 *
 * This is not the guard's scan set — the scan set is derived from the migration
 * text, so a function pinned tomorrow is protected the day it lands. This list
 * exists for the opposite reason: it is the ANTI-BLINDNESS control. A matcher
 * that stops seeing `SET plan_cache_mode` derives an EMPTY family and then
 * reports a clean run over every migration in the repo, which is the shared
 * failure mode of every guard in scripts/. So each name here that the corpus
 * mentions at all must come back out of the derivation, or the guard fails
 * saying it has gone blind.
 *
 * Names not present in a given branch's migrations are skipped: `ci_stats` does
 * not exist on main, and a guard that could only be green on one branch would
 * be deleted rather than fixed.
 */
const KNOWN_CLIFF_FUNCTIONS = ['ci_stats', 'uir_stats', 'uir_stats_base']

/** The option whose loss this guard was built for. */
const PIN_OPTION = 'plan_cache_mode'

/**
 * Blank every dollar-quoted body, leaving the `$tag$` delimiters and every
 * offset in place.
 *
 * `stripSqlComments` deliberately STEPS OVER a dollar-quoted region without
 * touching it, which is right for its own callers and wrong for this one: a
 * plpgsql body is full of the words this module matches on, and the header of
 * the very function being judged sits immediately before it.
 *
 * Written here rather than reused because `blankQuotedBodies(code)` also blanks
 * single-quoted strings, and this module needs a copy that keeps them — see
 * `scanTexts`.
 */
function blankDollarBodies(text) {
  const out = text.split('')
  let i = 0
  while (i < text.length) {
    if (text[i] === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))
      if (m) {
        const delim = m[0]
        const end = text.indexOf(delim, i + delim.length)
        const stop = end === -1 ? text.length : end + delim.length
        for (let k = i + delim.length; k < stop - delim.length; k++) {
          if (out[k] !== '\n') out[k] = ' '
        }
        i = stop
        continue
      }
    }
    i++
  }
  return out.join('')
}

/**
 * The two parallel readings of one migration file. Both preserve every offset
 * and every newline, so an index into one indexes the same character in the
 * other.
 *
 *   strict — comments, dollar-quoted bodies AND single-quoted strings blanked.
 *            Everything structural is matched against this: a string literal is
 *            prose, not SQL, and reading one as DDL is how the sibling guards
 *            have failed before (a `COMMENT ON … IS '… we grant nothing …'`
 *            read as a GRANT).
 *   loose  — comments and dollar-quoted bodies blanked, strings intact. Used
 *            only to read the VALUE of an option back out (`'force_custom_plan'`),
 *            which is informational.
 */
function scanTexts(sql) {
  const loose = blankDollarBodies(stripSqlComments(sql))
  const strict = blankQuotedBodies(loose, { dollar: false })
  return { strict, loose }
}

/** Comment-and-body-blanked code, for callers that only want the structural read. */
function codeText(sql) {
  return scanTexts(sql).strict
}

/**
 * The in-place opt-out markers, read from the RAW text — the marker IS a
 * comment, so it must be collected before comments are stripped.
 *
 * The same shape as `optOuts` in table-grant-matchers.mjs and
 * definer-grant-matchers.mjs: `--` or `/*`, an em dash, en dash, hyphen or
 * colon separator, and a mandatory reason. The `(?!\*\/)` is the #1041 lesson —
 * without it a reasonless `/* plan-cache-ok: f — *␘/` is satisfied by the
 * comment terminator's own `*`.
 *
 * 🚨 `[^\S\n]` — horizontal whitespace ONLY — and NOT `\s`, everywhere between
 * the marker and the reason. This was measured as a fail-open while writing the
 * guard: with `\s*` the separator search runs past the end of the line, so a
 * reasonless
 *
 *     -- plan-cache-ok: uir_stats
 *     -- anything at all on the next line
 *
 * is satisfied by the NEXT COMMENT'S OWN `--`, which supplies both the hyphen
 * and the non-space character the mandatory reason is checked with. Every
 * migration in this repo has a comment on the following line, so the mandatory
 * reason was not mandatory at all. Both sibling guards (table-grant-matchers.mjs,
 * definer-grant-matchers.mjs) carried the same bug and now use `[^\S\n]` too.
 */
function optOuts(sql) {
  const out = new Set()
  const re =
    /(?:--|\/\*)[^\S\n]*plan-cache-ok:[^\S\n]*([A-Za-z0-9_."]+)[^\S\n]*[-—–:][^\S\n]*(?!\*\/)\S/g
  let m
  while ((m = re.exec(sql)) !== null) out.add(bareName(m[1]))
  return out
}

/**
 * Every function-level `SET` option in one slice of code, as `{ name, value }`
 * in text order.
 *
 * All three legal spellings of the assignment are accepted — `SET x = v`,
 * `SET x TO v` and `SET x FROM CURRENT` — because a matcher that reads only the
 * first would report a correctly pinned function as unpinned, which is a false
 * red on correct SQL and destroys the delete-and-restore control.
 *
 * `slice` must come from the STRICT text: the option name is never inside a
 * quote, and matching against the loose text would let a string literal
 * mentioning `set search_path` register as a real clause. `looseSlice`, when
 * given, is the same span of the LOOSE text and is used only to recover the
 * value.
 *
 * @param {string} slice
 * @param {string | null} [looseSlice]
 * @returns {{ name: string, value: string | null }[]}
 */
function findSetOptions(slice, looseSlice = null) {
  const out = []
  const re = /\bset\s+([A-Za-z_][A-Za-z0-9_.]*)\s*(=|\bto\b|\bfrom\s+current\b)/gi
  let m
  while ((m = re.exec(slice)) !== null) {
    const name = m[1].toLowerCase()
    // `SET` is also plpgsql's assignment-free keyword in `UPDATE … SET col =`.
    // An UPDATE is never part of a CREATE FUNCTION header or an ALTER FUNCTION
    // statement, and both callers slice to exactly those, so no filter is
    // needed here — but the option name is lowercased so `Plan_Cache_Mode`
    // cannot slip past a case-sensitive comparison downstream.
    let value = null
    if (looseSlice) {
      const after = looseSlice.slice(m.index + m[0].length)
      const v = /^\s*('([^']*)'|[A-Za-z0-9_.]+)/.exec(after)
      if (v) value = (v[2] !== undefined ? v[2] : v[1]).toLowerCase()
    }
    out.push({ name, value })
  }
  return out
}

/** Every `RESET` in one slice, lowercased; `all` is the wildcard Postgres uses. */
function findResetOptions(slice) {
  const out = []
  const re = /\breset\s+(all\b|[A-Za-z_][A-Za-z0-9_.]*)/gi
  let m
  while ((m = re.exec(slice)) !== null) out.push(m[1].toLowerCase())
  return out
}

/** Every `CREATE [OR REPLACE] FUNCTION` head in one statement, as index + name. */
function createFunctionHeads(statement) {
  const re = /create\s+(?:or\s+replace\s+)?function\s+([A-Za-z0-9_."]+)\s*\(/gi
  const heads = []
  let m
  while ((m = re.exec(statement)) !== null) heads.push({ at: m.index, name: bareName(m[1]) })
  return heads
}

/**
 * Every `EXECUTE`d `CREATE [OR REPLACE] FUNCTION` inside a dollar-quoted body, as
 * 'create' events carrying the options the executed header declares.
 *
 * This is the live-body edit: the stats RPCs are ~900 lines and are never
 * restated, so a migration reads `prosrc`, splices it in memory and installs it
 * with
 *
 *     execute $head$create or replace function public.uir_stats(p jsonb)
 *     returns jsonb
 *     language plpgsql stable security invoker
 *       set search_path = public
 *       set plan_cache_mode = 'force_custom_plan'$head$ || ' as ' || quote_literal(v_src);
 *
 * (or the header split across a concatenation, `'create … returns ' || v_ret ||
 * $head$ … set … as $head$ || …`). That is a REAL replace, and it replaces the
 * whole proconfig array exactly like a plain one — but it lives inside a DO body,
 * which `scanTexts` blanks, so until 2026-09-30 it was invisible here: deleting
 * the pin from 20260930120000 left this guard green. Eleven such rebuilds of the
 * pinned stats functions were in the corpus by then.
 *
 * Read off `stripSqlComments(sql)`, which recurses into bodies, so a `--` comment
 * inside a DO block is already blank and cannot be read as DDL. The head must
 * follow `execute` and an opening quote directly: that is what separates a
 * statement that will run from prose in a `raise notice '…'` string. The
 * options are read from the head to the end of the EXECUTE statement (the next
 * `;`), which covers both spellings above; the body itself is a variable there,
 * never literal text, so its own `update … set` cannot be read as an option.
 *
 * `execute format($h$create or replace function public.f(p jsonb) … set
 * plan_cache_mode = %L$h$, …)` is read the same way: the name and every SET are
 * still literal text in the format string, and a `%L` value does not matter —
 * only the option NAME is judged.
 *
 * Known edges, deliberately not chased: a header whose function NAME is a
 * format placeholder (`public.%I(`) cannot say which function it replaces, and a
 * header assembled into a variable and executed later is not tied to its
 * `execute`; neither is seen. The corpus has neither (2026-09-30). The
 * post-install `proconfig` DO check (the pattern of 20260907230000) is the live
 * half for any migration that uses this shape.
 */
function dynamicCreateEvents(sql, lineOf) {
  const code = stripSqlComments(sql)
  const re =
    /\bexecute\s+(?:format\s*\(\s*)?(?:\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$|')\s*(create\s+(?:or\s+replace\s+)?function\s+([A-Za-z0-9_."]+)\s*\()/gi
  const events = []
  let m
  while ((m = re.exec(code)) !== null) {
    const at = m.index + m[0].length - m[1].length
    const semi = code.indexOf(';', at)
    const span = code.slice(at, semi === -1 ? code.length : semi)
    events.push({
      kind: 'create',
      fn: bareName(m[2]),
      options: findSetOptions(span, span),
      resets: [],
      line: lineOf(at),
      at,
      dynamic: true,
    })
  }
  return events
}

/**
 * The proconfig-affecting events in one migration file, in text order.
 *
 * Each event is `{ kind, fn, options, resets, line }` where `kind` is
 * 'create' | 'alter' | 'drop'. A 'create' carries the COMPLETE option set the
 * new definition declares — that is the whole point, since a create replaces
 * the array rather than merging into it.
 */
function parseMigrationEvents(sql) {
  const { strict, loose } = scanTexts(sql)
  const lineOf = (index) => strict.slice(0, index).split('\n').length
  const events = []

  // splitStatements consumes the delimiters, so offsets have to be tracked by
  // hand to keep `lineOf` honest. Statements come back in order and the text
  // between them is only the `;`, so a running cursor is enough.
  let cursor = 0
  for (const statement of splitStatements(strict)) {
    const at = strict.indexOf(statement, cursor)
    const base = at === -1 ? cursor : at
    cursor = base + statement.length + 1
    const looseStatement = loose.slice(base, base + statement.length)

    const alter = /^\s*alter\s+function\s+([A-Za-z0-9_."]+)/i.exec(statement)
    if (alter) {
      events.push({
        kind: 'alter',
        fn: bareName(alter[1]),
        options: findSetOptions(statement, looseStatement),
        resets: findResetOptions(statement),
        line: lineOf(base + alter.index),
        at: base + alter.index,
      })
      continue
    }

    const drop = /^\s*drop\s+function\s+(?:if\s+exists\s+)?([A-Za-z0-9_."]+)/i.exec(statement)
    if (drop) {
      events.push({ kind: 'drop', fn: bareName(drop[1]), options: [], resets: [], line: lineOf(base + drop.index), at: base + drop.index })
      continue
    }

    // 🚨 matchAll semantics, sliced PER function head: one statement can define
    // several functions, and judging only the first lets every later one
    // through unchecked — silently. The sibling guards both learned this the
    // hard way and say so in their own headers.
    const heads = createFunctionHeads(statement)
    heads.forEach((h, i) => {
      const end = i + 1 < heads.length ? heads[i + 1].at : statement.length
      events.push({
        kind: 'create',
        fn: h.name,
        options: findSetOptions(statement.slice(h.at, end), looseStatement.slice(h.at, end)),
        resets: [],
        line: lineOf(base + h.at),
        at: base + h.at,
      })
    })
  }

  events.push(...dynamicCreateEvents(sql, lineOf))
  // Text order is replay order, and a dynamic create sits INSIDE a DO statement, so
  // the two lists have to be merged by offset rather than concatenated.
  events.sort((a, b) => a.at - b.at)
  return events
}

/**
 * Replay every migration's proconfig events in stamp order and return the whole
 * history: the final state, the derived pinned family, and every create that
 * dropped an option it inherited.
 *
 * `files` is `[{ file, sql }]`, and MUST already be sorted — the stamp prefix is
 * the ordering and a caller that hands them over unsorted gets a replay that
 * never happened. `analyzeMigrations` sorts for you.
 *
 * Two passes are unavoidable: whether a function belongs to the pinned family
 * is only known after the whole history has run, and a drop that happens before
 * the last pin still matters.
 */
function replayProconfig(files) {
  const state = new Map()
  const family = new Set()
  const drops = []
  let creates = 0

  for (const { file, sql } of files) {
    const events = parseMigrationEvents(sql)
    // Remediation is a FILE-level fact: an ALTER re-adding an option later in
    // the same migration lands in the same transaction as the CREATE that lost
    // it, so the file as a whole never leaves the function unpinned.
    const rescuedByLater = (index, option) =>
      events.slice(index + 1).some((e) => e.kind === 'alter' && e.options.some((o) => o.name === option))

    events.forEach((event, index) => {
      const prev = state.get(event.fn)

      if (event.kind === 'drop') {
        state.delete(event.fn)
        return
      }

      if (event.kind === 'alter') {
        const next = new Set(prev || [])
        for (const r of event.resets) {
          if (r === 'all') next.clear()
          else next.delete(r)
        }
        for (const o of event.options) next.add(o.name)
        state.set(event.fn, next)
        if (next.has(PIN_OPTION)) family.add(event.fn)
        return
      }

      creates += 1
      const declared = new Set(event.options.map((o) => o.name))
      if (prev) {
        for (const option of prev) {
          if (declared.has(option)) continue
          drops.push({
            file,
            fn: event.fn,
            option,
            line: event.line,
            rescued: rescuedByLater(index, option),
            dynamic: Boolean(event.dynamic),
          })
        }
      }
      state.set(event.fn, declared)
      if (declared.has(PIN_OPTION)) family.add(event.fn)
    })
  }

  return { state, family, drops, creates }
}

/** Is this function mentioned by any function-level DDL anywhere in the corpus? */
function mentionsFunction(files, fn) {
  const re = new RegExp(`\\b(?:create|alter|drop)\\s+(?:or\\s+replace\\s+)?function\\s+[A-Za-z0-9_."]*\\b${fn}\\b`, 'i')
  return files.some(({ sql }) => re.test(codeText(sql)))
}

/** The finding message for one dropped option — identical to what the guard prints. */
function reasonFor(fn, option, dynamic = false) {
  const isPin = option === PIN_OPTION
  return (
    `CREATE OR REPLACE FUNCTION ${fn} drops \`SET ${option}\`. A replace REPLACES ` +
    `the whole proconfig array rather than merging into it, so restating this ` +
    `body without the clause silently unpins the function — no error, no ` +
    `warning.\n` +
    (isPin
      ? `    ${fn} is pinned because it is one of the functions the generic-plan ` +
        `cliff was MEASURED on: uir_stats went 1,567 ms -> 16,094 ms on the sixth ` +
        `call of a pooled connection, ci_stats 421 ms -> 6,485 ms. Losing the pin ` +
        `does not fail; it just gets 15x slower, weeks later, on production only.\n`
      : `    \`${option}\` was on this function before this migration and every ` +
        `later definition owes it. Losing \`search_path\` in particular is a ` +
        `security change smuggled in by an unrelated one.\n`) +
    (dynamic
      ? `    This replace is EXECUTEd from inside a DO block (a live-body edit), so the ` +
        `clause belongs in the executed header string, before the \`as\`:\n` +
        `      execute $head$create or replace function public.${fn}(p jsonb)\n` +
        `      returns jsonb\n` +
        `      language plpgsql stable security invoker\n` +
        `        set search_path = public\n` +
        `        set ${option} = ${isPin ? "'force_custom_plan'" : "…"}$head$ || ' as ' || quote_literal(v_src);\n` +
        `    and assert proconfig after it, as 20260907230000 does.\n`
      : '') +
    `    Restate it in the DEFINITION, where the next replace cannot lose it:\n` +
    `      create or replace function public.${fn}(…)\n` +
    `      returns …\n` +
    `      language plpgsql stable security invoker\n` +
    `        set search_path = public\n` +
    `        set ${option} = ${isPin ? "'force_custom_plan'" : '…'}\n` +
    `      as $fn$\n` +
    `    An \`alter function … set ${option}\` later in this same file is accepted ` +
    `too, but prefer the definition: the alter form leaves the NEXT author's ` +
    `replace unprotected, which is the exact bug this guard exists for.\n` +
    `    If unpinning is deliberate, say so in place:\n` +
    `      -- plan-cache-ok: ${fn} — <why>`
  )
}

/** The finding message for the anti-blindness control failing. */
function blindnessReasonFor(fn) {
  return (
    `${fn} appears in the migrations, but replaying the whole history leaves it ` +
    `with no \`${PIN_OPTION}\` pin. Either the pin was removed — a DROP and ` +
    `recreate does it as surely as a bare replace — or these matchers have gone ` +
    `blind to the spelling it is written in, and a blind matcher reports a CLEAN ` +
    `run over every migration in the repo, which is how every guard in scripts/ ` +
    `has failed before.\n` +
    `    ${fn} is on KNOWN_CLIFF_FUNCTIONS in scripts/lib/plan-cache-matchers.mjs ` +
    `because the cliff was measured on it against production. If it is genuinely ` +
    `being unpinned on purpose, take it off that list in the same commit and say ` +
    `why.`
  )
}

/**
 * Judge a whole migration corpus.
 *
 * `files` is `[{ file, sql }]` in any order. Returns `{ problems, family,
 * creates, files }`; `problems` is empty on a clean run and each entry already
 * carries the file it belongs to.
 *
 * Pure — no filesystem, no `process.exit` — so a test can drive the rule with
 * synthetic migrations.
 */
function analyzeMigrations(files) {
  const sorted = [...files].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
  const { state, family, drops, creates } = replayProconfig(sorted)
  const problems = []

  // 🚨 Two different questions, and conflating them leaves a hole.
  //   family    — was it EVER pinned? That is what decides which CREATEs the
  //               drop rule polices; a definition written before the first pin
  //               had nothing to drop.
  //   pinnedNow — is it pinned at the END of the history? That is what the
  //               control below has to ask, because `DROP FUNCTION` followed by
  //               a recreate leaves the function genuinely unpinned while never
  //               dropping anything: state was forgotten, so the CREATE has no
  //               predecessor to be measured against. Asking `family` here
  //               passed that corpus clean, which a test caught.
  const pinnedNow = new Set([...state].filter(([, opts]) => opts.has(PIN_OPTION)).map(([fn]) => fn))

  for (const drop of drops) {
    if (!family.has(drop.fn)) continue
    if (drop.rescued) continue
    const sql = sorted.find((f) => f.file === drop.file)?.sql ?? ''
    if (optOuts(sql).has(drop.fn)) continue
    problems.push({ file: drop.file, line: drop.line, fn: drop.fn, kind: 'dropped-set', reason: reasonFor(drop.fn, drop.option, drop.dynamic) })
  }

  for (const fn of KNOWN_CLIFF_FUNCTIONS) {
    if (pinnedNow.has(fn)) continue
    if (!mentionsFunction(sorted, fn)) continue
    problems.push({ file: '(corpus)', line: 0, fn, kind: 'blind', reason: blindnessReasonFor(fn) })
  }

  return {
    problems,
    family: [...family].sort(),
    pinned: [...pinnedNow].sort(),
    creates,
    files: sorted.length,
  }
}

export {
  KNOWN_CLIFF_FUNCTIONS,
  PIN_OPTION,
  blankDollarBodies,
  scanTexts,
  codeText,
  optOuts,
  findSetOptions,
  findResetOptions,
  createFunctionHeads,
  parseMigrationEvents,
  replayProconfig,
  mentionsFunction,
  reasonFor,
  blindnessReasonFor,
  analyzeMigrations,
}
