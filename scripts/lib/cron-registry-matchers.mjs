// Parsers for the cron-registry guard
// (`scripts/check-cron-registry.mjs` / `npm run lint:crons`).
//
// They live in their own module for the same reason
// `scripts/lib/tap-target-matchers.mjs` does: **this guard's job is to keep
// vercel.json and lib/cron-health/registry.ts in lockstep, and every parser
// here is a grep-grade regex over TS source, not a real parse — so a regex
// that silently matches nothing (or matches the wrong span) produces the
// exact same "OK" line as a guard that actually read the file.** When that
// happens a scheduled job runs unmonitored and nobody finds out until it has
// been silently broken for weeks. Four traps were confirmed while writing the
// tests in `scripts/__tests__/cron-registry-matchers.test.ts`; three were
// SILENT (the exact failure mode this whole exercise exists to eliminate) and
// have been fixed with real brace/bracket matching instead of a naive regex:
//
//   * `LITERAL_HEAD_RE` used to require the hand-written literal's closing
//     `}` at column 0 (`\n\}`, not `\n\s*\}`). An indented closing brace made
//     the entry disappear ENTIRELY — no problem reported, just silently
//     absent from `entries`. FIXED: `parseHandWrittenLiterals` now finds the
//     opening `{` and brace-matches forward (`matchingBrace`), so indentation
//     is irrelevant. If the braces are genuinely unbalanced it now reports a
//     problem instead of vanishing.
//   * The `MONITORED_CRONS` array capture used to stop at the first literal
//     `]` anywhere in the array body — including one that appears inside a
//     `//` comment (e.g. a comment mentioning a TS array type). Everything
//     after that point was silently dropped from the list, and every real
//     entry past the cut was then wrongly reported as "defined but NOT in
//     MONITORED_CRONS" even though it genuinely was. FIXED:
//     `parseMonitoredMembership` now finds the opening `[` and
//     bracket-matches forward (`matchingBracket`).
//   * The membership set stripped `//` line comments but not `/* */` block
//     comments. A block comment sharing a line with an identifier corrupted
//     that set entry (`'/* note */\n  c'` instead of `'c'`), so a real member
//     was wrongly reported as missing. FIXED: `stripArrayComments` strips
//     both forms before splitting on commas.
//   * `parseCronCalls`'s body capture used to be LAZY up to the first `}`
//     immediately followed by `)`. A plain nested config object (`audience: {
//     admins: true }`) never tripped this — there is always one more `}`
//     (the call's own close) between any inner `}` and the final `)`. It DID
//     trip on a nested function-call value (`degradedDrillHref:
//     buildHref({foo:1})`), because that inner `}` sits directly against a
//     `)`; if `key`/`schedule` happened to appear before the truncation point
//     they still parsed, which was the dangerous shape — an entry that looks
//     fully parsed while everything after the call silently vanished. No
//     config value in the live registry is shaped like this (verified), so
//     it was a latent trap rather than a live bug — but latent traps become
//     live the next time someone edits the file, so FIXED the same way as
//     the other two: `parseCronCalls` finds the call's opening `{` and
//     brace-matches forward, then asserts the next non-whitespace character
//     is the call's closing `)` (reporting a problem, not silence, if not).
//
//   * A cron declared through a same-file alias/wrapper of the definers
//     (`const def = definePgCron; export const x = def({...})`) or as a
//     literal annotated `: PgCronCron` / `: MonitoredCron` never matched the
//     two head patterns, so it was absent from `entries` and the "is it in
//     MONITORED_CRONS" check never saw it. FIXED: `resolveDefiners` resolves
//     aliases/wrappers to a fixpoint, the literal head accepts every cron
//     annotation, `findUnrecognisedCronConsts` fails CLOSED on any top-level
//     const holding both `key:` and `schedule:` that no parser attempted, and
//     `analyzeRegistry` also checks the reverse direction (every
//     MONITORED_CRONS member maps to a parsed cron).
//
// One trap was left alone because it already fails LOUD, not silently:
// `KEY_RE`/`SCHEDULE_RE` only accept single-quoted strings — a double-quoted
// or backtick key/schedule simply fails to parse, which surfaces as an
// explicit "could not parse key/schedule" problem. Same for
// `VERCEL_CRON_PATH_RE` rejecting a trailing slash / nested path — it falls
// through to an explicit "does not match /api/cron/<key>" problem. Nothing
// to fix there: the guard already can't go silently blind on those inputs.
//
// So, as in the tap-target test file, the assertions in the paired test are
// mostly NEGATIVE — what a parser must NOT silently drop, and what it must
// still correctly parse despite an indentation/comment/nesting shape that
// used to defeat it — because a happy-path test alone would have passed
// against all of the above.
//
// File reads, `fs.existsSync`, reporting and `process.exit` stay in the
// guard script; everything here is pure string-in, data-out. Brace/bracket
// matching is quote-aware (a `{`/`}`/`[`/`]` inside a string literal doesn't
// affect nesting depth) but otherwise grep-grade — no TS parser, no new
// dependency.

