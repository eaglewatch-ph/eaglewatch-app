// Matchers for the structured-log-args guard (`npm run lint:log-args`,
// scripts/check-log-args.mjs). Unit tests: scripts/__tests__/log-args-matchers.test.ts.
//
// WHY. Server `console.error` lines are forwarded to Sentry Logs through
// lib/monitoring/scrub-log.ts, which keeps only codes + names and a 160-char
// window of the MESSAGE. Anything interpolated into the message
// (`[x] failed for ${name}`) rides along inside that window, and no pattern
// scrubber can recognise a name or a narrative. Values belong in a STRUCTURED
// argument the scrubber reads key by key (PARAMETER_KEY_ALLOW_LIST):
//   console.error('[ci-status] update failed', { ciId, code: error.code, error })
//
// RULE (one finding per call). The FIRST argument of `console.error(` /
// `console.warn(` must be a constant string literal:
//   L1 — a template literal containing `${…}`
//   L2 — a string concatenation (`'…' + x`, `x + '…'`)
//   L3 — anything else that is not a literal (`console.error(error.message)`,
//        `console.error(err)`, a variable) — its text is free-form
//   L4 — a constant first argument that contains a console format placeholder
//        (`%s %d %i %f %o %O %c %j`). @sentry/core skips the template + parameter
//        attributes when it sees one (`/%[sdifocO]/`), so scrubLog would see the
//        FORMATTED message — `console.error('[x] %o', { name })` leaks the name.
//   L5 — a 2nd+ POSITIONAL argument that is a string (a quoted/template literal, a
//        `….message` read, a bare `xId` / `….id`). scrubLog drops string parameters,
//        so the value never reaches Sentry (and a `.message` is free text): pass it
//        as a key of the structured object instead — `{ guardId: g.id, error }`.
// A no-substitution template (`` `static text` ``) is a constant and passes.
//
// WHAT THIS GUARD CANNOT SEE: a logger aliased first (`const log = console.error`),
// `console['error']`, and a `.apply` call. L5 only sees the SHAPES above: a
// positional `count`/`name`/`row.title` identifier is indistinguishable from an
// Error object (which scrubLog does read), and a string stored under a non-Id
// name or inside an object literal (`{ error: e.message }`) is not flagged.
// The scan is a character-level tokenizer, not a parser (`${…}` expressions inside
// templates are walked as code, strings and comments are skipped; a regex literal is
// recognised by the preceding token, so an exotic one could desync it). To catch a
// desync it reports every call it REACHED, the text spans it skipped and whether it
// ended the file clean; check-log-args.mjs compares that, file by file, with an
// independent regex (see unaccountedCalls for what is excused and the known gap).
//
// Opt-out: `// log-args-ok: <reason>` on the call's line or the comment line
// directly above. The reason is REQUIRED.

