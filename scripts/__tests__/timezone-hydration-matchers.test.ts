// Unit test for the timezone-hydration guard's matchers
// (`scripts/lib/timezone-hydration-matchers.mjs`, used by `npm run lint:tz`).
//
// **Why this file exists: every bug this guard can ship is silent.** A matcher
// that matches nothing, or an exemption that swallows more than it should,
// produces the exact same cheerful `✓ timezone-hydration guard: no violations`
// as a guard that inspected everything — and the cost of a miss here is an
// 8-hours-wrong timestamp shipped to a real user (CLAUDE.md invariant #5), not
// a build failure anyone notices. Four bugs were found while splitting this
// module out (see the matchers module's own docblock for the full story):
//
//   1. `before.includes('//')` treated a `//` inside a STRING (a URL) as a
//      comment start, silently swallowing a real violation on the same line.
//   2. `// tz-ok` needed no reason — a bare marker silenced the guard.
//   3. A named options const was resolved to the FIRST same-named `const` in
//      the whole file, not the one actually in scope at the call site.
//   4. The noon-anchor receiver check couldn't cross a nested call's `)`,
//      false-flagging a genuinely safe `new Date(fn(x) + 'T12:00:00Z')`.
//
// So the assertions below are dominated by NEGATIVES — what must *not*
// satisfy an exemption, and what must still be flagged despite superficially
// resembling a safe pattern — because a happy-path test would have passed
// against all four bugs above.

import { describe, it, expect } from 'vitest'
import {
  METHOD_RE,
  NAMED_OPTS_RE,
  NOON_ANCHOR_RE,
  TZ_RE,
  TZ_OK_RE,
  isClientFile,
  hasDirective,
  hasLineCommentBefore,
  resolveNamedOptsDefIndex,
  analyzeSource,
} from '../lib/timezone-hydration-matchers.mjs'

type Violation = { line: number; method: string; text: string }
const violations = (src: string): Violation[] => analyzeSource(src)
const methods = (src: string) => violations(src).map((v) => v.method)

describe('the dominant footgun is flagged', () => {
  it('flags an inline new Date(...).toLocaleDateString(...)', () => {
    const src = `const s = new Date(iso).toLocaleDateString('en-PH')`
    expect(methods(src)).toEqual(['toLocaleDateString'])
  })

  it('flags a bare receiver.toLocaleTimeString()', () => {
    const src = `function fmt(d: Date) { return d.toLocaleTimeString() }`
    expect(methods(src)).toEqual(['toLocaleTimeString'])
  })
})

describe('documented exemptions are honoured — and do not over-swallow', () => {
  it('exempts an inline timeZone: Asia/Manila', () => {
    const src = `d.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })`
    expect(violations(src)).toHaveLength(0)
  })

  it('exempts the deliberate timeZone: UTC pin (fake-UTC wall-clock value)', () => {
    const src = `dutyTime.toLocaleTimeString('en-PH', { timeZone: 'UTC' })`
    expect(violations(src)).toHaveLength(0)
  })

  it('exempts a multi-line options object with timeZone several lines below the call', () => {
    const src = [
      `d.toLocaleDateString('en-PH', {`,
      `  year: 'numeric',`,
      `  month: 'short',`,
      `  day: 'numeric',`,
      `  timeZone: 'Asia/Manila',`,
      `})`,
    ].join('\n')
    expect(violations(src)).toHaveLength(0)
  })

  it('exempts a noon-anchored new Date(d + "T12:00:00Z")', () => {
    const src = `new Date(dateStr + 'T12:00:00Z').toLocaleDateString('en-PH')`
    expect(violations(src)).toHaveLength(0)
  })

  it('exempts a receiver assigned from a noon-anchored Date earlier in the file', () => {
    const src = [
      `const anchored = new Date(start + 'T12:00:00Z')`,
      ...Array.from({ length: 12 }, (_, n) => `// filler ${n}`),
      `console.log(anchored.toLocaleDateString('en-PH'))`,
    ].join('\n')
    expect(violations(src)).toHaveLength(0)
  })

  it('exempts a named options const that DOES carry timeZone', () => {
    const src = [
      `const ABS_FMT = { year: 'numeric', month: 'short', timeZone: 'Asia/Manila' }`,
      `d.toLocaleDateString('en-PH', ABS_FMT)`,
    ].join('\n')
    expect(violations(src)).toHaveLength(0)
  })

  it('exempts a named options const that is IMPORTED, not defined in-file', () => {
    const src = [
      `import { ABS_FMT } from '@/lib/datetime/formats'`,
      `d.toLocaleDateString('en-PH', ABS_FMT)`,
    ].join('\n')
    expect(violations(src)).toHaveLength(0)
  })
})

