import { describe, it, expect } from 'vitest'
import {
  computeRenderGraph,
  findRenderGraphViolations,
  findRenderPathTodayReads,
  findRequestNowReads,
  isRenderPathExempt,
  isRequestNowTarget,
} from '../lib/request-now-matchers.mjs'

const reads = (src: string) => findRequestNowReads(src).map((v) => v.call)

describe('request-now matchers — which files', () => {
  it('targets server page.tsx / layout.tsx under app/', () => {
    expect(isRequestNowTarget('app/dashboard/layout.tsx')).toBe(true)
    expect(isRequestNowTarget('app/dashboard/admin/reports/post-inspections/page.tsx')).toBe(true)
    expect(isRequestNowTarget('app/layout.tsx')).toBe(true)
    expect(isRequestNowTarget('app/(auth)/login/page.ts')).toBe(true)
  })
  it('skips everything else', () => {
    expect(isRequestNowTarget('app/dashboard/admin/reports/actions.ts')).toBe(false)
    expect(isRequestNowTarget('app/api/cron/x/route.ts')).toBe(false)
    expect(isRequestNowTarget('app/dashboard/loading.tsx')).toBe(false)
    expect(isRequestNowTarget('app/dashboard/MyPageClient.tsx')).toBe(false)
    expect(isRequestNowTarget('components/page.tsx')).toBe(false)
    expect(isRequestNowTarget('lib/page.tsx')).toBe(false)
    expect(isRequestNowTarget('app/dashboard/__tests__/page.tsx')).toBe(false)
  })
})

describe('request-now matchers — which reads', () => {
  it('flags each zero-arg clock read, one finding per call', () => {
    expect(reads(`const n = Date.now()`)).toEqual(['Date.now()'])
    expect(reads(`const d = new Date()`)).toEqual(['new Date()'])
    expect(reads(`const d = new Date( )`)).toEqual(['new Date()'])
    expect(reads(`const t = todayPHT()`)).toEqual(['todayPHT()'])
    expect(reads(`const a = Date.now(); const b = todayPHT()`)).toEqual(['Date.now()', 'todayPHT()'])
  })
  it('flags spacing variants and a globalThis-qualified Date (review finding)', () => {
    expect(reads(`const n = Date.now ()`)).toEqual(['Date.now()'])
    expect(reads(`const d = new Date ()`)).toEqual(['new Date()'])
    expect(reads(`const t = todayPHT ()`)).toEqual(['todayPHT()'])
    expect(reads(`const n = globalThis.Date.now()`)).toEqual(['Date.now()'])
    expect(reads(`const d = new globalThis.Date()`)).toEqual(['new Date()'])
  })
  it('counts new Date(Date.now()) once, as the Date.now() inside it', () => {
    expect(reads(`const d = new Date(Date.now())`)).toEqual(['Date.now()'])
  })
  it('reports the 1-based line and the trimmed text', () => {
    expect(findRequestNowReads(`const a = 1\n  const n = Date.now()`)).toEqual([
      { line: 2, call: 'Date.now()', text: 'const n = Date.now()' },
    ])
  })
  it('does NOT flag a Date built from a value, or the request helpers', () => {
    expect(reads(`const d = new Date(row.created_at)`)).toEqual([])
    expect(reads(`const d = new Date(getRequestNow())`)).toEqual([])
    expect(reads(`const n = getRequestNow()`)).toEqual([])
    expect(reads(`const t = getRequestTodayPHT()`)).toEqual([])
    expect(reads(`const t = addDaysPHT(today, -7)`)).toEqual([])
  })
  it('does NOT flag a lookalike identifier', () => {
    expect(reads(`const t = myTodayPHT()`)).toEqual([])
    expect(reads(`const t = x.todayPHT()`)).toEqual([])
    expect(reads(`const d = new DateRange()`)).toEqual([])
    expect(reads(`const n = MyDate.now()`)).toEqual([])
  })
  it('ignores mentions in comments and strings', () => {
    expect(reads(`// was Date.now() here`)).toEqual([])
    expect(reads(`/* new Date() */ const x = 1`)).toEqual([])
    expect(reads(`const s = 'call todayPHT() once'`)).toEqual([])
    expect(reads(`const n = 1 // Date.now()`)).toEqual([])
  })
  it('sees a read inside a template interpolation', () => {
    expect(reads('const s = `as of ${Date.now()}`')).toEqual(['Date.now()'])
  })
  it('skips a use client file entirely', () => {
    expect(reads(`'use client'\nconst n = Date.now()`)).toEqual([])
    expect(reads(`"use client";\nconst t = todayPHT()`)).toEqual([])
  })
  it('skips a use client file whose directive is after a 9-line // header', () => {
    const header = Array.from({ length: 9 }, (_, n) => `// header line ${n}`).join('\n')
    expect(reads(`${header}\n'use client'\nconst n = Date.now()`)).toEqual([])
  })
  it('honours an opt-out with a reason, on the line or the comment line above', () => {
    expect(reads(`const n = Date.now() // request-now-ok: cache key, not a displayed time`)).toEqual([])
    expect(reads(`// request-now-ok: measuring render duration\nconst n = Date.now()`)).toEqual([])
  })
  it('an opt-out with no reason, or not directly above, does not count', () => {
    expect(reads(`const n = Date.now() // request-now-ok:`)).toEqual(['Date.now()'])
    expect(reads(`// request-now-ok:\nconst n = Date.now()`)).toEqual(['Date.now()'])
    expect(reads(`// request-now-ok: why\nconst a = 1\nconst n = Date.now()`)).toEqual(['Date.now()'])
    // A marker trailing a CODE line covers that line only, never the next one.
    expect(reads(`const a = Date.now() // request-now-ok: duration\nconst n = Date.now()`)).toEqual(['Date.now()'])
  })
})