const CALL_RE = /^console\s*\.\s*(error|warn)\s*\(/
const IDENT_START = /[A-Za-z_$]/
const IDENT_PART = /[A-Za-z0-9_$]/

/** Index just past the string literal starting at `i` (a quote char). */
function skipString(text, i) {
  const q = text[i]
  let j = i + 1
  while (j < text.length) {
    const c = text[j]
    if (c === '\\') j += 2
    else if (c === q || c === '\n') return j + 1
    else j++
  }
  return j
}

/** Index just past the template literal starting at `i` (a backtick); `interp` says whether a `${` was seen. */
function skipTemplate(text, i) {
  let j = i + 1
  let interp = false
  while (j < text.length) {
    const c = text[j]
    if (c === '\\') j += 2
    else if (c === '`') return { end: j + 1, interp }
    else if (c === '$' && text[j + 1] === '{') {
      interp = true
      j = skipBraces(text, j + 1)
    } else j++
  }
  return { end: j, interp }
}

/** Index just past the `{ … }` block starting at `i` (a `{`), honouring nested strings/templates/comments. */
function skipBraces(text, i) {
  let depth = 0
  let j = i
  while (j < text.length) {
    const c = text[j]
    if (c === '{') {
      depth++
      j++
    } else if (c === '}') {
      depth--
      j++
      if (depth === 0) return j
    } else if (c === "'" || c === '"') j = skipString(text, j)
    else if (c === '`') j = skipTemplate(text, j).end
    else if (c === '/' && text[j + 1] === '/') j = skipLineComment(text, j)
    else if (c === '/' && text[j + 1] === '*') j = skipBlockComment(text, j)
    else j++
  }
  return j
}

function skipLineComment(text, i) {
  const nl = text.indexOf('\n', i)
  return nl === -1 ? text.length : nl
}

function skipBlockComment(text, i) {
  const end = text.indexOf('*/', i + 2)
  return end === -1 ? text.length : end + 2
}

/** Skip whitespace and comments from `i`. */
function skipTrivia(text, i) {
  let j = i
  while (j < text.length) {
    if (/\s/.test(text[j])) j++
    else if (text[j] === '/' && text[j + 1] === '/') j = skipLineComment(text, j)
    else if (text[j] === '/' && text[j + 1] === '*') j = skipBlockComment(text, j)
    else break
  }
  return j
}

/** Index just past the regex literal starting at `i` (a `/`). */
function skipRegex(text, i) {
  let j = i + 1
  let inClass = false
  while (j < text.length) {
    const c = text[j]
    if (c === '\\') j += 2
    else if (c === '[') {
      inClass = true
      j++
    } else if (c === ']') {
      inClass = false
      j++
    } else if (c === '/' && !inClass) {
      j++
      while (j < text.length && IDENT_PART.test(text[j])) j++
      return j
    } else if (c === '\n') return j
    else j++
  }
  return j
}

/** Is the char before `i` (ignoring whitespace) one after which a `/` starts a regex? */
function regexAllowedAt(text, i) {
  let j = i - 1
  while (j >= 0 && /[ \t]/.test(text[j])) j--
  if (j < 0) return true
  const c = text[j]
  if ('(,=:[!&|?{};+-*%<>~^\n'.includes(c)) return true
  if (IDENT_PART.test(c)) {
    let k = j
    while (k >= 0 && IDENT_PART.test(text[k])) k--
    return ['return', 'typeof', 'case', 'in', 'of', 'void', 'delete', 'throw', 'else', 'do'].includes(text.slice(k + 1, j + 1))
  }
  return false
}

const PLACEHOLDER_RE = /%[sdifocOj]/

/** Classify the first argument of a console call whose `(` is just before `argStart`. Returns a rule id or null. */
function classifyFirstArg(text, argStart) {
  const i = skipTrivia(text, argStart)
  if (text[i] === ')') return null // console.error() — nothing to leak
  let end
  let interp = false
  if (text[i] === "'" || text[i] === '"') end = skipString(text, i)
  else if (text[i] === '`') {
    const t = skipTemplate(text, i)
    end = t.end
    interp = t.interp
  } else return 'L3'
  if (interp) return 'L1'
  const next = text[skipTrivia(text, end)]
  if (next === ',' || next === ')') return PLACEHOLDER_RE.test(text.slice(i, end)) ? 'L4' : null
  // Something follows the literal inside the same argument: `'a' + x`, `'a'.concat(x)`, …
  return next === '+' ? 'L2' : 'L3'
}

/** [start, end) of each top-level argument of the call whose `(` is just before `argStart`. */
export function splitArgs(text, argStart) {
  const args = []
  let depth = 0
  let from = argStart
  let j = argStart
  while (j < text.length) {
    const c = text[j]
    if (c === "'" || c === '"') j = skipString(text, j)
    else if (c === '`') j = skipTemplate(text, j).end
    else if (c === '/' && text[j + 1] === '/') j = skipLineComment(text, j)
    else if (c === '/' && text[j + 1] === '*') j = skipBlockComment(text, j)
    else if (c === '/' && regexAllowedAt(text, j)) j = skipRegex(text, j)
    else if (c === '(' || c === '[' || c === '{') {
      depth++
      j++
    } else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) {
        if (text.slice(from, j).trim()) args.push([from, j])
        return args
      }
      depth--
      j++
    } else if (c === ',' && depth === 0) {
      args.push([from, j])
      from = ++j
    } else j++
  }
  return args
}