/** The two canonical definers and the mode each produces. Same-file aliases
 *  and wrappers are resolved on top of these (see `resolveDefiners`). */
export const BASE_DEFINERS = { defineHeartbeatCron: 'heartbeat', definePgCron: 'pg_cron' }

/** `export const foo = <definer>(` — only the HEAD, for any definer name in
 *  `names` (the canonical two plus resolved aliases/wrappers). The `(` that
 *  follows is the call's; the config `{...}` is found by brace-matching. */
export function buildCallHeadRe(names) {
  const alt = [...names].map((n) => n.replace(/[$]/g, '\\$')).join('|')
  return new RegExp(`^(?:export\\s+)?const\\s+(\\w+)(?:\\s*:\\s*[\\w<>\\[\\]| ]+?)?\\s*=\\s*(${alt})\\s*\\(`, 'gm')
}

/** `export const foo: HeartbeatCron = {` (also `PgCronCron` / `MonitoredCron`)
 *  — only the HEAD; the matching `{...}` is found by brace-matching. */
export const LITERAL_HEAD_RE = /^(?:export\s+)?const\s+(\w+)\s*:\s*(HeartbeatCron|PgCronCron|MonitoredCron)\s*=\s*\{/gm

/** `MONITORED_CRONS: MonitoredCron[] = [` — only the HEAD; the matching
 *  `[...]` is found by bracket-matching from here. */
export const MONITORED_ARRAY_HEAD_RE = /MONITORED_CRONS:\s*MonitoredCron\[\]\s*=\s*\[/

/** `key: '...'` — single-quoted only. A double-quoted or backtick key is a
 *  silent miss: this simply fails to match, same as no `key:` at all, and
 *  the caller reports "could not parse key/schedule". Left as-is: it already
 *  fails loud (see the header docblock). */
export const KEY_RE = /key:\s*'([^']+)'/

/** `schedule: '...'` — same single-quote-only shape as `KEY_RE`. */
export const SCHEDULE_RE = /schedule:\s*'([^']+)'/

/** `/api/cron/<key>` with no trailing slash and no nested path segment. */
export const VERCEL_CRON_PATH_RE = /^\/api\/cron\/([^/]+)$/

/** When a `//` or block comment starts at `i`, the index of its last character
 *  (the one before the newline for a line comment); otherwise -1. */
function commentEnd(src, i) {
  if (src[i] !== '/') return -1
  if (src[i + 1] === '*') {
    const end = src.indexOf('*/', i + 2)
    return end === -1 ? src.length : end + 1
  }
  if (src[i + 1] === '/') {
    const end = src.indexOf('\n', i)
    return end === -1 ? src.length : end - 1
  }
  return -1
}

/** Index of the `}` that closes the `{` at `open`, or -1 if unbalanced.
 *  Quote- and comment-aware: a `{`/`}` inside a string literal or comment does
 *  not affect depth, and an apostrophe in a comment opens no string. */
export function matchingBrace(src, open) {
  let depth = 0
  let quote = null
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    const ce = commentEnd(src, i)
    if (ce !== -1) { i = ce; continue }
    if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i
  }
  return -1
}

/** Index of the `]` that closes the `[` at `open`, or -1 if unbalanced.
 *  Same quote-aware shape as `matchingBrace`, for `[`/`]` instead. */
export function matchingBracket(src, open) {
  let depth = 0
  let quote = null
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === '\\') { i++; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '[') depth++
    else if (c === ']' && --depth === 0) return i
  }
  return -1
}

