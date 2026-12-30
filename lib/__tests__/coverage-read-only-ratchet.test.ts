// Coverers READ, they never write (owner decision 2026-11-14). The coverage helpers widen READ scope only, so only the files below may
// import them: UIR detail / PDF / queue, the DTR read scope (grids + raw CSV export) and its date-limited DAR context and the sound-off summary read. A write / confirm /
// edit path importing them would let a coverer through; add a file here only after proving it is a read path.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../..')
const ALLOWED = new Set([
  'lib/coverage-windows.ts',
  'lib/coverage-windows-core.ts',
  'lib/uir/read-access.ts',
  'lib/dtr/dmc-scope.ts',
  'lib/dmc/dar-coverage-narrow.ts',
  'lib/dmc/cell-scope.ts', // the gate behind the DTR cell actions (moved out of soundoff-summary-action.ts)
  'app/api/uir/[id]/pdf/route.tsx',
  'app/dashboard/reports/securityassistant/uir/[id]/page.tsx',
  'app/dashboard/reports/securityassistant/uir/_section/QueueSection.tsx',
  // read-only UIR pages (view-only covered sites) and the pure read helper they share (lib/uir/coverage-scope.ts)
  'app/dashboard/reports/securityassistant/uir/_section/ApprovedSection.tsx',
  'app/dashboard/reports/securityassistant/uir/_section/ComplianceSection.tsx',
  'lib/uir/coverage-scope.ts',
  // the guard-day page: a window covering the day opens the covered site's UIRs view-only (the editor renders them read-only)
  'app/dashboard/reports/securityassistant/uir/guards/[guardId]/day/[date]/page.tsx',
  // the Guard UIR History scope (covered sites in the table, counts and CSV): imported only by that page and its GET export route
  'app/dashboard/reports/securityassistant/uir/guards/[guardId]/history/history-query.ts',
  // the missed-days calendars' scope resolver (reads only: by-day RPCs, the clients switch)
  'lib/uir/shortfall-scope.ts',
])
const RE = /from\s+['"]@\/lib\/(coverage-windows|coverage-windows-core|uir\/read-access)['"]/

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next' || e.name.startsWith('.')) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.|__tests__/.test(p)) out.push(p)
  }
  return out
}

describe('coverage helpers are imported by read paths only', () => {
  it('no other non-test file imports them', () => {
    const offenders = [...walk(path.join(ROOT, 'app')), ...walk(path.join(ROOT, 'lib'))]
      .map((f) => path.relative(ROOT, f))
      .filter((f) => !ALLOWED.has(f))
      .filter((f) => RE.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))
    expect(offenders).toEqual([])
  })
  it('the allowlist has no stale entries', () => {
    for (const f of ALLOWED) expect(fs.existsSync(path.join(ROOT, f)), f).toBe(true)
  })
})

// A coverage-widened read keeps a covering viewer to the covered DATES only through session RLS. loadDarContext reads with the SERVICE ROLE, so
// its output must go through narrowDarContextToCoverage (scope.coverageOnly) or a covered-only store would show its whole period (the R1-B1 leak,
// #2175). Any non-test module importing withCoverageRead or loadDarContext must therefore also import narrowDarContextToCoverage, unless listed
// here WITH the reason it genuinely does not need it.
const NARROW_EXEMPT: Record<string, string> = {
  'app/dashboard/supervisors-portal/dmc/page.tsx':
    'loadDarContext over the supervisor\'s own detachments only (targetDetIds): the page never calls withCoverageRead, so there is no coverage-only store to narrow',
  'lib/dtr-actions.ts':
    'confirmCleanDtrEntries drops every row outside getSaActionableDetachmentIds (own + head stores, never coverage) before loadDarContext runs, and returns counts only',
}
const IMPORT_RE = /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"][^'"]+['"]/g

/** The names a module imports (named imports only). */
function importedNames(src: string): Set<string> {
  const names = new Set<string>()
  for (const m of src.matchAll(IMPORT_RE)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0].trim()
      if (name) names.add(name)
    }
  }
  return names
}

/** True when the module reads coverage-widened / service-role DAR context but does not import the narrowing helper. */
function missesNarrowing(src: string): boolean {
  const names = importedNames(src)
  return (names.has('withCoverageRead') || names.has('loadDarContext')) && !names.has('narrowDarContextToCoverage')
}

describe('a coverage-widened service-role DAR read is always narrowed', () => {
  it('detects the pairing (synthetic modules)', () => {
    expect(missesNarrowing("import { withCoverageRead } from '@/lib/dtr/dmc-scope'\nimport { loadDarContext } from '@/lib/dmc/dar-context'")).toBe(true)
    expect(missesNarrowing("import { loadDarContext } from '@/lib/dmc/dar-context'")).toBe(true)
    expect(missesNarrowing("import { withCoverageRead } from '@/lib/dtr/dmc-scope'")).toBe(true)
    expect(missesNarrowing("import { loadDarContext as load } from '@/lib/dmc/dar-context'\nimport { narrowDarContextToCoverage } from '@/lib/dmc/dar-coverage-narrow'")).toBe(false)
    expect(missesNarrowing("import { loadDmcScope } from '@/lib/dtr/dmc-scope'")).toBe(false)
  })

  it('every module importing withCoverageRead or loadDarContext also imports narrowDarContextToCoverage', () => {
    const offenders = [...walk(path.join(ROOT, 'app')), ...walk(path.join(ROOT, 'lib'))]
      .map((f) => path.relative(ROOT, f))
      .filter((f) => !(f in NARROW_EXEMPT))
      .filter((f) => missesNarrowing(fs.readFileSync(path.join(ROOT, f), 'utf8')))
    expect(offenders).toEqual([])
  })

  it('the exemptions are real, still import a DAR read and carry a reason', () => {
    for (const [f, why] of Object.entries(NARROW_EXEMPT)) {
      expect(why.length, f).toBeGreaterThan(20)
      expect(fs.existsSync(path.join(ROOT, f)), f).toBe(true)
      expect(missesNarrowing(fs.readFileSync(path.join(ROOT, f), 'utf8')), `${f} no longer needs an exemption`).toBe(true)
    }
  })
})
