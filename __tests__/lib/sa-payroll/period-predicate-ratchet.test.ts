// "Is this an SA (bi-monthly) period?" has ONE definition: isBiMonthlyStart in lib/sa-payroll/periods.ts. Four inline copies
// of the day-of-month test existed (filterSaPeriods, corrections/windows, the stats page, InspectionsFiledCard) and one of them
// also skipped the batch-2-first twin ordering. A copy that drifts from the others silently picks a different id for a window.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../../..')
const SCAN = ['app', 'lib', 'components']
// `day !== '01' && day !== '16'` / `day === '01' || day === '16'` (either operand order, any receiver).
const INLINE_01_16 = /(?:!==|!=)\s*'01'\s*&&[^\n]*(?:!==|!=)\s*'16'|(?:===|==)\s*'01'\s*\|\|[^\n]*(?:===|==)\s*'16'|(?:!==|!=)\s*'16'\s*&&[^\n]*(?:!==|!=)\s*'01'|(?:===|==)\s*'16'\s*\|\|[^\n]*(?:===|==)\s*'01'/

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.(ts|tsx)$/.test(e.name) && !p.includes(`${path.sep}__tests__${path.sep}`)) out.push(p)
  }
  return out
}

describe('the SA period predicate has one definition', () => {
  it('the detector sees every spelling of the inline test (self-test)', () => {
    expect(INLINE_01_16.test("if (day !== '01' && day !== '16') return false")).toBe(true)
    expect(INLINE_01_16.test("return day === '01' || day === '16'")).toBe(true)
    expect(INLINE_01_16.test("if (d !== '16' && d !== '01') continue")).toBe(true)
    expect(INLINE_01_16.test("return `${y}-${m}-${half === 'H1' ? '01' : '16'}`")).toBe(false)
  })
  it('only lib/sa-payroll/periods.ts spells it out', () => {
    // This guards the KNOWN spelling (a day-of-month test against '01' / '16'); a differently-written copy would not be seen.
    const files = SCAN.flatMap((d) => walk(path.join(ROOT, d))).map((f) => path.relative(ROOT, f))
    // A walker that finds nothing (or loses the one file that is allowed to spell it) would pass vacuously.
    expect(files.length).toBeGreaterThan(3000)
    expect(files).toContain(path.join('lib', 'sa-payroll', 'periods.ts'))
    const offenders = files
      .filter((f) => f !== path.join('lib', 'sa-payroll', 'periods.ts'))
      .filter((f) => INLINE_01_16.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))
    expect(offenders).toEqual([])
  })
  it('the stats page takes its periods from readSaPeriods (paged, strict, SA-batch twin ordering), not an inline query', () => {
    const src = fs.readFileSync(path.join(ROOT, 'app/dashboard/reports/securityassistant/payroll/stats/page.tsx'), 'utf8')
    expect(src).toMatch(/\breadSaPeriods\(/)
    expect(src).not.toMatch(/from\('payroll_periods'\)/)
  })
})