/** Strip both `//` line comments and `/* *​/` block comments. The
 *  MONITORED_CRONS array body is just identifiers, commas and comments — no
 *  string literals — so a non-quote-aware stripper is grep-grade-safe here. */
export function stripArrayComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

/** True if the first non-whitespace character starting at `i` is `)`. Used
 *  to confirm a brace-matched config object is really the sole argument of
 *  its `define*Cron(...)` call, not just some unrelated `{...}` in the file. */
function nextNonSpaceIsCloseParen(src, i) {
  return /^\s*\)/.test(src.slice(i))
}

/** Pull `key` / `schedule` out of a define*Cron(...) call body or a
 *  hand-written literal body. Shared by both entry parsers below. */
function parseKeySchedule(body) {
  return {
    key: KEY_RE.exec(body)?.[1],
    schedule: SCHEDULE_RE.exec(body)?.[1],
  }
}

/** Split an object-literal body on its top-level commas (quote- and
 *  bracket-aware), dropping `//` and block comments. */
function splitTopLevel(body) {
  const parts = []
  let cur = ''
  let depth = 0
  let quote = null
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (quote) {
      cur += c
      if (c === '\\') cur += body[++i] ?? ''
      else if (c === quote) quote = null
    } else if (commentEnd(body, i) !== -1) {
      i = commentEnd(body, i)
      cur += ' '
    } else if (c === '"' || c === "'" || c === '`') {
      quote = c
      cur += c
    } else if (c === ',' && depth === 0) {
      parts.push(cur)
      cur = ''
    } else {
      if ('{[('.includes(c)) depth++
      else if ('}])'.includes(c)) depth--
      cur += c
    }
  }
  parts.push(cur)
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** The wrapper's config parameter: its FIRST parameter. `first` is its name when
 *  it is a plain identifier; `fields` the names a destructuring pattern binds under their own key. */
function wrapperConfigParam(span) {
  const none = { first: null, fields: new Set() }
  const arrow = /^(?:export\s+)?const\s+\w+\s*(?::[^=]+)?=\s*(?:async\s*)?(\w+)\s*=>/.exec(span)
  if (arrow) return { first: arrow[1], fields: new Set() }
  const open = span.indexOf('(')
  if (open === -1) return none
  let depth = 0
  let close = -1
  for (let i = open; i < span.length; i++) {
    if (span[i] === '(') depth++
    else if (span[i] === ')' && --depth === 0) { close = i; break }
  }
  if (close === -1) return none
  const param = splitTopLevel(span.slice(open + 1, close))[0] ?? ''
  if (param.startsWith('{')) {
    const fields = new Set()
    for (const f of splitTopLevel(param.slice(1, matchingBrace(param, 0)))) {
      // Keep a binding only when its source key is its local name (`{ schedule }`,
      // not the alias `{ cadence: schedule }`).
      const id = /^(\w+)\s*(?::\s*(\w+))?/.exec(f)
      if (id && (id[2] ?? id[1]) === id[1]) fields.add(id[1])
    }
    return { first: null, fields }
  }
  return { first: /^(\w+)/.exec(param)?.[1] ?? null, fields: new Set() }
}

/** Does this wrapper span's definer-call config set `field` itself, to anything
 *  but a quoted literal (literal-vs-literal is compared separately) or a plain
 *  forward of its own parameter's same-named field, in a position the caller's
 *  spread would not override (after the spread, or with no spread at all)? */
function wrapperOverridesField(span, field, definers) {
  const { first, fields } = wrapperConfigParam(span)
  const callRe = new RegExp(`\\b(?:${[...definers.keys()].map((d) => d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\s*\\(\\s*\\{`, 'g')
  for (let m; (m = callRe.exec(span)); ) {
    const open = m.index + m[0].length - 1
    const close = matchingBrace(span, open)
    // An unmatched config (e.g. a regex literal read as a comment) is not safe to skip.
    if (close === -1) return true
    const props = splitTopLevel(span.slice(open + 1, close))
    // Only a spread of the wrapper's config (first) parameter hands the caller's fields
    // back; any other spread (`...metadata`) does not restore a field set before it.
    let lastSpread = -1
    props.forEach((p, i) => {
      const sp = /^\.\.\.\s*(\w+)$/.exec(p)
      if (sp && sp[1] === first) lastSpread = i
    })
    for (let i = 0; i < props.length; i++) {
      if (i < lastSpread) continue
      const prop = props[i]
      const kv = new RegExp(`^${field}\\s*:\\s*([\\s\\S]+)$`).exec(prop)
      const value = kv ? kv[1].trim() : prop === field ? field : null
      if (value === null) continue
      if (/^'[^']+'$/.test(value)) continue
      if (value === field && fields.has(field)) continue
      const fwd = new RegExp(`^(\\w+)\\??\\.${field}$`).exec(value)
      if (fwd && fwd[1] === first) continue
      return true
    }
  }
  return false
}