describe('the counter-case: a local named options const WITHOUT timeZone', () => {
  it('is still flagged, even though it looks like the exempt named-opts pattern', () => {
    const src = [
      `const OPTS = { year: 'numeric', month: 'short' }`,
      `d.toLocaleDateString('en-PH', OPTS)`,
    ].join('\n')
    expect(methods(src)).toEqual(['toLocaleDateString'])
  })
})

describe('toLocaleString — numbers vs Dates', () => {
  it('does NOT flag toLocaleString on a number literal', () => {
    expect(violations(`const s = (1234).toLocaleString()`)).toHaveLength(0)
  })

  it('does NOT flag toLocaleString on a numeric variable', () => {
    expect(violations(`const s = count.toLocaleString()`)).toHaveLength(0)
  })

  it('DOES flag toLocaleString on an inline new Date(...)', () => {
    const src = `const s = new Date(iso).toLocaleString('en-PH')`
    expect(methods(src)).toEqual(['toLocaleString'])
  })
})

describe('the lookahead/lookback window', () => {
  // Two DIFFERENT questions share this neighbourhood, and they resolve
  // differently:
  //
  //   * "does THIS call carry timeZone?" — an inline options object can only
  //     sit inside the call's own parentheses, so the answer is scoped to the
  //     balanced argument list (`extractBalancedParenArgs`), which may span
  //     several lines. Proximity is NOT evidence here.
  //   * "was this receiver built from a noon-anchored Date?" — genuinely a
  //     proximity question (`const s = new Date(k + 'T12:00:00Z')` a few lines
  //     up), so NOON_ANCHOR_RE and the receiver rule keep the 12-line window
  //     `lines.slice(Math.max(0, i - 3), i + 9)`.
  const CALL_IDX = 10 // 0-indexed; comfortably away from both file edges
  const TOTAL_LINES = 30

  function buildWithMarkerAt(markerIdx: number | null): string {
    const lines = Array.from({ length: TOTAL_LINES }, (_, n) => `// filler ${n}`)
    lines[CALL_IDX] = `x.toLocaleDateString('en-PH')`
    if (markerIdx !== null) lines[markerIdx] = `// note: timeZone lives elsewhere`
    return lines.join('\n')
  }

  it('a timeZone that is not this call\'s own option does NOT silence it — before', () => {
    expect(methods(buildWithMarkerAt(CALL_IDX - 3))).toEqual(['toLocaleDateString'])
  })

  it('a timeZone that is not this call\'s own option does NOT silence it — after', () => {
    expect(methods(buildWithMarkerAt(CALL_IDX + 8))).toEqual(['toLocaleDateString'])
  })

  it('with no timeZone mention at all, the call is flagged', () => {
    expect(methods(buildWithMarkerAt(null))).toEqual(['toLocaleDateString'])
  })

  // ── The narrowing this block pins ────────────────────────────────────────
  //
  // Until this change the rule was `TZ_RE.test(window)` over 12 lines of
  // proximity, which has no notion of WHICH call an option belongs to. The
  // consequence was a false NEGATIVE: a correct call silenced the bad one next
  // to it. That is the worst failure shape for a guard, because it is invisible
  // — the guard reports "no violations" and means "I did not look".
  //
  // It was measured before being changed, across the guard's real scan set
  // (4,077 files under app/ components/ lib/, `git ls-files`):
  //
  //   163  calls silenced by a timeZone on a NEIGHBOURING line
  //   155   └─ timeZone is inside the call's OWN argument list — the legitimate
  //            multi-line options object, still exempt under the new rule
  //     8   └─ own args carry no timeZone, and ALL EIGHT are exempt for an
  //            independent reason the later rules already handle:
  //              6 number/currency `n.toLocaleString('en-PH')` (not a timestamp)
  //              1 noon-anchored `new Date(k + '-15T12:00:00Z')` (NOON_ANCHOR_RE)
  //              1 named-opts const `fmt` that genuinely carries timeZone
  //     0  GENUINE misses.
  //
  //   current (window rule)     : 0 findings
  //   tightened (own-args only) : 0 findings   ← re-run as this change's evidence
  //
  // So it is a no-op on today's tree and closes the hole for tomorrow's.
  it('flags a bad call sitting next to a correct one (the false negative it closes)', () => {
    const src = [
      `good.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })`,
      `bad.toLocaleDateString('en-PH')`, // no timeZone of its own
    ].join('\n')
    expect(methods(src)).toEqual(['toLocaleDateString'])
    expect(violations(src)[0].line).toBe(2) // the BAD one, not the good one
  })

  it('still exempts a MULTI-LINE options object — the case the window existed for', () => {
    const src = [
      `const s = d.toLocaleDateString('en-PH', {`,
      `  year: 'numeric',`,
      `  month: 'short',`,
      `  day: '2-digit',`,
      `  timeZone: 'Asia/Manila',`,
      `})`,
    ].join('\n')
    expect(violations(src)).toHaveLength(0)
  })

  it('keeps the proximity window for the noon anchor, which IS a lookback question', () => {
    const src = [
      `const s = new Date(key + 'T12:00:00Z')`,
      `// filler`,
      `// filler`,
      `const out = s.toLocaleDateString('en-PH')`,
    ].join('\n')
    expect(violations(src)).toHaveLength(0)
  })
})