// ---------------------------------------------------------------------------
// Render-graph rule: a module a server page reaches may not call todayPHT()
// either (the page-only rule above left ~100 loaders free to disagree with
// the page across PHT midnight).
// ---------------------------------------------------------------------------

const PAGE = `import { loadThing } from '@/lib/thing/load'\nexport default async function Page() { return loadThing() }\n`
const LOADER = `export async function loadThing() {\n  const today = todayPHT()\n  return today\n}\n`

const violations = (files: Record<string, string>) =>
  findRenderGraphViolations(files).map((v: { file: string; line: number; call: string }) => `${v.file}:${v.line}`)

describe('request-now render graph — which modules are in it', () => {
  it('contains a server page and the modules it imports, transitively', () => {
    const g = computeRenderGraph({
      'app/a/page.tsx': `import { x } from '@/lib/x'`,
      'lib/x.ts': `import { y } from './y'`,
      'lib/y.ts': 'export const y = 1',
      'lib/unrelated.ts': 'export const z = 1',
    })
    expect([...g].sort()).toEqual(['app/a/page.tsx', 'lib/x.ts', 'lib/y.ts'])
  })
  it('roots at layout / loading / template / default / not-found too', () => {
    for (const name of ['layout', 'loading', 'template', 'default', 'not-found']) {
      const g = computeRenderGraph({ [`app/${name}.tsx`]: `import '@/lib/x'`, 'lib/x.ts': 'export const x = 1' })
      expect(g.has('lib/x.ts')).toBe(true)
    }
  })
  it('does not root at a use client page, or follow a use client file', () => {
    expect(computeRenderGraph({ 'app/a/page.tsx': `'use client'\nimport '@/lib/x'`, 'lib/x.ts': '' }).has('lib/x.ts')).toBe(false)
    const g = computeRenderGraph({
      'app/a/page.tsx': `import { C } from '@/components/C'`,
      'components/C.tsx': `'use client'\nimport { x } from '@/lib/x'`,
      'lib/x.ts': 'export const x = 1',
    })
    expect(g.has('components/C.tsx')).toBe(false)
    expect(g.has('lib/x.ts')).toBe(false)
  })
  // A server component can AWAIT a 'use server' export directly (the
  // lib/dashboard/actions/* card loaders): that body runs in the render, so the
  // walk follows the file. Only a 'use client' importer turns it into an RPC stub.
  it('follows a use server file a server module imports (its exports can run in the render)', () => {
    const g = computeRenderGraph({
      'app/a/page.tsx': `import { load } from './actions'`,
      'app/a/actions.ts': `'use server'\nimport { x } from '@/lib/x'`,
      'lib/x.ts': 'export const x = 1',
    })
    expect(g.has('app/a/actions.ts')).toBe(true)
    expect(g.has('lib/x.ts')).toBe(true)
  })
  it('does not root at a use server file, or reach one only a use client file imports', () => {
    const g = computeRenderGraph({
      'app/a/page.tsx': `import { C } from '@/components/C'`,
      'components/C.tsx': `'use client'\nimport { act } from '@/app/a/actions'`,
      'app/a/actions.ts': `'use server'\nimport '@/lib/x'`,
      'lib/x.ts': '',
    })
    expect(g.has('app/a/actions.ts')).toBe(false)
    expect(g.has('lib/x.ts')).toBe(false)
  })
  it('ignores a type-only import (no runtime edge)', () => {
    const g = computeRenderGraph({ 'app/a/page.tsx': `import type { T } from '@/lib/x'`, 'lib/x.ts': '' })
    expect(g.has('lib/x.ts')).toBe(false)
  })
  it('a module also reached through a use client file is still in the graph via the server path', () => {
    const g = computeRenderGraph({
      'app/a/page.tsx': `import '@/lib/x'\nimport '@/components/C'`,
      'components/C.tsx': `'use client'\nimport '@/lib/x'`,
      'lib/x.ts': '',
    })
    expect(g.has('lib/x.ts')).toBe(true)
  })
})