/** Column-0 declaration/comment starts: the span of a top-level const runs
 *  from its own line to the next line matching this. */
const TOP_LEVEL_START_RE = /^(?:export\s|const\s|let\s|var\s|function\s|async\s+function\s|type\s|interface\s|import\s|\/\*|\/\/)/

/** Slice of `src` covering the top-level function/const named `name` (up to
 *  the next column-0 declaration or comment), or '' when not found. */
function topLevelSpan(src, name) {
  const lines = src.split('\n')
  const head = new RegExp(`^(?:export\\s+)?(?:async\\s+)?(?:const|function)\\s+${name}\\b`)
  const start = lines.findIndex((l) => head.test(l))
  if (start === -1) return ''
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (TOP_LEVEL_START_RE.test(lines[i])) { end = i; break }
  }
  return lines.slice(start, end).join('\n')
}

/** Resolve the names that behave like `defineHeartbeatCron` / `definePgCron`
 *  in this file, to a fixpoint:
 *    - an alias   `const def = definePgCron`            (not a call)
 *    - a wrapper  `function mk(..) { return definePgCron({..}) }` or
 *                 `const mk = (..) => definePgCron({..})`
 *  Returns Map<name, mode> including the two canonical definers. */
export function resolveDefiners(src) {
  const definers = new Map(Object.entries(BASE_DEFINERS))
  const declRe = /^(?:export\s+)?(?:async\s+)?(?:(?:const|let)\s+(\w+)|function\s+(\w+))/gm
  const names = []
  for (let m; (m = declRe.exec(src)); ) names.push(m[1] ?? m[2])
  for (let changed = true; changed; ) {
    changed = false
    for (const name of names) {
      if (definers.has(name)) continue
      const span = topLevelSpan(src, name)
      if (!span) continue
      // Alias: `const name = <definer>` with no call parenthesis.
      const alias = new RegExp(`^(?:export\\s+)?(?:const|let)\\s+${name}\\s*(?::[^=]+)?=\\s*(\\w+)\\s*(?:;|$)`, 'm').exec(span)
      if (alias && definers.has(alias[1])) {
        definers.set(name, definers.get(alias[1]))
        changed = true
        continue
      }
      // Wrapper: its own span calls a known definer. The `{ key..}` of a
      // `const x = definePgCron({..})` registry entry is NOT a wrapper, so a
      // span only counts when `name` is a function / arrow function.
      const isFn = new RegExp(`^(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\b`, 'm').test(span)
        || new RegExp(`^(?:export\\s+)?const\\s+${name}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:\\([^)]*\\)|\\w+)\\s*(?::[^=]+)?=>`, 'm').test(span)
      if (!isFn) continue
      for (const [d, mode] of [...definers]) {
        if (new RegExp(`\\b${d}\\s*\\(`).test(span)) {
          definers.set(name, mode)
          changed = true
          break
        }
      }
    }
  }
  return definers
}

/** Spans of every alias/wrapper between `definer` and the base definers: the
 *  definer's own span, then (breadth-first) each known definer that span names
 *  or aliases. Null when the chain cannot be walked (a cycle or a missing
 *  span), so the caller fails closed. */
function definerChainSpans(src, definer, definers) {
  const spans = []
  const seen = new Set([definer])
  const queue = [definer]
  while (queue.length) {
    const name = queue.shift()
    const span = topLevelSpan(src, name)
    if (!span) return null
    spans.push(span)
    for (const d of definers.keys()) {
      if (seen.has(d) || !new RegExp(`\\b${d}\\b`).test(span)) continue
      seen.add(d)
      if (!BASE_DEFINERS[d]) queue.push(d)
    }
  }
  return spans
}