describe('/g lastIndex hygiene', () => {
  // METHOD_RE is a module-level /g regex. If lastIndex were not reset between
  // calls (e.g. by a caller that doesn't reset it before scanning a new file's
  // text), a second call on the same input would silently resume mid-string
  // instead of restarting, under-reporting on every file after the first.
  it('calling analyzeSource twice on the SAME input returns the SAME result', () => {
    // No timeZone anywhere in this source — a short file puts every call in
    // every other call's window, so mixing in an exempt call here would mask
    // the thing this test actually checks (see the window tests above for that).
    const src = [
      `a.toLocaleDateString()`,
      `b.toLocaleTimeString()`,
      `const n = (42).toLocaleString()`, // number receiver — not flagged, not exempt-via-window either
      `c.toLocaleString()`,
    ].join('\n')
    const first = analyzeSource(src)
    const second = analyzeSource(src)
    expect(second).toEqual(first)
    expect(first.length).toBeGreaterThan(0) // sanity: the input actually has violations
  })

  it('METHOD_RE.lastIndex is left at 0 (or otherwise harmless) after a scan', () => {
    analyzeSource(`a.toLocaleDateString()\nb.toLocaleTimeString()`)
    expect(METHOD_RE.lastIndex).toBe(0)
  })
})

describe('regression: comment-in-string false negative (bug #1)', () => {
  it('still flags a real call that follows a // inside a STRING on the same line', () => {
    const src = `const u = 'https://example.com'; const d = new Date(); console.log(d.toLocaleDateString())`
    expect(methods(src)).toEqual(['toLocaleDateString'])
  })

  it('still skips a call that is genuinely after a line comment', () => {
    const src = `// x.toLocaleDateString() is disabled for now`
    expect(violations(src)).toHaveLength(0)
  })

  it('hasLineCommentBefore: string content is not mistaken for a comment', () => {
    expect(hasLineCommentBefore(`const u = 'https://x'; `)).toBe(false)
    expect(hasLineCommentBefore(`// real comment `)).toBe(true)
  })
})

describe('regression: nested-call noon anchor false positive (bug #4)', () => {
  it('resolves a noon anchor even through a nested function call', () => {
    const src = [
      `const receiver = new Date(getStr(x) + 'T12:00:00Z')`,
      ...Array.from({ length: 14 }, (_, n) => `// filler ${n}`), // push past the window
      `console.log(receiver.toLocaleDateString('en-PH'))`,
    ].join('\n')
    expect(violations(src)).toHaveLength(0)
  })
})

describe('regression: scope-blind named-opts resolution false negative (bug #3)', () => {
  it('does not let an unrelated earlier same-named OPTS (with timeZone) silence a ' +
    'later, actually-unsafe OPTS of the same name', () => {
    const src = [
      `function formatA(x: Date) {`,
      `  const OPTS = { timeZone: 'Asia/Manila' }`,
      `  return x.toLocaleDateString('en-PH', OPTS)`,
      `}`,
      ``,
      `function formatB(x: Date) {`,
      `  const OPTS = { year: 'numeric', month: 'short' }`,
      `  return x.toLocaleDateString('en-PH', OPTS)`,
      `}`,
    ].join('\n')
    const found = violations(src)
    expect(found).toHaveLength(1)
    expect(found[0].line).toBe(8) // formatB's call, not formatA's
  })
})

