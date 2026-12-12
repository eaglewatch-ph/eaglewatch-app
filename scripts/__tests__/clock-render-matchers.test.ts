// Unit test for the clock-render guard's matchers
// (`scripts/lib/clock-render-matchers.mjs`, used by `npm run lint:clock-render`).
//
// Same discipline as the sibling guard test files: a matcher that matches
// nothing prints the same clean run as one that inspected everything, so this
// file is dominated by negatives — what must NOT fire, and what must still
// fire despite looking similar to an exemption — plus one positive control
// per shape.

import { describe, it, expect } from 'vitest'
import {
  analyzeClockRenderInit,
  analyzeClockRenderDefaults,
  computeClientReachableSet,
  extractBalancedParens,
  extractImportSpecifiers,
  resolveSpecifier,
  maskComments,
  maskStrings,
  isQuoteOpener,
  findR2bViolations,
  findR3Violations,
  isServerActionFile,
  OK_RE,
} from '../lib/clock-render-matchers.mjs'

type R1Violation = { line: number; hook: string; kind: 'direct' | 'lazy'; clockForm: string; text: string }
type R2Violation = { line: number; clockForm: string; text: string }
type R2bViolation = { line: number; op: string; clockForm: string; text: string }
type R3Violation = { line: number; name: string; hook: string; hookLine: number; text: string }

const r1 = (src: string): R1Violation[] => analyzeClockRenderInit(src) as R1Violation[]
const r1Kinds = (src: string) => r1(src).map((v) => v.kind)
const r1Forms = (src: string) => r1(src).map((v) => v.clockForm)
const r2 = (src: string): R2Violation[] => analyzeClockRenderDefaults(src) as R2Violation[]
const r2b = (src: string): R2bViolation[] => findR2bViolations(src) as R2bViolation[]
const r3 = (src: string): R3Violation[] => findR3Violations(src) as R3Violation[]

const CLIENT = `'use client'\n`

describe('R1 — positive controls, direct argument', () => {
  it('flags useState(Date.now())', () => {
    expect(r1Forms(CLIENT + `const [x] = useState(Date.now())`)).toEqual(['Date.now()'])
  })
  it('flags useState(new Date())', () => {
    expect(r1Forms(CLIENT + `const [x] = useState(new Date())`)).toEqual(['new Date()'])
  })
  it('flags useState(todayPHT())', () => {
    expect(r1Forms(CLIENT + `const [x] = useState(todayPHT())`)).toEqual(['todayPHT()'])
  })
  it('flags useState(phtNowLocal())', () => {
    expect(r1Forms(CLIENT + `const [x] = useState(phtNowLocal())`)).toEqual(['phtNowLocal()'])
  })
  it('classifies a direct argument as kind "direct"', () => {
    expect(r1Kinds(CLIENT + `const [x] = useState(Date.now())`)).toEqual(['direct'])
  })
  it('flags the exact shape found in the four guard-request forms', () => {
    const src = CLIENT + `const [dateSubmitted, setDS] = useState(init?.date_submitted ?? todayPHT())`
    expect(r1Forms(src)).toEqual(['todayPHT()'])
  })
})

describe('R1 — bare clock-function reference (React calls it on first render)', () => {
  it('flags useState(Date.now)', () => {
    expect(r1Forms(CLIENT + `const [x] = useState(Date.now)`)).toEqual(['Date.now (reference)'])
  })
  it('flags useState<string>(todayPHT) and a useReducer init-function arg', () => {
    expect(r1Forms(CLIENT + `const [x] = useState<string>(todayPHT)`)).toEqual(['todayPHT (reference)'])
    expect(r1Forms(CLIENT + `const [s, d] = useReducer(reducer, null, phtNowLocal)`)).toEqual(['phtNowLocal (reference)'])
  })
  it('does not flag a reference nested inside another expression, or a non-clock reference', () => {
    expect(r1(CLIENT + `const [x] = useState(() => pick(Date))`)).toEqual([])
    expect(r1(CLIENT + `const [x] = useState(initialCount)`)).toEqual([])
  })
  it('honours the opt-out', () => {
    expect(r1(CLIENT + `// clock-render-ok: mounts only after a click\nconst [x] = useState(Date.now)`)).toEqual([])
  })
})

describe('R1 — positive controls, lazy initializer', () => {
  it('flags useState(() => Date.now())', () => {
    const v = r1(CLIENT + `const [x] = useState(() => Date.now())`)
    expect(v).toHaveLength(1)
    expect(v[0].kind).toBe('lazy')
    expect(v[0].clockForm).toBe('Date.now()')
  })
  it('flags a lazy useMemo', () => {
    expect(r1Forms(CLIENT + `const x = useMemo(() => todayPHT(), [])`)).toEqual(['todayPHT()'])
  })
})

describe('R1 — positive controls, multi-line', () => {
  it('flags a clock read on a wrapped useState call', () => {
    const src = CLIENT + [
      'const [effectiveDate, setEffectiveDate] = useState(',
      '  todayPHT(),',
      ')',
    ].join('\n')
    const v = r1(src)
    expect(v).toHaveLength(1)
    expect(v[0].line).toBe(2) // the useState( line
    expect(v[0].clockForm).toBe('todayPHT()')
  })
  it('flags a deeply nested multi-line lazy initializer', () => {
    const src = CLIENT + [
      'const [heatRange, setHeatRange] = useState(() => {',
      '  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)',
      '  return { start: today, end: today }',
      '})',
    ].join('\n')
    expect(r1Forms(src)).toEqual(['Date.now()'])
  })
})