/** Parse every call of `defineHeartbeatCron` / `definePgCron` — or of a
 *  same-file alias/wrapper of them (`resolveDefiners`) — in `src`.
 *  Pure: takes registry.ts source text, returns entries + problems — no
 *  filesystem, no vercel.json. `attempted` lists every const a parser tried
 *  (parsed or reported), for the unrecognised-const backstop in
 *  `analyzeRegistry`.
 *
 *  Finds each call's HEAD by regex, then brace-matches forward from the
 *  opening `{` to find the true end of the config object — this is what
 *  makes it correct on a nested object/call value where a naive lazy regex
 *  would truncate (see the header docblock). A wrapper called with plain
 *  arguments (`mk('foo')`) has no `{` config: key/schedule are read from the
 *  call's arguments, then from the wrapper's own body. */
export function parseCronCalls(src) {
  const entries = []
  const problems = []
  const attempted = []
  const definers = resolveDefiners(src)
  const re = buildCallHeadRe(definers.keys())
  for (let m; (m = re.exec(src)); ) {
    const [, constName, definer] = m
    const mode = definers.get(definer)
    attempted.push(constName)
    const parenOpen = m.index + m[0].length - 1 // index of the `(`
    const braceAt = /^\s*\{/.exec(src.slice(parenOpen + 1))
    let body
    let spans = []
    if (braceAt) {
      const open = parenOpen + 1 + braceAt[0].length - 1
      const close = matchingBrace(src, open)
      if (close === -1 || !nextNonSpaceIsCloseParen(src, close + 1)) {
        problems.push(`registry.ts: could not find a balanced {...}) for const ${constName} — unbalanced braces`)
        continue
      }
      body = src.slice(open + 1, close)
      // A wrapper's config may hold only some fields; the rest live in its body.
      if (!BASE_DEFINERS[definer]) spans = definerChainSpans(src, definer, definers)
    } else if (BASE_DEFINERS[definer]) {
      problems.push(`registry.ts: could not find a balanced {...}) for const ${constName} — unbalanced braces`)
      continue
    } else {
      const callEnd = src.indexOf(')', parenOpen)
      body = callEnd === -1 ? '' : src.slice(parenOpen + 1, callEnd)
      spans = definerChainSpans(src, definer, definers)
    }
    // The wrapper chain is read after the caller's, and the first literal wins:
    // a wrapper (or a wrapper behind an alias) that sets its own key/schedule
    // would silently override the caller's. Fail closed when the chain cannot
    // be walked, or when any two spans spell a different literal.
    if (!spans) {
      problems.push(`registry.ts: could not resolve the wrapper chain of ${definer} for const ${constName}`)
      continue
    }
    if (spans.length) {
      const parsed = [body, ...spans].map(parseKeySchedule)
      const distinct = (field) => new Set(parsed.map((p) => p[field]).filter(Boolean)).size > 1
      if (distinct('key') || distinct('schedule')) {
        problems.push(`registry.ts: key/schedule of const ${constName} differ between the call and wrapper ${definer} — ambiguous`)
        continue
      }
      // A non-literal override (`schedule: HOURLY`) has no literal to compare, so the
      // check above cannot see it: it is ambiguous whenever the caller also sets the field.
      const overridden = ['key', 'schedule'].some((f) => parsed[0][f] && spans.some((sp) => wrapperOverridesField(sp, f, definers)))
      if (overridden) {
        problems.push(`registry.ts: key/schedule of const ${constName} differ between the call and wrapper ${definer} — ambiguous`)
        continue
      }
      body += '\n' + spans.join('\n')
    }
    const { key, schedule } = parseKeySchedule(body)
    if (!key || !schedule) {
      problems.push(`registry.ts: could not parse key/schedule for const ${constName}`)
      continue
    }
    entries.push({ constName, mode, key, schedule })
  }
  return { entries, problems, attempted }
}

/** Parse every hand-written `: HeartbeatCron = { ... }` literal in `src`
 *  (also annotated `PgCronCron` / `MonitoredCron`). Brace-matches forward
 *  from the opening `{` (see the header docblock) so the closing brace's
 *  indentation is irrelevant. */
export function parseHandWrittenLiterals(src) {
  const entries = []
  const problems = []
  const attempted = []
  const re = new RegExp(LITERAL_HEAD_RE.source, LITERAL_HEAD_RE.flags)
  for (let m; (m = re.exec(src)); ) {
    const [, constName, annotation] = m
    attempted.push(constName)
    const open = m.index + m[0].length - 1 // index of the `{`
    const close = matchingBrace(src, open)
    if (close === -1) {
      problems.push(`registry.ts: could not find a balanced {...} for hand-written const ${constName} — unbalanced braces`)
      continue
    }
    const body = src.slice(open + 1, close)
    const { key, schedule } = parseKeySchedule(body)
    if (!key || !schedule) {
      problems.push(`registry.ts: could not parse key/schedule for hand-written const ${constName}`)
      continue
    }
    let mode = annotation === 'PgCronCron' ? 'pg_cron' : 'heartbeat'
    if (annotation === 'MonitoredCron') {
      const declared = /\bmode:\s*'(heartbeat|pg_cron)'/.exec(body)?.[1]
      if (!declared) {
        problems.push(`registry.ts: could not parse mode for hand-written const ${constName}`)
        continue
      }
      mode = declared
    }
    entries.push({ constName, mode, key, schedule })
  }
  return { entries, problems, attempted }
}

/** Fail-CLOSED backstop: every top-level const whose text holds both a
 *  `key:` and a `schedule:` field but that NO parser above attempted. A cron
 *  declared in a shape the parsers don't know (a `satisfies` literal, a
 *  factory in another file, ...) would otherwise vanish from `entries` and
 *  never reach the MONITORED_CRONS membership check. */
export function findUnrecognisedCronConsts(src, attempted) {
  const seen = new Set(attempted)
  const problems = []
  const lines = src.split('\n')
  const head = /^(?:export\s+)?(?:const|let|var)\s+(\w+)/
  for (let i = 0; i < lines.length; i++) {
    const m = head.exec(lines[i])
    if (!m) continue
    let end = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      if (TOP_LEVEL_START_RE.test(lines[j])) { end = j; break }
    }
    const span = lines.slice(i, end).join('\n')
    if (/\bkey\s*:/.test(span) && /\bschedule\s*:/.test(span) && !seen.has(m[1])) {
      problems.push(
        `registry.ts: const ${m[1]} holds both 'key:' and 'schedule:' but no cron parser recognised it — it would be silently unmonitored. Declare it with defineHeartbeatCron/definePgCron (or a ': HeartbeatCron' / ': PgCronCron' literal), or teach the guard this shape`,
      )
    }
  }
  return problems
}