describe('request-now render graph — which reads', () => {
  it('flags todayPHT() in a loader a server page imports', () => {
    expect(violations({ 'app/a/page.tsx': PAGE, 'lib/thing/load.ts': LOADER })).toEqual(['lib/thing/load.ts:2'])
  })
  it('flags a deeper hop and reports call and text', () => {
    const v = findRenderGraphViolations({
      'app/a/page.tsx': `import '@/lib/a'`,
      'lib/a.ts': `import '@/lib/b'`,
      'lib/b.ts': `const t = todayPHT()`,
    })
    expect(v).toEqual([{ file: 'lib/b.ts', line: 1, call: 'todayPHT()', text: 'const t = todayPHT()' }])
  })
  it('does NOT flag the same loader when only a use client file reaches it', () => {
    expect(
      violations({
        'app/a/page.tsx': `import { C } from '@/components/C'`,
        'components/C.tsx': `'use client'\nimport { loadThing } from '@/lib/thing/load'`,
        'lib/thing/load.ts': LOADER,
      }),
    ).toEqual([])
  })
  it('flags a server card awaiting a use server loader that reads todayPHT() itself', () => {
    // components/dashboard/cards/UirsOpenCard.tsx -> lib/dashboard/actions/uirs-open.ts
    expect(
      violations({
        'app/a/page.tsx': `import { Card } from '@/components/Card'`,
        'components/Card.tsx': `import { getData } from '@/lib/dashboard/actions/data'`,
        'lib/dashboard/actions/data.ts': `'use server'\nexport async function getData() {\n  const today = todayPHT()\n}`,
      }),
    ).toEqual(['lib/dashboard/actions/data.ts:3'])
  })
  it('flags a loader reached only through a use server file', () => {
    expect(
      violations({
        'app/a/page.tsx': `import { act } from './actions'`,
        'app/a/actions.ts': `'use server'\nimport { loadThing } from '@/lib/thing/load'`,
        'lib/thing/load.ts': LOADER,
      }),
    ).toEqual(['lib/thing/load.ts:2'])
  })
  it('does NOT flag a module no server page reaches', () => {
    expect(violations({ 'lib/thing/load.ts': LOADER })).toEqual([])
  })
  it('honours the request-now-ok opt-out, on the line or the comment above', () => {
    const page = { 'app/a/page.tsx': PAGE }
    const same = `export const f = () => todayPHT() // request-now-ok: log label, not a compared day`
    const above = `// request-now-ok: log label, not a compared day\nexport const f = () => todayPHT()`
    expect(violations({ ...page, 'lib/thing/load.ts': same })).toEqual([])
    expect(violations({ ...page, 'lib/thing/load.ts': above })).toEqual([])
    expect(violations({ ...page, 'lib/thing/load.ts': `export const f = () => todayPHT() // request-now-ok:` })).toEqual(['lib/thing/load.ts:1'])
  })
  it('does NOT flag todayPHT(arg), the request helper, or a lookalike', () => {
    for (const src of [`const t = todayPHT(now)`, `const t = getRequestTodayPHT()`, `const t = x.todayPHT()`, `const t = myTodayPHT()`]) {
      expect(violations({ 'app/a/page.tsx': PAGE, 'lib/thing/load.ts': src })).toEqual([])
    }
  })
  it('does NOT flag Date.now() / new Date() in a loader (TTLs, durations, write timestamps)', () => {
    expect(violations({ 'app/a/page.tsx': PAGE, 'lib/thing/load.ts': `const a = Date.now(); const d = new Date()` })).toEqual([])
  })
  it('does NOT flag a commented-out or stringified todayPHT()', () => {
    const src = `// was todayPHT()\n/* todayPHT() */\nconst s = 'todayPHT()'\nconst t = \`todayPHT()\``
    expect(violations({ 'app/a/page.tsx': PAGE, 'lib/thing/load.ts': src })).toEqual([])
  })
  it('sees a todayPHT() inside a template interpolation', () => {
    expect(violations({ 'app/a/page.tsx': PAGE, 'lib/thing/load.ts': 'const s = `d ${todayPHT()}`' })).toEqual(['lib/thing/load.ts:1'])
  })
  it('leaves page/layout files to the stricter page rule (no double report)', () => {
    expect(violations({ 'app/a/page.tsx': `const t = todayPHT()` })).toEqual([])
  })
  it('flags a non-page route segment file (loading.tsx) that reads todayPHT()', () => {
    expect(violations({ 'app/a/loading.tsx': `const t = todayPHT()` })).toEqual(['app/a/loading.tsx:1'])
  })
  it('exempts the clock modules themselves and tests', () => {
    const page = { 'app/a/page.tsx': `import '@/lib/datetime/pht'\nimport '@/lib/datetime/request-now'\nimport '@/lib/thing/__tests__/x'\nimport '@/lib/thing/y.test'` }
    expect(
      violations({
        ...page,
        'lib/datetime/pht.ts': `export const todayPHT = () => todayPHT()`,
        'lib/datetime/request-now.ts': `const t = todayPHT()`,
        'lib/thing/__tests__/x.ts': `const t = todayPHT()`,
        'lib/thing/y.test.ts': `const t = todayPHT()`,
      }),
    ).toEqual([])
  })
  it('isRenderPathExempt matches only those files', () => {
    expect(isRenderPathExempt('lib/datetime/pht.ts')).toBe(true)
    expect(isRenderPathExempt('lib/datetime/request-now.ts')).toBe(true)
    expect(isRenderPathExempt('lib/x/__tests__/a.ts')).toBe(true)
    expect(isRenderPathExempt('lib/x/a.test.tsx')).toBe(true)
    expect(isRenderPathExempt('lib/datetime/phase.ts')).toBe(false)
    expect(isRenderPathExempt('lib/x/load.ts')).toBe(false)
  })
  it('findRenderPathTodayReads reads one source: line, call, text', () => {
    expect(findRenderPathTodayReads(`const a = 1\n  const t = todayPHT()`)).toEqual([{ line: 2, call: 'todayPHT()', text: 'const t = todayPHT()' }])
  })
})