describe('TZ_OK_RE — the tz-ok escape hatch requires a reason', () => {
  it('accepts a marker with a real reason', () => {
    expect(TZ_OK_RE.test(`d.toLocaleDateString() // tz-ok: client-only, never SSR'd`)).toBe(true)
  })

  it('is NOT satisfied by a bare marker with no reason', () => {
    expect(TZ_OK_RE.test(`d.toLocaleDateString() // tz-ok`)).toBe(false)
  })

  it('is NOT satisfied by a colon with nothing after it', () => {
    expect(TZ_OK_RE.test(`d.toLocaleDateString() // tz-ok:`)).toBe(false)
  })

  it('a bare // tz-ok does not silence the guard end-to-end', () => {
    const src = `console.log(new Date().toLocaleDateString()) // tz-ok`
    expect(methods(src)).toEqual(['toLocaleDateString'])
  })

  it('// tz-ok: <reason> does silence the guard end-to-end', () => {
    const src = `console.log(new Date().toLocaleDateString()) // tz-ok: legacy admin tool, PHT-only users`
    expect(violations(src)).toHaveLength(0)
  })
})

describe('isClientFile', () => {
  it('recognises a real \'use client\' directive in the first 8 lines', () => {
    expect(isClientFile([`'use client'`, `import React from 'react'`])).toBe(true)
    expect(isClientFile([`"use client";`])).toBe(true)
  })

  it('does not fire when "use client" is only mentioned in a comment or string', () => {
    expect(isClientFile([`// this file used to say 'use client'`])).toBe(false)
    expect(isClientFile([`const note = "use client here"`])).toBe(false)
  })

  it('DOES look past the first 8 lines when only comments precede the directive', () => {
    // Regression: the old 8-line scan missed ~50 real 'use client' components
    // whose directive sits after a longer file-header comment, e.g.
    // components/post-proposals/ReviewPanel.tsx (directive on line 21).
    const lines = Array.from({ length: 9 }, (_, n) => `// filler ${n}`)
    lines[8] = `'use client'`
    expect(isClientFile(lines)).toBe(true)
  })

  it('stops at the first real statement, even within the first 8 lines', () => {
    expect(isClientFile([`import React from 'react'`, `'use client'`])).toBe(false)
  })
})

describe('hasDirective — scans the whole prologue, not just 8 lines', () => {
  it('finds a directive on line 10, after a 9-line // header (launchpad.ts shape)', () => {
    const header = Array.from({ length: 9 }, (_, n) => `// header line ${n}`).join('\n')
    const src = `${header}\n'use server'\n\nimport { createClient } from '@/lib/supabase/server'\n`
    expect(hasDirective(src, 'use server')).toBe(true)
  })

  it('finds a directive after a multi-line /** */ block comment', () => {
    const src = `/**\n * A big file header.\n * Spanning several lines.\n */\n'use server'\n`
    expect(hasDirective(src, 'use server')).toBe(true)
  })

  it('finds a directive after a leading \'use strict\'', () => {
    const src = `'use strict'\n'use server'\n`
    expect(hasDirective(src, 'use server')).toBe(true)
  })

  it('does NOT find a directive spelled after an import statement', () => {
    const src = `import { foo } from 'bar'\n'use server'\n`
    expect(hasDirective(src, 'use server')).toBe(false)
  })

  it('does NOT find a directive inside a function body', () => {
    const src = `export function foo() {\n  'use server'\n  return 1\n}\n`
    expect(hasDirective(src, 'use server')).toBe(false)
  })

  it('does NOT find a directive merely mentioned inside a comment', () => {
    const src = `// this file used to say 'use server'\nimport { x } from 'y'\n`
    expect(hasDirective(src, 'use server')).toBe(false)
  })

  it('finds a directive on the very first line', () => {
    expect(hasDirective(`'use server'\n`, 'use server')).toBe(true)
  })

  it('finds a double-quoted, semicolon-terminated directive', () => {
    expect(hasDirective(`"use client";\n`, 'use client')).toBe(true)
  })

  // Fail-open shapes: a miss here skips the file for every clock/tz rule.
  it('finds a directive followed by a trailing // or /* */ comment', () => {
    expect(hasDirective(`'use client' // needs state\n`, 'use client')).toBe(true)
    expect(hasDirective(`'use client'; /* why */\n`, 'use client')).toBe(true)
    expect(hasDirective(`'use client' /* opens a block\n   comment */\nimport x from 'y'\n`, 'use client')).toBe(true)
  })

  it('finds a directive that shares a line with an earlier directive', () => {
    expect(hasDirective(`"use strict"; "use client";\n`, 'use client')).toBe(true)
  })

  it('finds a directive after a #! shebang line', () => {
    expect(hasDirective(`#!/usr/bin/env node\n'use server'\n`, 'use server')).toBe(true)
  })

  it('stops at a real statement sharing the directive\'s line', () => {
    expect(hasDirective(`import x from 'y'; 'use client'\n`, 'use client')).toBe(false)
    expect(hasDirective(`'use strict' + x\n'use client'\n`, 'use client')).toBe(false)
  })
})

