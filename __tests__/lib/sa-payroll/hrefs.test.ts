import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { saPayrollDayHref, saPayrollDayPrintHref, saPayrollDmcHref, saPayrollHref } from '@/lib/sa-payroll/hrefs'

const ROOT = path.resolve(__dirname, '../../..')
const walk = (dir: string): string[] => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]))

describe('saPayrollHref', () => {
  it('payroll: the SA sheet, sa then period', () => {
    expect(saPayrollHref('payroll', { sa: 'sa-1', period: 'p-1' })).toBe('/dashboard/reports/securityassistant/payroll?sa=sa-1&period=p-1')
  })
  it('open-duties: the admin open-duties page, sa then period', () => {
    expect(saPayrollHref('open-duties', { sa: 'sa-1', period: 'p-1' })).toBe('/dashboard/reports/admin/sa-payroll/open-duties?sa=sa-1&period=p-1')
  })
  it('an absent period (null / undefined / empty) leaves the param out entirely, not `period=`', () => {
    expect(saPayrollHref('open-duties', { sa: 'sa-1', period: null })).toBe('/dashboard/reports/admin/sa-payroll/open-duties?sa=sa-1')
    expect(saPayrollHref('payroll', { sa: 'sa-1' })).toBe('/dashboard/reports/securityassistant/payroll?sa=sa-1')
    expect(saPayrollHref('payroll', { sa: 'sa-1', period: '' })).toBe('/dashboard/reports/securityassistant/payroll?sa=sa-1')
  })
  it('encodes values so a stray character cannot add or break a param', () => {
    const href = saPayrollHref('payroll', { sa: 'a&period=evil', period: 'p 1#x' })
    const u = new URL(href, 'https://example.test')
    expect(u.searchParams.get('sa')).toBe('a&period=evil')
    expect(u.searchParams.get('period')).toBe('p 1#x')
    expect([...u.searchParams.keys()]).toEqual(['sa', 'period'])
    expect(u.hash).toBe('')
  })
})

describe('every link to one SA\'s sheet / open duties is built by saPayrollHref', () => {
  it('no source file concatenates \`payroll?sa=\` or \`open-duties?sa=\` by hand', () => {
    const scanned = ['app', 'lib', 'components'].flatMap(walk)
      .filter((p) => /\.(ts|tsx)$/.test(p) && !/\.test\.(ts|tsx)$/.test(p) && p !== 'lib/sa-payroll/hrefs.ts')
    // A walker that finds nothing would pass vacuously: the tree has thousands of source files.
    expect(scanned.length).toBeGreaterThan(3000)
    const offenders = scanned
      .filter((p) => /(?:payroll|open-duties)\?sa=/.test(fs.readFileSync(path.join(ROOT, p), 'utf8')))
    expect(offenders).toEqual([])
  })
})

describe('saPayrollDmcHref / saPayrollDayHref', () => {
  it('builds the DMC detail page and its day page', () => {
    expect(saPayrollDmcHref('d1')).toBe('/dashboard/reports/admin/sa-payroll/d1')
    expect(saPayrollDayHref('d1', '2026-05-03')).toBe('/dashboard/reports/admin/sa-payroll/d1/day/2026-05-03')
  })
  it('builds the printable A2 form of a day', () => {
    expect(saPayrollDayPrintHref('d1', '2026-05-03')).toBe('/dashboard/reports/admin/sa-payroll/d1/day/2026-05-03/print')
  })
})