/** Parse the `MONITORED_CRONS` array into a Set of member identifiers.
 *  `listed` is `null` (with a problem) when the array itself can't be found —
 *  callers must check for that before trusting an empty Set as "nothing
 *  listed".
 *
 *  Bracket-matches forward from the opening `[` (see the header docblock) so
 *  a stray `]` inside a comment doesn't truncate the list, and strips both
 *  comment forms before splitting on commas. */
export function parseMonitoredMembership(src) {
  const head = MONITORED_ARRAY_HEAD_RE.exec(src)
  if (!head) {
    return { listed: null, problems: ['registry.ts: could not find the MONITORED_CRONS array'] }
  }
  const open = head.index + head[0].length - 1 // index of the `[`
  const close = matchingBracket(src, open)
  if (close === -1) {
    return { listed: null, problems: ['registry.ts: MONITORED_CRONS array is not closed — unbalanced brackets'] }
  }
  const body = src.slice(open + 1, close)
  const listed = new Set(
    stripArrayComments(body)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
  return { listed, problems: [] }
}

/** Extract the `<key>` from a vercel.json cron `path`, or `null` if it
 *  doesn't match `/api/cron/<key>` exactly (trailing slash / nested path /
 *  wrong prefix all reject). */
export function matchVercelCronPath(cronPath) {
  return VERCEL_CRON_PATH_RE.exec(cronPath ?? '')?.[1] ?? null
}

/** Parse lib/cron-health/registry.ts source into `{ entries, problems }`:
 *  every defineHeartbeatCron/definePgCron call + hand-written literal, the
 *  ZERO-entries positive control, and the MONITORED_CRONS membership check —
 *  everything that only needs the registry.ts TEXT, no vercel.json and no
 *  filesystem. */
export function analyzeRegistry(registrySrc) {
  const problems = []

  const { entries: callEntries, problems: callProblems, attempted: callAttempted } = parseCronCalls(registrySrc)
  const { entries: literalEntries, problems: literalProblems, attempted: literalAttempted } = parseHandWrittenLiterals(registrySrc)
  const entries = [...callEntries, ...literalEntries]
  problems.push(...callProblems, ...literalProblems)
  problems.push(...findUnrecognisedCronConsts(registrySrc, [...callAttempted, ...literalAttempted]))

  // The one thing standing between this guard and total silence: if every
  // parser above stops matching (a registry.ts rewrite changes the shape),
  // `entries` is empty and every downstream check is a silent no-op that
  // still prints "OK". Fail loudly instead.
  if (entries.length === 0) {
    problems.push('registry.ts: parsed ZERO cron entries — the guard regexes no longer match; fix the guard')
  }

  const { listed, problems: memberProblems } = parseMonitoredMembership(registrySrc)
  problems.push(...memberProblems)
  if (listed) {
    for (const e of entries) {
      if (!listed.has(e.constName)) {
        problems.push(
          `registry.ts: const ${e.constName} ('${e.key}') is defined but NOT in MONITORED_CRONS — it is silently unmonitored`,
        )
      }
    }
    // Reverse direction: a member that maps to no cron the parsers saw (a
    // typo, a stale name, or a shape the guard does not recognise).
    const known = new Set([...callAttempted, ...literalAttempted])
    for (const name of listed) {
      if (!known.has(name)) {
        problems.push(
          `registry.ts: MONITORED_CRONS lists '${name}' but no cron const named ${name} was parsed from this file — a stale/misspelled name or a shape the guard does not recognise`,
        )
      }
    }
  }

  return { entries, problems }
}

/** Parse a decoded vercel.json object into `{ vercelByKey, problems }`. Pure:
 *  takes the already-`JSON.parse`d object, not a file path. */
export function analyzeVercelCrons(vercelJson) {
  const problems = []
  const vercelByKey = new Map()
  for (const c of vercelJson.crons ?? []) {
    const key = matchVercelCronPath(c.path)
    if (key === null) {
      problems.push(`vercel.json: cron path "${c.path}" does not match /api/cron/<key>`)
      continue
    }
    if (vercelByKey.has(key)) problems.push(`vercel.json: duplicate cron path "${c.path}"`)
    vercelByKey.set(key, c.schedule)
  }
  return { vercelByKey, problems }
}

/** The hourly watchdog route is scheduled but deliberately NOT
 *  self-monitored — it can't heartbeat its own health check. */
export const VERCEL_EXEMPT = new Set(['cron-health'])

/** Cross-check registry entries against vercel.json, in both directions.
 *  Pure: `routeExists(key)` is injected so this needs no filesystem —
 *  callers pass `fs.existsSync` in production and a synthetic Set/function
 *  in tests.
 *
 *  1. every heartbeat entry has a same-schedule vercel.json cron + an
 *     existing route file (pg_cron entries are exempt — no Vercel route);
 *  2. every vercel.json cron (except VERCEL_EXEMPT) has a heartbeat entry. */
export function crossCheck(entries, vercelByKey, routeExists) {
  const problems = []
  const heartbeats = entries.filter((e) => e.mode === 'heartbeat')
  const heartbeatKeys = new Set(heartbeats.map((e) => e.key))

  for (const e of heartbeats) {
    const vSchedule = vercelByKey.get(e.key)
    if (vSchedule === undefined) {
      problems.push(
        `registry '${e.key}': heartbeat cron has NO vercel.json entry — it will never run and will go 'missing' after the grace window`,
      )
      continue
    }
    if (vSchedule !== e.schedule) {
      problems.push(`'${e.key}': schedule mismatch — registry '${e.schedule}' vs vercel.json '${vSchedule}' (they must be identical)`)
    }
    if (!routeExists(e.key)) {
      problems.push(`'${e.key}': route file app/api/cron/${e.key}/route.ts does not exist`)
    }
  }

  for (const [key] of vercelByKey) {
    if (VERCEL_EXEMPT.has(key)) continue
    if (!heartbeatKeys.has(key)) {
      problems.push(
        `vercel.json '/api/cron/${key}': scheduled cron has NO MONITORED_CRONS heartbeat entry — it runs unmonitored. Add a defineHeartbeatCron entry (lib/cron-health/registry.ts) and wrap the route with withCronHealth.`,
      )
    }
  }

  return problems
}