describe('sanity on the raw regexes', () => {
  it('METHOD_RE matches all three method names', () => {
    for (const method of ['toLocaleDateString', 'toLocaleTimeString', 'toLocaleString']) {
      METHOD_RE.lastIndex = 0
      const m = METHOD_RE.exec(`x.${method}(`)
      expect(m?.[1]).toBe(method)
    }
  })

  it('NOON_ANCHOR_RE / TZ_RE are plain substring probes', () => {
    expect(NOON_ANCHOR_RE.test(`'T12:00:00Z'`)).toBe(true)
    expect(NOON_ANCHOR_RE.test(`'T13:00:00Z'`)).toBe(false)
    expect(TZ_RE.test(`{ timeZone: 'Asia/Manila' }`)).toBe(true)
    expect(TZ_RE.test(`{ zone: 'PHT' }`)).toBe(false)
  })

  it('NAMED_OPTS_RE captures a bare identifier 2nd argument', () => {
    const m = `d.toLocaleDateString('en-PH', ABS_FMT)`.match(NAMED_OPTS_RE)
    expect(m?.[1]).toBe('ABS_FMT')
  })

  it('NAMED_OPTS_RE does not match an inline object literal (not a named const)', () => {
    const m = `d.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' })`.match(NAMED_OPTS_RE)
    expect(m).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// OPTIONS-CONST RESOLUTION AND MARKER PLACEMENT — measured 2026-09-07 as
// CONTROL/ABSENT/EXOTIC triples against the real guard.
//
// The #1041 audit recorded these as noise-only. One of them is not: a
// DESTRUCTURED options const is the silent direction. `resolveNamedOptsDefIndex`
// looked for `const <name>`, so `const { FMT } = FORMATS` read as "never defined
// in this file", which the guard deliberately treats as IMPORTED — and trusts.
// A local options object with no `timeZone` therefore cleared every call that
// used it, and the guard printed ✓ over a genuine 8-hours-wrong render.
describe('a destructured options const is local, not imported', () => {
  const call = `export function f(d: Date): string {\n  return d.toLocaleDateString('en-PH', AUDIT_FMT)\n}`

  it('CONTROL — a plain local const without timeZone is flagged, an imported one is trusted', () => {
    expect(analyzeSource(`const AUDIT_FMT = { day: '2-digit' }\n${call}`)).toHaveLength(1)
    expect(analyzeSource(`import { AUDIT_FMT } from '@/lib/fmt'\n${call}`)).toHaveLength(0)
  })

  it('flags a DESTRUCTURED local options const with no timeZone', () => {
    const src = `const FORMATS = { AUDIT_FMT: { day: '2-digit' } }\nconst { AUDIT_FMT } = FORMATS\n${call}`
    expect(analyzeSource(src)).toHaveLength(1)
  })

  it('still clears a destructured const whose own definition carries timeZone', () => {
    const src = `const { AUDIT_FMT } = { AUDIT_FMT: { timeZone: 'Asia/Manila' } }\n${call}`
    expect(analyzeSource(src)).toHaveLength(0)
  })

  it('resolveNamedOptsDefIndex finds a destructured binding', () => {
    const lines = [`const { AUDIT_FMT } = FORMATS`, `d.toLocaleDateString('en-PH', AUDIT_FMT)`]
    expect(resolveNamedOptsDefIndex(lines, 1, 'AUDIT_FMT')).toBe(0)
  })

  // NEGATIVE — a genuinely absent name must still resolve to -1 (imported →
  // trusted). Widening the definition matcher must not make every name "local".
  it('still reports a name defined nowhere in the file as external', () => {
    expect(resolveNamedOptsDefIndex(['const OTHER = 1'], 0, 'AUDIT_FMT')).toBe(-1)
  })
})

// A dotted options reference — `NS.FMT` — could not be captured at all, so a
// curated, timeZone-carrying namespace object never cleared its call. Loud.
describe('a dotted options reference resolves through its root const', () => {
  const call = (arg: string) => `export function f(d: Date): string {\n  return d.toLocaleDateString('en-PH', ${arg})\n}`

  it('CONTROL — the bare-identifier form clears and flags correctly', () => {
    expect(analyzeSource(`const FMT = { timeZone: 'Asia/Manila' }\n${call('FMT')}`)).toHaveLength(0)
    expect(analyzeSource(`const FMT = { day: '2-digit' }\n${call('FMT')}`)).toHaveLength(1)
  })

  it('clears a dotted reference whose root const carries timeZone', () => {
    expect(analyzeSource(`const NS = { FMT: { timeZone: 'Asia/Manila' } }\n${call('NS.FMT')}`)).toHaveLength(0)
  })

  it('still flags a dotted reference whose root const has no timeZone', () => {
    expect(analyzeSource(`const NS = { FMT: { day: '2-digit' } }\n${call('NS.FMT')}`)).toHaveLength(1)
  })

  it('trusts a dotted reference whose root is imported', () => {
    expect(analyzeSource(`import { NS } from '@/lib/fmt'\n${call('NS.FMT')}`)).toHaveLength(0)
  })
})

// The `tz-ok:` marker was tested against the CALL's line only, so the two
// places a reader naturally writes it — the closing line of a wrapped call, and
// the comment directly above — both read as no marker at all. Loud, but it also
// destroys the delete-and-restore positive control on any such site.
describe('tz-ok: marker placement', () => {
  it('CONTROL — same-line marker clears, no marker flags', () => {
    expect(analyzeSource(`const s = d.toLocaleDateString('en-PH') // tz-ok: client-only`)).toHaveLength(0)
    expect(analyzeSource(`const s = d.toLocaleDateString('en-PH')`)).toHaveLength(1)
  })

  it('honours a marker on the CLOSING line of a wrapped call', () => {
    const src = `const s = d.toLocaleDateString(\n  'en-PH',\n  { day: '2-digit' },\n) // tz-ok: client-only`
    expect(analyzeSource(src)).toHaveLength(0)
  })

  it('honours a marker in the comment block directly above', () => {
    expect(analyzeSource(`// tz-ok: client-only\nconst s = d.toLocaleDateString('en-PH')`)).toHaveLength(0)
    expect(analyzeSource(`/* tz-ok: client-only */\nconst s = d.toLocaleDateString('en-PH')`)).toHaveLength(0)
  })

  // NEGATIVE — the marker must annotate THIS call. A marker separated from it
  // by real code belongs to something else, and adopting it would silence a
  // call nobody reviewed.
  it('does not adopt a marker separated from the call by code', () => {
    const src = `// tz-ok: client-only\nconst other = 1\nconst s = d.toLocaleDateString('en-PH')`
    expect(analyzeSource(src)).toHaveLength(1)
  })

  // NEGATIVE — a reason is still mandatory in every placement.
  it('still requires a reason wherever the marker sits', () => {
    expect(analyzeSource(`// tz-ok\nconst s = d.toLocaleDateString('en-PH')`)).toHaveLength(1)
    expect(analyzeSource(`const s = d.toLocaleDateString(\n  'en-PH',\n) // tz-ok`)).toHaveLength(1)
  })

  // NEGATIVE — a marker BELOW the call is not this call's marker.
  it('does not adopt a marker on the line after the call', () => {
    const src = `const s = d.toLocaleDateString('en-PH')\n// tz-ok: client-only`
    expect(analyzeSource(src)).toHaveLength(1)
  })
})

// The other half of widening TZ_OK_RE's prefix list — re-tested per guard
// because `trigger-rls-ok:` and `replay-ok:` each had to learn it separately:
// without the `(?!\*\/)`, a reasonless block marker satisfies `\S` with the
// comment terminator and silently opts out an unreviewed call.
describe('TZ_OK_RE — a block marker still needs a reason', () => {
  it('accepts a block marker with a reason', () => {
    expect(TZ_OK_RE.test('/* tz-ok: client-only */')).toBe(true)
    expect(TZ_OK_RE.test(' * tz-ok: client-only')).toBe(true)
  })

  it('is NOT satisfied by a reasonless block marker', () => {
    expect(TZ_OK_RE.test('/* tz-ok: */')).toBe(false)
    expect(TZ_OK_RE.test('/** tz-ok: */')).toBe(false)
  })

  it('a reasonless block marker does not silence the guard end-to-end', () => {
    expect(methods(`/* tz-ok: */\nconst s = new Date(iso).toLocaleDateString()`)).toEqual(['toLocaleDateString'])
  })
})