describe('request-now — an aliased / namespaced todayPHT import is still a read', () => {
  const IMP = `import { todayPHT as today } from '@/lib/datetime/pht'\n`
  it('flags a zero-arg call through an `as` alias in a page/layout', () => {
    expect(reads(IMP + `const d = today()`)).toEqual(['todayPHT()'])
    expect(reads(`import { addDaysPHT, todayPHT as t } from '@/lib/datetime/pht'\nconst d = addDaysPHT(t(), 1)`)).toEqual(['todayPHT()'])
    expect(reads(`import {\n  addDaysPHT,\n  todayPHT as nowDay,\n} from '@/lib/datetime/pht'\nconst d = nowDay( )`)).toEqual(['todayPHT()'])
    expect(reads(`import type { Foo } from 'x'\nimport { todayPHT as today } from "../../lib/datetime/pht"\ntoday()`)).toEqual(['todayPHT()'])
  })
  it('flags a namespace call `pht.todayPHT()`', () => {
    expect(reads(`import * as pht from '@/lib/datetime/pht'\nconst d = pht.todayPHT()`)).toEqual(['todayPHT()'])
    expect(reads(`import * as pht from '@/lib/datetime/pht'\nconst d = pht . todayPHT ( )`)).toEqual(['todayPHT()'])
  })
  it('flags the alias in a render-graph module too', () => {
    expect(findRenderPathTodayReads(IMP + `export const x = () => today()`)).toEqual([
      expect.objectContaining({ line: 2, call: 'todayPHT()' }),
    ])
    expect(findRenderPathTodayReads(`import * as pht from '@/lib/datetime/pht'\nexport const x = pht.todayPHT()`)).toHaveLength(1)
    const g = findRenderGraphViolations({
      'app/a/page.tsx': `import { load } from '@/lib/a/load'\nexport default async function P() { await load() }`,
      'lib/a/load.ts': IMP + `export const load = async () => today()`,
    })
    expect(g).toEqual([expect.objectContaining({ file: 'lib/a/load.ts', line: 2 })])
  })
  it('does not flag an alias CALLED with an argument, or an unrelated same-named function', () => {
    expect(reads(IMP + `const d = today(x)`)).toEqual([])
    expect(reads(`import { today } from '@/lib/other'\nconst d = today()`)).toEqual([])
    expect(reads(`import * as pht from '@/lib/datetime/pht'\nconst d = pht.addDaysPHT(x, 1)`)).toEqual([])
    expect(reads(`import * as other from '@/lib/other'\nconst d = other.todayPHT()`)).toEqual([])
    expect(reads(IMP + `const d = obj.today()`)).toEqual([])
  })
  it('honours the opt-out and ignores a mention in a comment or string', () => {
    expect(reads(IMP + `const d = today() // request-now-ok: log stamp only`)).toEqual([])
    expect(reads(IMP + `// const d = today()\nconst m = 'today()'`)).toEqual([])
  })
  it('the alias does not leak across modules', () => {
    expect(reads(`const d = today()`)).toEqual([])
  })
  it('a client file stays exempt', () => {
    expect(reads(`'use client'\n` + IMP + `const d = today()`)).toEqual([])
  })
})