describe('R1 — each hook form', () => {
  it('flags useState, useMemo, useRef, useReducer independently', () => {
    const src = CLIENT + [
      'const [a] = useState(Date.now())',
      'const b = useMemo(() => Date.now(), [])',
      'const c = useRef(Date.now())',
      'const [d] = useReducer(reducer, Date.now())',
    ].join('\n')
    const v = r1(src)
    expect(v.map((x) => x.hook)).toEqual(['useState', 'useMemo', 'useRef', 'useReducer'])
  })
  it('handles a generic type parameter between the hook name and the paren', () => {
    expect(r1Forms(CLIENT + `const r = useRef<number>(Date.now())`)).toEqual(['Date.now()'])
  })
})

describe('R1 — exempt shapes', () => {
  it('ignores a non-client file entirely', () => {
    expect(r1(`const [x] = useState(Date.now())`)).toEqual([])
  })
  it('ignores new Date(x) — a real value, not a clock read', () => {
    expect(r1(CLIENT + `const [x] = useState(new Date(iso))`)).toEqual([])
  })
  it('ignores phtNowLocal(x) — a real value, not a clock read', () => {
    expect(r1(CLIENT + `const [x] = useState(phtNowLocal(nowMs))`)).toEqual([])
  })
  it('ignores a plain useState with no clock read', () => {
    expect(r1(CLIENT + `const [x] = useState('')`)).toEqual([])
  })
  it('ignores a clock read mentioned only in a comment inside the initializer', () => {
    // Regression: RefresherLensClient.tsx's own explanatory comment —
    // "avoids React error #418 from a Date.now() read" — false-positived
    // before maskComments() was applied ahead of the hook scan.
    const src = CLIENT + [
      'const x = useMemo(() => {',
      '  // avoids React error #418 from a Date.now() read',
      '  return computeSomething(props.today)',
      '}, [props.today])',
    ].join('\n')
    expect(r1(src)).toEqual([])
  })
  it('does not miscount parens from an apostrophe inside a comment', () => {
    // Regression: a single apostrophe in a comment ("the shell's menu")
    // used to enter the quote-tracker and never exit, swallowing every
    // following line — including a LATER, unrelated hook call — into one
    // bogus "argument". Two independent useMemo calls here must be reported
    // independently, at their own lines.
    const src = CLIENT + [
      'const a = useMemo(() => {',
      "  // Surface partial failures via the shell's dialog",
      '  return 1',
      '}, [])',
      'const b = useMemo(() => Date.now(), [])',
    ].join('\n')
    const v = r1(src)
    expect(v).toHaveLength(1)
    expect(v[0].line).toBe(6)
  })
})

describe('R1 — opt-out marker', () => {
  it('requires a reason', () => {
    expect(OK_RE.test('// clock-render-ok: never rendered during SSR')).toBe(true)
    expect(OK_RE.test('// clock-render-ok:')).toBe(false)
    expect(OK_RE.test('// clock-render-ok')).toBe(false)
  })
  it('silences on the same line', () => {
    const src = CLIENT + `const [x] = useState(Date.now()) // clock-render-ok: never SSR'd`
    expect(r1(src)).toEqual([])
  })
  it('silences on the comment line directly above', () => {
    const src = CLIENT + [
      '// clock-render-ok: never SSR\'d',
      'const [x] = useState(Date.now())',
    ].join('\n')
    expect(r1(src)).toEqual([])
  })
  it('does NOT silence with a bare marker', () => {
    const src = CLIENT + `const [x] = useState(Date.now()) // clock-render-ok:`
    expect(r1(src)).toHaveLength(1)
  })
  it('does NOT silence a marker two lines up', () => {
    const src = CLIENT + [
      '// clock-render-ok: reason',
      '',
      'const [x] = useState(Date.now())',
    ].join('\n')
    expect(r1(src)).toHaveLength(1)
  })
})

