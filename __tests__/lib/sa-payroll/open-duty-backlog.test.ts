// __tests__/lib/sa-payroll/open-duty-backlog.test.ts
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { computeObligations, type DmcEvidence } from '@/lib/sa-payroll/obligations'
import { buildBacklog, candidateCells, cellKey } from '@/lib/sa-payroll/open-duty-backlog'
import { formatAge, cellKeyOf, OPEN_DUTY_KIND_LABEL } from '@/lib/sa-payroll/open-duty-shared'
import { saLedgerPairKey } from '@/lib/sa-payroll/ledger-batch'
import type { OpenDutyScan, CellScan } from '@/lib/sa-payroll/open-duty-scan'
import type { SaPeriod } from '@/lib/sa-payroll/periods'

const P = (id: string, s: string, e: string, code: string): SaPeriod => ({ id, period_code: code, start_date: s, end_date: e })
const MAR2 = P('p-mar2', '2026-03-16', '2026-03-31', '0326')   // before everyone's first sound-off
const APR1 = P('p-apr1', '2026-04-01', '2026-04-15', '0426')
const MAY1 = P('p-may1', '2026-05-01', '2026-05-15', '0526')
const MAY2 = P('p-may2', '2026-05-16', '2026-05-31', '1526')   // current
const TODAY = '2026-05-20'
const dmc = (id: string, sa: string, p: SaPeriod, over: Partial<DmcEvidence> = {}): DmcEvidence =>
  ({ id, sa_id: sa, period_start: p.start_date, period_end: p.end_date, review_status: 'pending', submitted_at: null, ...over })

const cells = (dmcs: DmcEvidence[], first: Record<string, string | null> = { 'sa-1': '2026-04-02', 'sa-2': '2026-04-02' }) =>
  computeObligations({ saIds: ['sa-1', 'sa-2'], periods: [MAR2, APR1, MAY1, MAY2], dmcs, firstActivityBySa: first, today: TODAY })

describe('candidateCells', () => {
  it('draft and MISSING (never-opened) cells are candidates; the pre-data cell is not', () => {
    const c = candidateCells(cells([dmc('d1', 'sa-1', MAY1)]))
    const keys = c.map((x) => `${x.saId}:${x.period.period_code}`)
    expect(keys).toContain('sa-1:0526')   // draft
    expect(keys).toContain('sa-2:0526')   // missing — no DMC row at all
    expect(keys).not.toContain('sa-1:0326')   // ended before first sound-off 04-02
  })

  it('a window held by a SUBMITTED twin and an untouched draft twin is NOT a candidate (window match, precedence)', () => {
    const c = candidateCells(cells([
      dmc('draft-twin', 'sa-1', MAY1),
      dmc('sub-twin', 'sa-1', MAY1, { submitted_at: '2026-05-16T01:00:00Z' }),
    ]))
    expect(c.some((x) => x.saId === 'sa-1' && x.period.period_code === '0526')).toBe(false)
  })

  it('current period: unsubmitted is a candidate, submitted is not', () => {
    const open = candidateCells(cells([]))
    expect(open.some((x) => x.saId === 'sa-1' && x.period.period_code === '1526')).toBe(true)
    const done = candidateCells(cells([dmc('c1', 'sa-1', MAY2, { submitted_at: '2026-05-19T00:00:00Z' })]))
    expect(done.some((x) => x.saId === 'sa-1' && x.period.period_code === '1526')).toBe(false)
  })

  it('approved / denied history is not a candidate', () => {
    const c = candidateCells(cells([dmc('a', 'sa-1', APR1, { review_status: 'approved', submitted_at: '2026-04-16T00:00:00Z' })]))
    expect(c.some((x) => x.saId === 'sa-1' && x.period.period_code === '0426')).toBe(false)
  })
})

const scanOf = (entries: Array<[string, CellScan]>): OpenDutyScan => ({ status: 'ok', cells: new Map(entries) })
const duty = (id: string, kind: 'unpaired_start' | 'orphan_end', at: string) => ({ id, kind, at, workDate: at.slice(0, 10) })

