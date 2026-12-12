// U11 (design 2026-11-04): no text under 12px (`text-xs`) anywhere on the Deployment Statistics pages, except the
// chart AXIS TICKS, which may be 11px. This scans the sources (not a render) so a small size can't come back through
// a branch no test happens to draw. Rendered checks for one component stay with that component's own test.
//
// Scanned: every statistics component, page and lib module, the two shared pieces the pages render
// (KpiTile, SourceStatusChip) and the admin dashboard card. KpiTile and SourceStatusChip are shared, so the floor
// they now hold applies app-wide.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, sep } from 'node:path'

const ROOT = join(__dirname, '..', '..', '..', '..')

const DIRS = ['components/admin/deployment-stats', 'app/dashboard/admin/deployment/statistics', 'lib/deployment-stats']
const FILES = [
  'components/dashboard/KpiTile.tsx',
  'components/dashboard/SourceStatusChip.tsx',
  'components/dashboard/cards/DeploymentStatsCard.tsx',
]

function isSource(rel: string): boolean {
  if (!/\.(ts|tsx)$/.test(rel)) return false
  if (/\.test\.(ts|tsx)$/.test(rel)) return false
  return !rel.split(sep).some((part) => part === '__tests__')
}

function sources(): string[] {
  const out = new Set<string>(FILES)
  for (const dir of DIRS) {
    for (const rel of readdirSync(join(ROOT, dir), { recursive: true }) as string[]) {
      if (isSource(rel)) out.add(`${dir}/${rel.split(sep).join('/')}`)
    }
  }
  return [...out].sort()
}

const PX_PER_REM = 16
/** An arbitrary Tailwind text size (`text-[10px]`, `text-[0.7rem]`) under 12px. */
const ARBITRARY = /text-\[(\d*\.?\d+)(px|rem)\]/g
/** A font size written as a prop or a style entry: `fontSize={11}`, `fontSize: 10`, `fontSize: '9px'`. */
const FONT_SIZE = /fontSize(?:=\{|:)\s*['"]?(\d*\.?\d+)/g
/** The only elements whose text may be 11px: the chart axes (their tick labels). */
const AXIS_TAGS = new Set(['XAxis', 'YAxis'])

function offenders(src: string): string[] {
  const found: string[] = []
  for (const m of src.matchAll(ARBITRARY)) {
    const px = Number(m[1]) * (m[2] === 'rem' ? PX_PER_REM : 1)
    if (px < 12) found.push(`${m[0]} (${px}px)`)
  }
  for (const m of src.matchAll(FONT_SIZE)) {
    const px = Number(m[1])
    if (px >= 12) continue
    // The nearest JSX element opened before it owns the prop: an axis may use 11, nothing else may go under 12.
    const tag = [...src.slice(0, m.index).matchAll(/<([A-Z]\w*)/g)].pop()?.[1] ?? ''
    if (!(AXIS_TAGS.has(tag) && px === 11)) found.push(`${m[0]} on <${tag || '?'}>`)
  }
  return found
}

describe('text size floor (U11) — statistics sources', () => {
  const files = sources()

  it('scans the statistics tree and the shared pieces it renders', () => {
    for (const expected of [
      'components/admin/deployment-stats/KpiTableView.tsx',
      'components/admin/deployment-stats/tabs/DemandTab.tsx',
      'components/admin/deployment-stats/StatStackedChart.impl.tsx',
      'app/dashboard/admin/deployment/statistics/manual/ManualEntryClient.tsx',
      'lib/deployment-stats/chart-view.ts',
      'components/dashboard/KpiTile.tsx',
      'components/dashboard/SourceStatusChip.tsx',
      'components/dashboard/cards/DeploymentStatsCard.tsx',
    ]) {
      expect(files).toContain(expected)
    }
    expect(files.some((f) => f.includes('__tests__') || f.includes('.test.'))).toBe(false)
  })

  it.each(files)('%s has no text under 12px (axis ticks excepted)', (file) => {
    expect(offenders(readFileSync(join(ROOT, file), 'utf8'))).toEqual([])
  })

  it('the detector flags what it should and lets the axes through', () => {
    expect(offenders('<span className="text-[9px]" />')).toHaveLength(1)
    expect(offenders('<div className="text-[10px] x" />')).toHaveLength(1)
    expect(offenders('<p className="text-[11px]" />')).toHaveLength(1)
    expect(offenders('<p className="text-[0.7rem]" />')).toHaveLength(1)
    expect(offenders('<p className="text-[12px] text-[0.75rem] text-[#fff]" />')).toEqual([])
    expect(offenders('<Label style={{ fontSize: 10 }} />')).toHaveLength(1)
    expect(offenders('<ReferenceLine label={{ value: "x", fontSize: 11 }} />')).toHaveLength(1)
    expect(offenders('<XAxis dataKey="day" fontSize={11} />')).toEqual([])
    expect(offenders('<YAxis width={40} fontSize={11} />')).toEqual([])
    expect(offenders('<XAxis fontSize={10} />')).toHaveLength(1)
    expect(offenders('<XAxis fontSize={12} /><Text fontSize={12} />')).toEqual([])
  })
})