const MEMBER_MESSAGE_RE = /\.message\b/
const ID_NAME_RE = /^(?:[A-Za-z_$][\w$]*(?:\??\.))*(?:id|[A-Za-z_$][\w$]*(?:Id|_id))$/

/** Is this positional argument a string that scrubLog would drop (and that may be free text)? */
export function isStringyPositional(src) {
  const a = src.trim()
  if (!a) return false
  if (a[0] === "'" || a[0] === '"' || a[0] === '`') return true // a literal, or one concatenated onto: still a string
  if (a[0] === '{' || a[0] === '[') return false
  if (MEMBER_MESSAGE_RE.test(a)) return true
  return ID_NAME_RE.test(a)
}

/**
 * Scan one file. Returns { violations, calls }:
 *   violations — [{ line, rule, call, text }] (1-based line of the call, trimmed source line)
 *   calls      — source offsets of every console.error / console.warn call the tokenizer REACHED
 */
export function scanLogCalls(text) {
  const lines = text.split('\n')
  const lineStarts = []
  let off = 0
  for (const l of lines) {
    lineStarts.push(off)
    off += l.length + 1
  }
  const lineOf = (idx) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= idx) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  const violations = []
  const calls = []
  /** [start, end) of every comment, string, regex literal and template TEXT (not its `${…}` code) the tokenizer skipped. */
  const spans = []
  /** False once anything looked unterminated or unbalanced: the tokenizer may have lost its place. */
  let clean = true
  const flag = (idx, rule, call) => {
    const ln = lineOf(idx)
    violations.push({ line: ln + 1, rule, call, text: lines[ln].trim(), index: idx })
  }

  /** Walk code from `start`; inside a template `${…}` stop after the matching `}` and return the index past it. */
  function walk(start, inInterp) {
    let i = start
    let depth = 0
    while (i < text.length) {
      const c = text[i]
      if (c === '/' && text[i + 1] === '/') {
        const e = skipLineComment(text, i)
        spans.push([i, e])
        i = e
      } else if (c === '/' && text[i + 1] === '*') {
        if (text.indexOf('*/', i + 2) === -1) clean = false
        const e = skipBlockComment(text, i)
        spans.push([i, e])
        i = e
      } else if (c === "'" || c === '"') {
        const e = skipString(text, i)
        if (e - i < 2 || text[e - 1] !== c) clean = false // ran to the end of the line without a closing quote
        spans.push([i, e])
        i = e
      } else if (c === '`') i = walkTemplate(i)
      else if (c === '{') {
        depth++
        i++
      } else if (c === '}') {
        if (inInterp && depth === 0) return i + 1
        depth--
        i++
      } else if (c === '/' && regexAllowedAt(text, i)) {
        const e = skipRegex(text, i)
        if (!/^\/[\s\S]*\/[A-Za-z]*$/.test(text.slice(i, e))) clean = false // no closing slash before the newline
        spans.push([i, e])
        i = e
      } else if (IDENT_START.test(c) && !(i > 0 && (IDENT_PART.test(text[i - 1]) || text[i - 1] === '.'))) {
        const m = CALL_RE.exec(text.slice(i, i + 40))
        if (m) {
          calls.push(i)
          const call = `console.${m[1]}`
          const argStart = i + m[0].length
          const rule = classifyFirstArg(text, argStart)
          if (rule) flag(i, rule, call)
          else if (splitArgs(text, argStart).slice(1).some(([a, b]) => isStringyPositional(text.slice(a, b)))) flag(i, 'L5', call)
          i = argStart // the arguments are code too: walk them
        } else {
          let j = i
          while (j < text.length && IDENT_PART.test(text[j])) j++
          i = j
        }
      } else i++
    }
    if (inInterp || depth !== 0) clean = false // EOF inside a \`${ … }\`, or unbalanced braces
    return i
  }

  /** Walk a template literal at `i` (a backtick): skip its text, walk its `${…}` expressions as code. */
  function walkTemplate(i) {
    let j = i + 1
    let seg = j
    while (j < text.length) {
      const c = text[j]
      if (c === '\\') j += 2
      else if (c === '`') {
        spans.push([seg, j])
        return j + 1
      } else if (c === '$' && text[j + 1] === '{') {
        spans.push([seg, j])
        j = walk(j + 2, true)
        seg = j
      } else j++
    }
    clean = false // EOF inside a template literal
    spans.push([seg, text.length])
    return j
  }

  const end = walk(0, false)
  if (end < text.length) clean = false
  return { violations, calls, spans, clean }
}