describe('buildBacklog', () => {
  const cand = candidateCells(cells([dmc('d1', 'sa-1', MAY1)]))
  const k = (sa: string, p: SaPeriod) => cellKey({ saId: sa, period: p })

  it('rows are per sound-off, oldest first, and carry the cell\'s period + status + dmc link', () => {
    const b = buildBacklog({ candidates: cand, scan: scanOf([
      [k('sa-1', MAY1), { openDutyCount: 1, openDuties: [duty('s1', 'unpaired_start', '2026-05-14T02:00:00Z')], onDutyNow: null }],
      [k('sa-2', APR1), { openDutyCount: 1, openDuties: [duty('s0', 'unpaired_start', '2026-04-10T02:00:00Z')], onDutyNow: null }],
    ]) })
    expect(b.rows.map((r) => r.soundoffId)).toEqual(['s0', 's1'])
    expect(b.rows[1].periods[0]).toMatchObject({ periodCode: '0526', status: 'draft', dmcId: 'd1' })
    expect(b.rows[0].periods[0]).toMatchObject({ status: 'missing', dmcId: null })
    expect(b.rows).toHaveLength(2)
  })

  it('UNAVAILABLE scan → every cell unknown, no rows, no rows (never 0)', () => {
    const b = buildBacklog({ candidates: cand, scan: { status: 'unavailable' } })
    expect(b.available).toBe(false)
    expect(b.rows).toEqual([])
    expect([...b.cellStates.values()].every((s) => s.state === 'unknown')).toBe(true)
  })

  it('ON DUTY NOW is not blocking: no row, not counted, but the cell state says so', () => {
    const b = buildBacklog({ candidates: cand, scan: scanOf([
      [k('sa-1', MAY2), { openDutyCount: 0, openDuties: [], onDutyNow: duty('s9', 'unpaired_start', '2026-05-20T01:00:00Z') }],
    ]) })
    expect(b.rows).toEqual([])
    expect(b.cellStates.get(k('sa-1', MAY2))).toEqual({ state: 'ok', openDutyCount: 0, onDutyNow: true })
    expect(b.onDutyNow).toEqual([{ saId: 'sa-1', soundoffId: 's9', at: '2026-05-20T01:00:00Z', periodCode: '1526' }])
  })

  it('a candidate the scan did not return is unknown, not zero', () => {
    const b = buildBacklog({ candidates: cand, scan: scanOf([]) })
    expect(b.cellStates.get(k('sa-1', MAY1))).toEqual({ state: 'unknown' })
  })

  it('partner hint: an unpaired Start followed (same SA, <=7d) by an orphan End points at it, both ways', () => {
    const b = buildBacklog({ candidates: cand, scan: scanOf([
      [k('sa-1', MAY1), { openDutyCount: 2, openDuties: [duty('s1', 'unpaired_start', '2026-05-03T00:00:00Z'), duty('e1', 'orphan_end', '2026-05-04T07:00:00Z')], onDutyNow: null }],
    ]) })
    const s1 = b.rows.find((r) => r.soundoffId === 's1')!
    const e1 = b.rows.find((r) => r.soundoffId === 'e1')!
    // P8: the partner's timestamp rides along, so the hint survives a client-side kind filter
    expect(s1.partnerAt).toBe('2026-05-04T07:00:00Z')
    expect(e1.partnerAt).toBe('2026-05-03T00:00:00Z')
    expect(b.rows).toHaveLength(2)   // still two sound-offs
  })
})

describe('partner hint edge cases', () => {
  const cand = candidateCells(cells([dmc('d1', 'sa-1', MAY1)]))
  const k = (sa: string, p: SaPeriod) => cellKey({ saId: sa, period: p })

  it('no partner: both partner fields are null', () => {
    const b = buildBacklog({ candidates: cand, scan: scanOf([
      [k('sa-1', MAY1), { openDutyCount: 1, openDuties: [duty('s1', 'unpaired_start', '2026-05-03T00:00:00Z')], onDutyNow: null }],
    ]) })
    expect(b.rows[0].partnerAt).toBeNull()
  })

  it('an End more than 7 days after the Start is not a partner', () => {
    const b = buildBacklog({ candidates: cand, scan: scanOf([
      [k('sa-1', MAY1), { openDutyCount: 2, openDuties: [duty('s1', 'unpaired_start', '2026-05-01T00:00:00Z'), duty('e1', 'orphan_end', '2026-05-12T00:00:00Z')], onDutyNow: null }],
    ]) })
    expect(b.rows.every((r) => r.partnerAt === null)).toBe(true)
  })
})

describe('open-duty-shared (client-safe)', () => {
  it('the full unpaired-Start label is the single source (P2)', () => {
    expect(OPEN_DUTY_KIND_LABEL.unpaired_start).toBe('Start with no End within 24h')
    expect(OPEN_DUTY_KIND_LABEL.orphan_end).toBe('End with no Start')
  })

  it('has no import statements at all and no server-only marker (a client component imports it)', () => {
    const code = readFileSync(resolve(process.cwd(), 'lib/sa-payroll/open-duty-shared.ts'), 'utf8')
      .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    expect(code).not.toMatch(/^\s*import\s/m)
    expect(code).not.toMatch(/\bfrom\s+['"]/)
    expect(code).not.toMatch(/server-only/)
  })

  it('cellKeyOf is byte-identical to the ledger pair key and to cellKey (one key everywhere)', () => {
    expect(cellKeyOf('sa-1', '2026-05-16')).toBe(saLedgerPairKey({ saId: 'sa-1', periodStart: '2026-05-16', periodEnd: '2026-05-31' }))
    expect(cellKeyOf('sa-1', MAY2.start_date)).toBe(cellKey({ saId: 'sa-1', period: MAY2 }))
  })
})

describe('formatAge', () => {
  it('reads like a person', () => {
    expect(formatAge(35 * 60_000)).toBe('35 min')
    expect(formatAge(3 * 3_600_000)).toBe('3h')
    expect(formatAge((2 * 24 + 4) * 3_600_000)).toBe('2d 4h')
    expect(formatAge(-5)).toBe('0 min')
  })
})
