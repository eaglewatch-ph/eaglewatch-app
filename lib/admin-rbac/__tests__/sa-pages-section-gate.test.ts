import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { sectionKeyForPath } from '../sections'

// Every page under /dashboard/reports/securityassistant must call
// requireSectionViewPage('<the key sectionKeyForPath gives its route>') as the FIRST statement
// of its default export — before it awaits searchParams, reads anything or does any other work.
// Before 2026-10-06 none of them did (the CI and UIR stats pages did it by hand), so an admin whose classification lacks the section could open
// any SA list by URL. A new page fails here until it is gated.
const APP = join(process.cwd(), 'app')
const ROOT = join(APP, 'dashboard/reports/securityassistant')

function pages(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return pages(p)
    return name === 'page.tsx' ? [p] : []
  })
}
/** URL route of a page file: drop `app`, route groups `(x)`, and the file name. */
function routeOf(file: string): string {
  const segs = relative(APP, file).split(sep).filter((s) => !/^\(.*\)$/.test(s))
  segs.pop()
  return '/' + segs.join('/')
}

/**
 * The text right after the opening brace of the default export's body. Skips the parameter list by
 * paren depth (it may hold `{}`, `<>` and nested calls). Assumes NO return-type annotation on the
 * default export (none of the pages has one): `): Promise<{ … }> {` would put the first `{` inside
 * the type. If one is ever added the ratchet goes RED (never blind): see the return-type case below.
 */
function bodyStart(src: string): string {
  const i = src.indexOf('export default')
  if (i < 0) return ''
  let depth = 0
  let j = src.indexOf('(', i)
  for (; j >= 0 && j < src.length; j++) {
    if (src[j] === '(') depth++
    else if (src[j] === ')' && --depth === 0) break
  }
  if (j < 0 || j >= src.length) return ''
  const open = src.indexOf('{', j)
  return open < 0 ? '' : src.slice(open + 1)
}
/** Drop leading whitespace and comments. */
const stripLead = (s: string) => s.replace(/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*/, '')
/** True when `await requireSectionViewPage('<key>')` (optionally bound to a const) opens the body. */
function gateIsFirst(src: string, key: string): boolean {
  const first = new RegExp(`^(?:const\\s+\\w+\\s*=\\s*)?await requireSectionViewPage\\('${key}'\\)`)
  return first.test(stripLead(bodyStart(src)))
}

const files = pages(ROOT).sort()

describe('SA pages: section gate', () => {
  it('finds every page (anti-blindness: a broken walk must not pass with zero files)', () => {
    expect(files.length).toBeGreaterThanOrEqual(62)
  })
  for (const file of files) {
    const route = routeOf(file)
    it(`${route} calls requireSectionViewPage with its section key as the first statement`, () => {
      const key = sectionKeyForPath(route)
      expect(key, `no section owns ${route}`).not.toBeNull()
      const src = readFileSync(file, 'utf8')
      expect(gateIsFirst(src, key!), `${route}: requireSectionViewPage('${key}') must be the FIRST statement of the default export`).toBe(true)
    })
  }
})

describe('gateIsFirst (the ratchet\'s own matcher)', () => {
  const page = (body: string, params = '') => `import x from 'y'\n\nexport default async function Page(${params}) {${body}\n}\n`
  const G = "await requireSectionViewPage('reports-sa')"
  it('accepts the gate first, with or without a bound const and leading comments', () => {
    expect(gateIsFirst(page(`\n  ${G}\n  const sb = await createClient()`), 'reports-sa')).toBe(true)
    expect(gateIsFirst(page(`\n  const access = ${G}`), 'reports-sa')).toBe(true)
    expect(gateIsFirst(page(`\n  // gate first\n  /* really */\n  ${G}`), 'reports-sa')).toBe(true)
  })
  it('handles a destructured, generic parameter list with nested parens', () => {
    const params = '{ searchParams }: { searchParams: Promise<{ q?: string }> }, extra = fn(1, (2))'
    expect(gateIsFirst(page(`\n  ${G}`, params), 'reports-sa')).toBe(true)
  })
  it('rejects any statement before the gate: a data read, or just awaiting searchParams', () => {
    expect(gateIsFirst(page(`\n  const supabase = await createClient()\n  ${G}`), 'reports-sa')).toBe(false)
    expect(gateIsFirst(page(`\n  const sp = await searchParams\n  ${G}`), 'reports-sa')).toBe(false)
  })
  it('a return-type annotation on the default export fails closed (red, not silently passing)', () => {
    const src = `export default async function Page(): Promise<{ a: number }> {\n  ${G}\n}`
    expect(gateIsFirst(src, 'reports-sa')).toBe(false)
  })
  it('rejects the wrong key, a missing gate, a gate that is only mentioned in a comment, and no default export', () => {
    expect(gateIsFirst(page(`\n  ${G}`), 'reports-admin')).toBe(false)
    expect(gateIsFirst(page('\n  return null'), 'reports-sa')).toBe(false)
    expect(gateIsFirst(page(`\n  // ${G}\n  return null`), 'reports-sa')).toBe(false)
    expect(gateIsFirst('export const x = 1', 'reports-sa')).toBe(false)
  })
})
