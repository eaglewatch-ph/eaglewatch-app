import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// Static guard (plan E2): every allowance surface reaches the formula through pool-scope.ts. Like every grep-grade guard it
// can go blind and still read "clean", so each matcher below has a POSITIVE CONTROL: a fixture that MUST be flagged (aliased
// import, comment-only mention, double-quoted / template table names). A matcher that stops seeing a spelling fails here.

/** Blank // and block comments (string-aware: a `//` inside a quoted string or template is code). Keeps string contents. */
function stripComments(src: string): string {
  let out = ''
  let i = 0
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue }
    if (c === '/' && n === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue }
    if (c === '"' || c === "'" || c === '`') {
      const q = c
      out += c; i++
      while (i < src.length && src[i] !== q) { if (src[i] === '\\') { out += src[i]; i++ } out += src[i] ?? ''; i++ }
      out += q; i++
      continue
    }
    out += c; i++
  }
  return out
}

/** Every module specifier the source imports/re-exports/dynamically imports (comments stripped first). */
function importSpecifiers(src: string): string[] {
  const code = stripComments(src)
  const out: string[] = []
  for (const m of code.matchAll(/(?:\bimport|\bexport)\b[^'"`;]*?\bfrom\s*(['"])([^'"]+)\1/g)) out.push(m[2])
  for (const m of code.matchAll(/\bimport\s*(['"])([^'"]+)\1/g)) out.push(m[2])
  for (const m of code.matchAll(/\bimport\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g)) out.push(m[2])
  return out
}
const importsPoolScope = (src: string): boolean => importSpecifiers(src).some((s) => /(^|\/)pool-scope(-loader)?$/.test(s))
const importsComputePure = (src: string): boolean => importSpecifiers(src).some((s) => /(^|\/)compute-pure$/.test(s))
/** ANY use of the headcount helper in code: a call (with or without whitespace before the paren), an aliased import, a re-export. */
const usesAuthorizedGds = (src: string): boolean => /\bauthorizedGdsForDate\b/.test(stripComments(src))
/** `.from('idof_entries')` / `.from("...")` / `.from(`...`)` (optional whitespace) on the two whole-table scope sources. */
const unpagedScopeReads = (src: string): string[] =>
  [...stripComments(src).matchAll(/\.from\(\s*(['"`])(idof_entries|detachment_supervisor_allowance)\1\s*\)/g)].map((m) => m[2])

const root = process.cwd()
const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(join(root, dir))) {
    const rel = join(dir, name)
    if (statSync(join(root, rel)).isDirectory()) { if (name !== 'node_modules' && name !== '.next') walk(rel, out) }
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\./.test(name) && !rel.includes('__tests__')) out.push(rel)
  }
  return out
}
const SURFACES = [
  'lib/allowance/compute.ts', 'lib/allowance/review.ts', 'lib/allowance/cross-detachment.ts', 'lib/promotion-order/format.ts',
  'app/dashboard/admin/human-resources/supervisors/page.tsx',
  'lib/allowance/launchpad-count.ts', 'lib/allowance/tier-crossing-orchestrator.ts',
]
// The orchestrator and compute.ts reach pool-scope through compute.ts / pool-scope-loader respectively; the orchestrator
// has no formula or headcount of its own, so it is held to "no compute-pure, no headcount helper" and to importing ./compute.
const REACHES_POOL_SCOPE_DIRECTLY = SURFACES.filter((s) => s !== 'lib/allowance/tier-crossing-orchestrator.ts')

describe('matchers see what they must (positive controls)', () => {
  it('a comment-only mention of pool-scope is NOT an import; a real import in any form is', () => {
    expect(importsPoolScope("// uses pool-scope\n/* ./pool-scope-loader */\nconst x = 1")).toBe(false)
    expect(importsPoolScope("import { a } from './pool-scope'")).toBe(true)
    expect(importsPoolScope('import type { A } from "@/lib/allowance/pool-scope-loader"')).toBe(true)
    expect(importsPoolScope("import {\n  a,\n  b,\n} from '@/lib/allowance/pool-scope'")).toBe(true)
    expect(importsPoolScope("const m = await import('./pool-scope')")).toBe(true)
  })
  it('an aliased compute-pure import is flagged; a comment mention is not', () => {
    expect(importsComputePure("import { computeAllowanceRow as f } from './compute-pure'")).toBe(true)
    expect(importsComputePure("import { computeAllowanceRow as f } from '@/lib/allowance/compute-pure'")).toBe(true)
    expect(importsComputePure('export { computeAllowanceRow } from "./compute-pure"')).toBe(true)
    expect(importsComputePure("// formula lives in compute-pure.ts\nconst a = 'compute-pure'")).toBe(false)
  })
  it('the headcount helper is flagged however it is spelled; a comment mention is not', () => {
    expect(usesAuthorizedGds("import { authorizedGdsForDate as g } from 'x'\ng (a, b)")).toBe(true)
    expect(usesAuthorizedGds('const n = authorizedGdsForDate (idofs, d, "day")')).toBe(true)
    expect(usesAuthorizedGds('const n = authorizedGdsForDate(idofs, d, "day")')).toBe(true)
    expect(usesAuthorizedGds('// authorizedGdsForDate( is forbidden here\n/* authorizedGdsForDate */')).toBe(false)
  })
  it('an unpaged scope read is flagged with single, double and template quotes; a comment or a string value is not', () => {
    expect(unpagedScopeReads("sb.from('idof_entries').select('*')")).toEqual(['idof_entries'])
    expect(unpagedScopeReads('sb.from("detachment_supervisor_allowance").select("*")')).toEqual(['detachment_supervisor_allowance'])
    expect(unpagedScopeReads('sb.from(`idof_entries`).select(`*`)')).toEqual(['idof_entries'])
    expect(unpagedScopeReads("sb.from( 'idof_entries' )")).toEqual(['idof_entries'])
    expect(unpagedScopeReads("// from('idof_entries')\nsb.from('detachments')")).toEqual([])
  })
  it('stripComments keeps a // inside a string (code) and blanks a real comment', () => {
    expect(stripComments("const u = 'http://x'; // gone")).toBe("const u = 'http://x'; ")
  })
})

describe('one path to the allowance formula (plan E2)', () => {
  const ALL = ['app', 'lib', 'components', 'hooks', 'scripts', 'types'].flatMap((d) => walk(d))
  it('the walk really covers the tree (anti-blindness floor)', () => {
    expect(ALL.length).toBeGreaterThan(1500)
    expect(ALL).toContain('lib/allowance/pool-scope.ts')
    expect(ALL).toContain('hooks/use-rate-limit-toast.ts')
  })
  it('only pool-scope.ts (and compute-pure.ts itself) may import compute-pure or call computeAllowanceRow', () => {
    const importers = ALL.filter((f) => importsComputePure(readFileSync(join(root, f), 'utf8')))
    expect(importers).toEqual(['lib/allowance/pool-scope.ts'])
    const callers = ALL.filter((f) => /\bcomputeAllowanceRow\b/.test(stripComments(readFileSync(join(root, f), 'utf8'))))
    expect(callers.sort()).toEqual(['lib/allowance/compute-pure.ts', 'lib/allowance/pool-scope.ts'])
  })
  it.each(REACHES_POOL_SCOPE_DIRECTLY)('%s imports pool-scope / pool-scope-loader (a real import, not a comment)', (rel) => {
    expect(importsPoolScope(readFileSync(join(root, rel), 'utf8'))).toBe(true)
  })
  it('the tier-crossing orchestrator goes through compute.ts (computeAllowanceForWrite), not around it', () => {
    expect(importSpecifiers(readFileSync(join(root, 'lib/allowance/tier-crossing-orchestrator.ts'), 'utf8'))).toContain('./compute')
  })
  it.each(SURFACES)('%s derives no headcount of its own', (rel) => {
    expect(usesAuthorizedGds(readFileSync(join(root, rel), 'utf8'))).toBe(false)
  })
  it.each(['lib/allowance/review.ts', 'app/dashboard/admin/human-resources/supervisors/page.tsx'])('%s has no unpaged whole-table scope read (E-R2)', (rel) => {
    expect(unpagedScopeReads(readFileSync(join(root, rel), 'utf8'))).toEqual([])
  })
})