/** Violations only (see scanLogCalls). */
export function findLogArgViolations(text) {
  return scanLogCalls(text).violations
}

/**
 * Independent cross-check of the tokenizer: every `console.error(` / `console.warn(` the regex finds in the raw text must
 * be a call the tokenizer reached, or sit where code cannot be:
 *   - on a comment line (`//`, `*`, `/*` first on the line), after a `//` on the same line, or as a member of another
 *     object (`foo.console.error`) — judged from the line alone, so they hold even when the tokenizer lost its place; or
 *   - inside a comment, string, regex literal or template TEXT the tokenizer itself skipped — but ONLY when it ended the
 *     file clean (no unterminated string / regex / comment / template, braces balanced). A multi-line template or block
 *     comment that mentions `console.error(x)` on a later line is therefore fine, while a desync that leaves the tokenizer
 *     inside a never-closed construct (the usual way a region is swallowed) gets no such excuse and every unreached hit is
 *     reported.
 * KNOWN GAP: a desync that heals itself inside the file (two compensating mis-lexes, or one mis-lexed quote pair on a single
 * line enclosing a real call) ends clean and its swallowed call reads as literal text. It cannot be told apart from valid
 * code without a real parser; the unit tests pin the cases that ARE caught.
 * `scan` is the object returned by scanLogCalls. Returns [{ line, text }] for each unexplained hit.
 */
export function unaccountedCalls(text, scan) {
  const reached = new Set(scan.calls)
  const out = []
  const re = /\bconsole\s*\.\s*(?:error|warn)\s*\(/g
  let m
  while ((m = re.exec(text))) {
    if (reached.has(m.index)) continue
    const ls = text.lastIndexOf('\n', m.index - 1) + 1
    const prefix = text.slice(ls, m.index)
    const explained =
      /^\s*(?:\*|\/\*|\/\/)/.test(prefix) || // comment line
      prefix.includes('//') || // trailing line comment
      text[m.index - 1] === '.' || // another object's member
      (scan.clean && scan.spans.some(([a, b]) => m.index >= a && m.index < b)) // skipped literal / comment text, tokenizer clean
    if (!explained) {
      const nl = text.indexOf('\n', m.index)
      out.push({ line: text.slice(0, m.index).split('\n').length, text: text.slice(ls, nl === -1 ? undefined : nl).trim() })
    }
  }
  return out
}

/** Drop findings carrying a `// log-args-ok: <reason>` on the call's line or the comment line above. */
export function applyOptOuts(text, findings) {
  const lines = text.split('\n')
  const OK = /\/\/\s*log-args-ok:\s*\S/
  return findings.filter((f) => {
    if (OK.test(lines[f.line - 1] ?? '')) return false
    const above = (lines[f.line - 2] ?? '').trim()
    return !(above.startsWith('//') && OK.test(above))
  })
}