describe('extractBalancedParens', () => {
  it('is quote-aware — a paren inside a string does not unbalance the count', () => {
    const text = "foo(bar('(') + 1)"
    const arg = extractBalancedParens(text, text.indexOf('('))
    expect(arg).toBe("bar('(') + 1")
  })
  it('returns null when never closed', () => {
    expect(extractBalancedParens('foo(bar(', 3)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// R2 — parameter defaults
// ---------------------------------------------------------------------------

describe('R2 — positive controls', () => {
  it('flags = Date.now() before a closing paren', () => {
    expect(r2('function f(nowMs: number = Date.now()): void {}').map((v) => v.clockForm)).toEqual(['Date.now()'])
  })
  it('flags = new Date() before a comma', () => {
    expect(r2('function f(now: Date = new Date(), x: number) {}').map((v) => v.clockForm)).toEqual(['new Date()'])
  })
  it('flags = todayPHT()', () => {
    expect(r2('function f(today: string = todayPHT()) {}').map((v) => v.clockForm)).toEqual(['todayPHT()'])
  })
  it('flags = phtNowLocal()', () => {
    expect(r2('function f(local: string = phtNowLocal()) {}').map((v) => v.clockForm)).toEqual(['phtNowLocal()'])
  })
  it('flags = Math.floor(Date.now() / 1000)', () => {
    expect(r2('function f(nowSec: number = Math.floor(Date.now() / 1000)) {}').map((v) => v.clockForm))
      .toEqual(['Math.floor(Date.now() / 1000)'])
  })
  it('flags a destructured component-prop default before a closing brace', () => {
    expect(r2('function C({ now = Date.now() }: Props) {}').map((v) => v.clockForm)).toEqual(['Date.now()'])
  })
})

describe('R2 — exempt shapes', () => {
  it('ignores a required parameter with no default', () => {
    expect(r2('function f(nowMs: number) {}')).toEqual([])
  })
  it('ignores a default that is a real value, not a clock read', () => {
    expect(r2('function f(nowMs: number = 0) {}')).toEqual([])
  })
  it('ignores a comparison, not a default assignment', () => {
    expect(r2('if (nowMs === Date.now()) { x() }')).toEqual([])
  })
  it('ignores a comment-only line', () => {
    expect(r2('// nowMs: number = Date.now()')).toEqual([])
  })
  it('ignores a match after // on a code line', () => {
    expect(r2('function f(n = 0) {} // used to be n = Date.now()')).toEqual([])
  })
})

describe('R2 — opt-out marker', () => {
  it('silences on the same line', () => {
    expect(r2('function f(now = new Date()) {} // clock-render-ok: server-only helper')).toEqual([])
  })
  it('silences on the comment line directly above', () => {
    const src = [
      '// clock-render-ok: server-only helper',
      'function f(now = new Date()) {}',
    ].join('\n')
    expect(r2(src)).toEqual([])
  })
  it('does NOT silence with a bare marker', () => {
    expect(r2('function f(now = new Date()) {} // clock-render-ok:')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// R2 support — the import graph
// ---------------------------------------------------------------------------

describe('extractImportSpecifiers', () => {
  it('finds a static import, a side-effect import, and a dynamic import', () => {
    const src = [
      "import { x } from '@/lib/a'",
      "import '@/lib/b'",
      "const y = await import('@/lib/c')",
      "export { z } from '@/lib/d'",
    ].join('\n')
    expect(extractImportSpecifiers(src)).toEqual(['@/lib/a', '@/lib/b', '@/lib/c', '@/lib/d'])
  })
  it('skips a wholly type-only import — no runtime edge', () => {
    const src = "import type { Foo } from '@/lib/types-only'\nimport { bar } from '@/lib/real'"
    expect(extractImportSpecifiers(src)).toEqual(['@/lib/real'])
  })
  it('skips a wholly type-only export-from', () => {
    expect(extractImportSpecifiers("export type { Foo } from '@/lib/types-only'")).toEqual([])
  })
  it('does NOT skip a per-specifier `type` modifier mixed with a real value', () => {
    // `import { type Foo, bar } from '…'` still loads the module — `bar` is real.
    expect(extractImportSpecifiers("import { type Foo, bar } from '@/lib/mixed'")).toEqual(['@/lib/mixed'])
  })
  it('skips every wholly type-only form: default, namespace, star re-export, multi-line braces', () => {
    const src = [
      "import type Def from '@/lib/def'",
      "import type * as NS from '@/lib/ns'",
      "export type * from '@/lib/all'",
      "export type * as All from '@/lib/all-ns'",
      'import type {\n  A,\n  B,\n} from \'@/lib/multi\'',
      "import { real } from '@/lib/real'",
    ].join('\n')
    expect(extractImportSpecifiers(src)).toEqual(['@/lib/real'])
  })
  // A type ALIAS declaration is not an import. Matching `export type T = …`
  // lazily ran on to the next `from '…'` and swallowed that real edge
  // (lib/dtr-scope.ts, lib/doc201/guard-nudge.ts, lib/deployment-soundoff/pill.ts).
  it('does NOT let a type alias declaration swallow the next real import or re-export', () => {
    expect(extractImportSpecifiers("export type T = {}\nexport { x } from '@/lib/y'")).toEqual(['@/lib/y'])
    expect(extractImportSpecifiers("export type T<A> = A\nimport { z } from '@/lib/z'")).toEqual(['@/lib/z'])
    expect(extractImportSpecifiers("type Local = string\nimport { w } from '@/lib/w'")).toEqual(['@/lib/w'])
  })
  it('treats a default import NAMED `type` as a real edge', () => {
    expect(extractImportSpecifiers("import type from '@/lib/named-type'")).toEqual(['@/lib/named-type'])
  })
})

describe('resolveSpecifier', () => {
  const existing = new Set(['lib/datetime/pht.ts', 'components/Foo.tsx', 'lib/x/index.ts'])
  it('resolves the @/ alias to the repo root', () => {
    expect(resolveSpecifier('app/page.tsx', '@/lib/datetime/pht', existing)).toBe('lib/datetime/pht.ts')
  })
  it('resolves a relative specifier against the importer\'s directory', () => {
    expect(resolveSpecifier('components/Bar.tsx', './Foo', existing)).toBe('components/Foo.tsx')
  })
  it('resolves a directory import to its index file', () => {
    expect(resolveSpecifier('app/page.tsx', '@/lib/x', existing)).toBe('lib/x/index.ts')
  })
  it('returns null for a bare package specifier', () => {
    expect(resolveSpecifier('app/page.tsx', 'react', existing)).toBeNull()
  })
  it('returns null when nothing on disk matches', () => {
    expect(resolveSpecifier('app/page.tsx', '@/lib/nope', existing)).toBeNull()
  })
})

describe('computeClientReachableSet — fixture import graph', () => {
  it('reaches a lib module imported directly by a use-client file', () => {
    const files = {
      'components/Client.tsx': "'use client'\nimport { helper } from '@/lib/helper'\n",
      'lib/helper.ts': 'export function helper() {}\n',
      'lib/unreached.ts': 'export function other() {}\n',
    }
    const set = computeClientReachableSet(files)
    expect(set.has('components/Client.tsx')).toBe(true)
    expect(set.has('lib/helper.ts')).toBe(true)
    expect(set.has('lib/unreached.ts')).toBe(false)
  })
  it('follows a transitive chain through a non-client intermediate module', () => {
    const files = {
      'components/Client.tsx': "'use client'\nimport { a } from '@/lib/a'\n",
      'lib/a.ts': "export { b } from '@/lib/b'\n",
      'lib/b.ts': 'export function b() {}\n',
    }
    expect(computeClientReachableSet(files).has('lib/b.ts')).toBe(true)
  })
  it('does NOT reach a module only imported via a type-only import', () => {
    // Regression: lib/training/recert-admin.ts (createAdminClient()-only,
    // server-only) was false-flagged reachable purely because a client
    // component imports `type RefresherDueRow` from it.
    const files = {
      'components/Client.tsx': "'use client'\nimport type { Row } from '@/lib/server-only'\n",
      'lib/server-only.ts': 'export type Row = { id: string }\nexport function f(now = new Date()) { return now }\n',
    }
    expect(computeClientReachableSet(files).has('lib/server-only.ts')).toBe(false)
  })
  it('does NOT traverse past a \'use server\' actions file', () => {
    // Regression: a client panel importing a server action from actions.ts
    // does not bundle actions.ts's own imports — Next.js strips the body.
    const files = {
      'components/Panel.tsx': "'use client'\nimport { doThing } from '@/app/actions'\n",
      'app/actions.ts': "'use server'\nimport { helper } from '@/lib/server-only'\nexport async function doThing() { return helper() }\n",
      'lib/server-only.ts': 'export function helper(now = new Date()) { return now }\n',
    }
    const set = computeClientReachableSet(files)
    expect(set.has('app/actions.ts')).toBe(false)
    expect(set.has('lib/server-only.ts')).toBe(false)
  })
  it('a use-client file is itself in the reachable set (its own defaults are in scope)', () => {
    const files = { 'components/Client.tsx': "'use client'\nfunction f(now = new Date()) {}\n" }
    expect(computeClientReachableSet(files).has('components/Client.tsx')).toBe(true)
  })
  it('does NOT traverse past a \'use server\' file whose directive is on line 10 (launchpad.ts shape)', () => {
    // Regression: the old 8-line isServerActionFile scan missed this shape
    // entirely, so actions.ts was treated as a normal import edge and
    // lib/x-admin.ts was wrongly widened into client reachability.
    const header = Array.from({ length: 9 }, (_, n) => `// header line ${n}`).join('\n')
    const files = {
      'components/Panel.tsx': "'use client'\nimport { doThing } from '@/app/actions'\n",
      'app/actions.ts':
        `${header}\n'use server'\n\nimport { helper } from '@/lib/x-admin'\nexport async function doThing() { return helper() }\n`,
      'lib/x-admin.ts': 'export function helper(now = new Date()) { return now }\n',
    }
    const set = computeClientReachableSet(files)
    expect(set.has('app/actions.ts')).toBe(false)
    expect(set.has('lib/x-admin.ts')).toBe(false)
  })
})

describe('isServerActionFile — scans the whole prologue, not just 8 lines', () => {
  it('recognises a real \'use server\' directive in the first 8 lines', () => {
    expect(isServerActionFile([`'use server'`, `import { x } from 'y'`])).toBe(true)
  })
  it('recognises a \'use server\' directive after a 9-line // header', () => {
    const lines = Array.from({ length: 9 }, (_, n) => `// header line ${n}`)
    lines.push(`'use server'`)
    expect(isServerActionFile(lines)).toBe(true)
  })
  it('does not fire when "use server" is only mentioned in a comment', () => {
    expect(isServerActionFile([`// this used to say 'use server'`, `import { x } from 'y'`])).toBe(false)
  })
})

describe('R2 end-to-end — client-reachable vs server-only, fixture graph', () => {
  it('fires in a client-reachable module and not in a server-only one', () => {
    const files = {
      'components/Client.tsx': "'use client'\nimport { helper } from '@/lib/helper'\n",
      'lib/helper.ts': 'export function helper(now = new Date()) { return now }\n',
      'lib/cron-only.ts': "import { createAdminClient } from '@/lib/supabase/admin'\nexport function sweep(now = new Date()) { return now }\n",
    }
    const reachable = computeClientReachableSet(files)
    expect(reachable.has('lib/helper.ts')).toBe(true)
    expect(reachable.has('lib/cron-only.ts')).toBe(false)
    // The guard script only calls analyzeClockRenderDefaults on files the
    // reachable set contains — this asserts the matcher itself still finds
    // the shape in BOTH files (it is scope-blind on its own), so the
    // client/server split is verified to come from the graph, not the regex.
    expect(r2(files['lib/helper.ts'])).toHaveLength(1)
    expect(r2(files['lib/cron-only.ts'])).toHaveLength(1)
  })
})

describe('maskComments', () => {
  it('blanks a line comment but keeps real code on the same line untouched', () => {
    const out = maskComments("const x = 1 // Date.now() mentioned here\nconst y = 2")
    expect(out).not.toContain('Date.now()')
    expect(out).toContain('const x = 1')
    expect(out).toContain('const y = 2')
  })
  it('blanks a block comment, preserving line count', () => {
    const src = 'const a = 1\n/* Date.now()\n   more */\nconst b = 2'
    const out = maskComments(src)
    expect(out.split('\n')).toHaveLength(4)
    expect(out).not.toContain('Date.now()')
  })
  it('does not touch a clock call inside a real template-literal interpolation', () => {
    const out = maskComments('const s = `${Date.now()}`')
    expect(out).toContain('Date.now()')
  })
})

describe('R2b body-level clock fallback (client-reachable)', () => {
  it('flags ?? and || clock fallbacks', () => {
    expect(r2b(`const t = opts.now ?? Date.now()`)).toHaveLength(1)
    expect(r2b(`const d = args.at || new Date()`)).toHaveLength(1)
    expect(r2b(`const d = args.today ?? todayPHT()`)).toHaveLength(1)
  })
  it('flags every clock shape R1/R2 know, plus the seconds form', () => {
    expect(r2b(`const v = x ?? phtNowLocal()`).map((v) => v.clockForm)).toEqual(['phtNowLocal()'])
    expect(r2b(`const s = x ?? Math.floor(Date.now() / 1000)`).map((v) => v.clockForm)).toEqual([
      'Math.floor(Date.now() / 1000)',
    ])
  })
  it('flags the logical-assignment spellings ??= and ||=', () => {
    expect(r2b(`opts.now ??= Date.now()`).map((v) => v.op)).toEqual(['??='])
    expect(r2b(`opts.at ||= new Date()`).map((v) => v.op)).toEqual(['||='])
  })
  it('flags a fallback nested inside a call and one wrapped onto the next line', () => {
    expect(r2b(`const d = new Date(args.at ?? Date.now())`)).toHaveLength(1)
    const wrapped = `const t =\n  opts.now ??\n  Date.now()`
    expect(r2b(wrapped)).toEqual([expect.objectContaining({ line: 3 })])
  })
  it('ignores non-clock fallbacks and opted-out lines', () => {
    expect(r2b(`const t = opts.now ?? 0`)).toHaveLength(0)
    expect(r2b(`const t = opts.now ?? Date.now() // clock-render-ok: cron-only path`)).toHaveLength(0)
  })
  it('ignores a clock read that is NOT the fallback operand', () => {
    expect(r2b(`const t = Date.now() ?? 0`)).toHaveLength(0)
    expect(r2b(`const d = x ?? new Date(iso)`)).toHaveLength(0)
    expect(r2b(`const ok = a && Date.now() > b`)).toHaveLength(0)
  })
  it('ignores a mention in a comment or a string', () => {
    expect(r2b(`// const t = opts.now ?? Date.now()`)).toHaveLength(0)
    expect(r2b(`/* opts.now ?? Date.now() */ const x = 1`)).toHaveLength(0)
    expect(r2b(`const msg = 'use opts.now ?? Date.now() here'`)).toHaveLength(0)
  })
  it('honours an opt-out on the comment line above', () => {
    expect(r2b(`// clock-render-ok: cron-only path\nconst t = opts.now ?? Date.now()`)).toHaveLength(0)
  })
  it('requires a reason on the opt-out', () => {
    expect(r2b(`const t = opts.now ?? Date.now() // clock-render-ok:`)).toHaveLength(1)
  })
})

describe('R3 clock-seeded local passed to a hook initializer', () => {
  it('flags the MovementPanel shape', () => {
    const src = `'use client'\nfunction P() {\n  const today = new Date().toISOString().split('T')[0]\n  const [d, setD] = useState(today)\n}`
    expect(r3(src)).toEqual([expect.objectContaining({ line: 3 })])
  })
  it('flags typed hooks and useReducer initial state', () => {
    const typed = `'use client'\nfunction P() {\n  const now = Date.now()\n  const [t] = useState<number>(now)\n}`
    const reducer = `'use client'\nfunction P() {\n  const today = todayPHT()\n  const [s, d] = useReducer(reduce, today)\n}`
    expect(r3(typed)).toHaveLength(1)
    expect(r3(reducer)).toHaveLength(1)
  })
  it('does not flag a clock local used only in a handler', () => {
    const src = `'use client'\nfunction P() {\n  const onClick = () => { const t = Date.now(); send(t) }\n  const [d] = useState(0)\n}`
    expect(r3(src)).toHaveLength(0)
  })
  it('flags useRef, a lazy initializer, a derived seed and a useMemo body', () => {
    const base = `'use client'\nfunction P() {\n  const now = Date.now()\n`
    expect(r3(base + `  const r = useRef(now)\n}`).map((v) => v.hook)).toEqual(['useRef'])
    expect(r3(base + `  const [t] = useState(() => now)\n}`)).toHaveLength(1)
    expect(r3(base + `  const [t] = useState({ at: now + 1000 })\n}`)).toHaveLength(1)
    expect(r3(base + `  const label = useMemo(() => fmt(now), [])\n}`).map((v) => v.hook)).toEqual(['useMemo'])
  })
  it("flags useReducer's init-function arg but not the reducer itself", () => {
    const base = `'use client'\nfunction P() {\n  const today = todayPHT()\n`
    expect(r3(base + `  const [s] = useReducer(reduce, null, () => ({ day: today }))\n}`)).toHaveLength(1)
    // The reducer runs on dispatch, never during render.
    expect(r3(base + `  const [s] = useReducer((st, a) => ({ ...st, day: today }), init)\n}`)).toHaveLength(0)
  })
  it('follows a copy of a clock local to a fixpoint', () => {
    const src = `'use client'\nfunction P() {\n  const d = new Date()\n  const ymd = d.toISOString().slice(0, 10)\n  const [v] = useState(ymd)\n}`
    expect(r3(src).map((v) => v.name)).toEqual(['ymd'])
  })
  it('handles a type-annotated local and an initializer wrapped onto the next line', () => {
    const annotated = `'use client'\nfunction P() {\n  const today: string = todayPHT()\n  const [v] = useState(today)\n}`
    const wrapped = `'use client'\nfunction P() {\n  const today =\n    new Date().toISOString().slice(0, 10)\n  const [v] = useState(today)\n}`
    expect(r3(annotated)).toHaveLength(1)
    expect(r3(wrapped)).toEqual([expect.objectContaining({ line: 3 })])
  })
  it('does not flag a function-valued local, even one that reads the clock', () => {
    const src = `'use client'\nfunction P() {\n  const stamp = () => Date.now()\n  const [v] = useState(stamp)\n}`
    // A lazy initializer that calls the clock IS a render read — but this is
    // R1's bare-reference territory only for the known clock functions; a
    // local function wrapping one is outside this grep-grade rule.
    expect(r3(src)).toHaveLength(0)
  })
  it('does not flag a server-provided value, a property, or a longer identifier', () => {
    const base = `'use client'\nfunction P({ nowMs, today: t }) {\n  const now = Date.now()\n`
    expect(r3(base + `  const [a] = useState(nowMs)\n}`)).toHaveLength(0)
    expect(r3(base + `  const [a] = useState(props.now)\n}`)).toHaveLength(0)
    expect(r3(base + `  const [a] = useState(t)\n}`)).toHaveLength(0)
  })
  it("does not flag the local's name inside a string seed", () => {
    const src = `'use client'\nfunction P() {\n  const today = todayPHT()\n  const [tab] = useState<'today' | 'week'>('today')\n}`
    expect(r3(src)).toHaveLength(0)
  })
  it('only runs on use-client files', () => {
    expect(r3(`function P() {\n  const now = Date.now()\n  const [t] = useState(now)\n}`)).toHaveLength(0)
  })
  it('ignores a clock read that only appears in a comment', () => {
    const src = `'use client'\nfunction P() {\n  const label = fmt(x) // was Date.now()\n  const [v] = useState(label)\n}`
    expect(r3(src)).toHaveLength(0)
  })
  it('honours an opt-out on the declaration line or on the hook line', () => {
    const onDecl = `'use client'\nfunction P() {\n  // clock-render-ok: dialog mounts after a click\n  const now = Date.now()\n  const [t] = useState(now)\n}`
    const onHook = `'use client'\nfunction P() {\n  const now = Date.now()\n  const [t] = useState(now) // clock-render-ok: dialog mounts after a click\n}`
    expect(r3(onDecl)).toHaveLength(0)
    expect(r3(onHook)).toHaveLength(0)
  })
  it('reports the hook line alongside the declaration line', () => {
    const src = `'use client'\nfunction P() {\n  const now = Date.now()\n\n  const [t] = useState(now)\n}`
    expect(r3(src)).toEqual([expect.objectContaining({ line: 3, hookLine: 5, name: 'now', hook: 'useState' })])
  })
})

describe('maskStrings', () => {
  it('blanks plain string contents but keeps template interpolations', () => {
    const out = maskStrings(`f('today', "now", \`at \${now} x\`)`)
    expect(out).not.toMatch(/today/)
    expect(out).not.toMatch(/"now"/)
    expect(out).toContain('${now}')
    expect(out).toHaveLength(`f('today', "now", \`at \${now} x\`)`.length)
  })
})

describe('R2b — a clock read inside a comparison is not a fallback value', () => {
  it('ignores the draft-storage TTL check (|| binds looser than - and >)', () => {
    expect(r2b(`if (!valid || Date.now() - parsed.savedAt! > ttlMs) {`)).toHaveLength(0)
    expect(r2b(`const stale = !row || Date.now() >= row.expiresAt`)).toHaveLength(0)
    expect(r2b(`const ok = a || new Date() instanceof Date`)).toHaveLength(0)
  })
  it('still flags arithmetic on the fallback and a method chain on it', () => {
    expect(r2b(`const t = opts.until ?? Date.now() + 60_000`)).toHaveLength(1)
    expect(r2b(`submittedAt: String(row.submitted_at ?? new Date().toISOString()),`)).toHaveLength(1)
  })
  it('a comparison AFTER the fallback operand closes does not hide it', () => {
    expect(r2b(`if ((opts.now ?? Date.now()) > deadline) {}`)).toHaveLength(1)
    expect(r2b(`const v = cond ? (a ?? todayPHT()) : b === c`)).toHaveLength(1)
  })
})

describe('R3 — file-wide name collisions (the DARMobileCards chain)', () => {
  it('ignores a clock read inside a callback in the initializer', () => {
    const src = `'use client'\nfunction P() {\n  useEffect(() => {\n    const id = setInterval(() => setNow(new Date()), 30_000)\n    return () => clearInterval(id)\n  }, [])\n  const [v] = useState(id)\n}`
    expect(r3(src)).toHaveLength(0)
  })
  it('still flags a clock read evaluated directly in the initializer next to a callback', () => {
    const src = `'use client'\nfunction P() {\n  const today = fmt(new Date(), (x) => x)\n  const [v] = useState(today)\n}`
    expect(r3(src)).toHaveLength(1)
  })
  it('does not treat a name the initializer binds itself as a reference to a seeded local', () => {
    const src = `'use client'\nfunction P({ a, b }) {\n  const onPick = (e) => { const g = Date.now(); send(g) }\n  const all = useMemo(() => {\n    const seen = new Map()\n    for (const g of a) seen.set(g.id, g)\n    return [...seen.values()]\n  }, [a])\n  const [s] = useState(() => all.map((r) => r.id))\n}`
    expect(r3(src)).toHaveLength(0)
  })
  it('does not treat a hook-arg parameter as the seeded local of the same name', () => {
    const src = `'use client'\nfunction P({ rows }) {\n  const onPick = () => { const g = Date.now(); send(g) }\n  const ids = useMemo(() => rows.map((g) => g.id), [rows])\n  const r = useRef(rows.find(g => g.ok))\n}`
    expect(r3(src)).toHaveLength(0)
  })
})

describe('masking cannot blind the rest of a file (review finding)', () => {
  it('a lone quote in a regex literal does not hide a later R2b hit', () => {
    const src = `export function sanitize(name) {\n  return name.replace(/"/g, '')\n}\nexport function getNow(opts) {\n  return opts.now ?? Date.now()\n}`
    expect(r2b(src)).toEqual([expect.objectContaining({ line: 5 })])
  })
  it('the ChasePackButton regex does not hide a later R2b hit', () => {
    const src = `const match = /filename\\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(header)\nconst t = opts.now ?? Date.now()`
    expect(r2b(src)).toEqual([expect.objectContaining({ line: 2 })])
  })
  it('an apostrophe in JSX text does not hide a later R3 hit', () => {
    const src = `'use client'\nfunction P() {\n  const x = <p>Open today's DAR</p>\n  const now = Date.now()\n  const [t] = useState(now)\n}`
    expect(r3(src)).toEqual([expect.objectContaining({ line: 4 })])
  })
  it('maskStrings leaves a quote with no partner on its line alone', () => {
    expect(maskStrings(`a /"/g\nb 'x'`)).toBe(`a /"/g\nb ' '`)
    expect(maskStrings(`<p>Don't</p>\nconst s = 'k'`)).toBe(`<p>Don't</p>\nconst s = ' '`)
  })
  it('an apostrophe in JSX text does not stop a later comment being masked', () => {
    const src = `const a = <p>Don't</p>\nconst b = 1 // Date.now() mentioned`
    expect(maskComments(src)).not.toContain('Date.now()')
  })
})

describe('nested generic type arguments on a hook', () => {
  it('R1 and R3 see through useState<Map<string, number>>(…)', () => {
    expect(r1Forms(CLIENT + `const [m] = useState<Map<string, number>>(Date.now())`)).toEqual(['Date.now()'])
    const src = `'use client'\nfunction P() {\n  const today = todayPHT()\n  const [v] = useState<Record<string, string>>({ [today]: 'x' })\n}`
    expect(r3(src)).toHaveLength(1)
  })
})

describe('apostrophes in JSX text (PR 7 extra 7)', () => {
  const src = "'use client'\nexport function A() {\n  return <p>Don't {Date.now()} won't</p>\n}\n"
  it('maskStrings keeps a clock read between two JSX apostrophes', () => {
    expect(maskStrings(maskComments(src))).toContain('Date.now()')
  })
  it('isQuoteOpener: glued to a word is not an opener; after = or ( or a keyword it is', () => {
    const t = "Don't x = 'a' f('b') return'c'"
    expect(isQuoteOpener(t, t.indexOf("'"))).toBe(false)
    expect(isQuoteOpener(t, t.indexOf("'a"))).toBe(true)
    expect(isQuoteOpener(t, t.indexOf("'b"))).toBe(true)
    expect(isQuoteOpener(t, t.indexOf("'c"))).toBe(true)
    for (const kw of ["from", "import", "default", "extends"]) {
      const g = `${kw}'m'`
      expect(isQuoteOpener(g, g.indexOf("'"))).toBe(true)
    }
  })
  it('a real string literal is still masked', () => {
    expect(maskStrings("const s = 'Date.now()'")).not.toContain('Date.now()')
  })
  it('R2b still flags a clock fallback sitting between two JSX apostrophes', () => {
    const jsx = "'use client'\nexport function A({ opts }) {\n  return <p>Don't {opts.now ?? Date.now()} won't</p>\n}\n"
    expect(r2b(jsx)).toEqual([expect.objectContaining({ line: 3, op: '??' })])
  })
})

describe('R2b — a TERNARY clock fallback is flagged like ?? and ||', () => {
  it('flags `x != null ? x : clock`, `x === undefined ? clock : x` and `x ? x : clock`', () => {
    expect(r2b(`const t = opts.now != null ? opts.now : Date.now()`)).toEqual([
      expect.objectContaining({ line: 1, op: '?:', clockForm: 'Date.now()' }),
    ])
    expect(r2b(`const t = now === undefined ? Date.now() : now`)).toHaveLength(1)
    expect(r2b(`const t = x ? x : Date.now()`)).toHaveLength(1)
    expect(r2b(`const t = typeof opts.now === 'number' ? opts.now : Date.now()`)).toHaveLength(1)
    expect(r2b(`const t = Number.isFinite(opts.now) ? opts.now : Date.now()`)).toHaveLength(1)
    expect(r2b(`const d = args.at == null ? new Date() : args.at`)).toHaveLength(1)
    expect(r2b(`const d = args.today ? args.today : todayPHT()`)).toHaveLength(1)
  })
  it('flags a ternary wrapped over several lines, reporting the clock line', () => {
    const src = `const t = opts.now != null\n  ? opts.now\n  : Date.now()`
    expect(r2b(src)).toEqual([expect.objectContaining({ line: 3 })])
    const src2 = `return opts.now === undefined\n  ? Date.now()\n  : opts.now`
    expect(r2b(src2)).toEqual([expect.objectContaining({ line: 2 })])
  })
  it('flags a ternary nested inside a call or after other code on the line', () => {
    expect(r2b(`f(a, opts.now != null ? opts.now : Date.now(), b)`)).toHaveLength(1)
    expect(r2b(`const label = ok && fmt(x ? x : Date.now())`)).toHaveLength(1)
  })
  it('does not flag a ternary whose other branch is not the tested value', () => {
    expect(r2b(`const t = isLive ? Date.now() : frozenAt`)).toHaveLength(0)
    expect(r2b(`const t = cond ? 0 : Date.now()`)).toHaveLength(0)
    expect(r2b(`const t = cond ? 'a' : Date.now()`)).toHaveLength(0)
    // a filename suffix built FROM the tested value is not that value falling back
    expect(r2b('const s = dateFrom ? `from_${dateFrom}` : dateTo ? `until_${dateTo}` : todayPHT()')).toHaveLength(0)
    expect(r2b('const s = a\n  ? `${a}_x`\n  : todayPHT()')).toHaveLength(0)
    // …but a branch that merely MENTIONS the tested path (not a literal) is still a fallback
    expect(r2b("const s = dateFrom ? base + '_' + dateFrom : todayPHT()")).toEqual([expect.objectContaining({ op: '?:' })])
    expect(r2b('const s = dateFrom ? fmt(dateFrom) : todayPHT()')).toHaveLength(1)
    expect(r2b(`const t = items.length > 0 ? items[0] : Date.now() > b`)).toHaveLength(0)
  })
  it('does not flag a clock read that is neither branch head, nor a comparison', () => {
    expect(r2b(`const t = x ? x : fmt(Date.now())`)).toHaveLength(0)
    expect(r2b(`const stale = x ? x : Date.now() - t > ttl`)).toHaveLength(0)
  })
  it('honours the opt-out and ignores comments/strings', () => {
    expect(r2b(`const t = x ? x : Date.now() // clock-render-ok: cron only`)).toHaveLength(0)
    expect(r2b(`// clock-render-ok: cron only\nconst t = x ? x : Date.now()`)).toHaveLength(0)
    expect(r2b(`// const t = x ? x : Date.now()`)).toHaveLength(0)
    expect(r2b(`const m = 'x ? x : Date.now()'`)).toHaveLength(0)
  })
  it('keeps `?.` and `??` out of the ternary scan', () => {
    expect(r2b(`const t = a?.b ?? Date.now()`)).toEqual([expect.objectContaining({ op: '??' })])
    expect(r2b(`const t = a?.b`)).toHaveLength(0)
  })
})

describe('JSX-text quotes that are not glued to a word (maskStrings / isQuoteOpener)', () => {
  const opens = (t: string, needle: string) => isQuoteOpener(t, t.indexOf(needle))
  it('a quote right after } ) ] > is JSX text, not an opener', () => {
    // each line carries a SECOND apostrophe, so closesOnLine alone would call the first one an opener
    expect(opens(`<p>{who}'s shift, {b}'s</p>`, `'s`)).toBe(false)
    expect(opens(`<p>{fmt(who)}'s shift, {b}'s</p>`, `'s`)).toBe(false)
    expect(opens(`<b>Guard</b>'s shift, {b}'s</p>`, `'s`)).toBe(false)
    expect(opens(`<p>{who} 's shift, {b}'s</p>`, `'s`)).toBe(false)
    expect(opens(`<p>{list[0]}'s shift, {b}'s</p>`, `'s`)).toBe(false)
  })
  it('keywords still open a string, glued or spaced', () => {
    expect(opens(`return 'x'`, `'x`)).toBe(true)
    expect(opens(`return'x'`, `'x`)).toBe(true)
    expect(opens(`import x from 'y'`, `'y`)).toBe(true)
    expect(opens(`case 'k':`, `'k`)).toBe(true)
    expect(opens(`const t = x as 'a' | 'b'`, `'a`)).toBe(true)
  })
  it('every real string-opening position stays an opener', () => {
    for (const [t, needle] of [
      [`const s = 'a'`, `'a`], [`f('a')`, `'a`], [`f(x, 'a')`, `'a`], [`[ 'a' ]`, `'a`], [`{ k: 'a' }`, `'a`],
      [`c ? 'a' : 'b'`, `'a`], [`c ? 'a' : 'b'`, `'b`], [`x => 'a'`, `'a`], [`x=>'a'`, `'a`], [`a || 'a'`, `'a`],
      [`a ?? "a"`, `"a`], [`a + 'a'`, `'a`], [`!== 'a'`, `'a`], [`<A b='c' />`, `'c`], [`<A b="c" />`, `"c`],
      [`'a'.length`, `'a`], [`  'a',`, `'a`], [`({ 'a': 1 })`, `'a`],
    ] as const) {
      expect(`${t} ${opens(t, needle)}`).toBe(`${t} true`)
    }
  })
  it('R2b still sees a fallback between two }\'s apostrophes (was masked as one string)', () => {
    const jsx = `'use client'\nexport function A({ opts, who, other }) {\n  return <p>{who}'s shift {opts.now ?? Date.now()} {other}'s</p>\n}\n`
    expect(r2b(jsx)).toEqual([expect.objectContaining({ line: 3, op: '??' })])
  })
  it('a violation on the line AFTER a JSX apostrophe is still caught', () => {
    const src = `'use client'\nexport function A({ opts, who }) {\n  const el = <p>Guard's {who}'s shift</p>\n  const t = opts.now ?? Date.now()\n  return el\n}\n`
    expect(r2b(src)).toEqual([expect.objectContaining({ line: 4 })])
  })
  it('a quote-looking apostrophe does not UNMASK a later string (no false hit)', () => {
    // pre-fix: the `'` after `}` paired with the one opening `'opts…'`, leaving its contents as code
    const src = `'use client'\nexport const a = <p>{who}'s</p>; export const s = 'opts.now ?? Date.now()'\n`
    expect(r2b(src)).toHaveLength(0)
    expect(maskStrings(maskComments(src))).not.toContain('Date.now()')
    const src2 = `'use client'\nexport const a = <p>{who}'s</p>; export const b = "x ?? new Date()"\n`
    expect(r2b(src2)).toHaveLength(0)
  })
  it('real strings next to JSX text are still masked', () => {
    expect(maskStrings(`<p title='a ?? Date.now()'>x</p>`)).not.toContain('Date.now()')
    expect(maskStrings(`const s = cond ? 'a ?? Date.now()' : "b"`)).not.toContain('Date.now()')
  })
  it('maskComments is not derailed either: a // comment after JSX text is masked', () => {
    expect(maskComments(`<p>{who}'s</p> // Date.now() mention\nconst x = 'y'`)).not.toContain('Date.now()')
  })
})
