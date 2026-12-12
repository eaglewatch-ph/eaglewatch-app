// lib/dashboard/website-funnel/__tests__/compute.test.ts
import { describe, it, expect } from 'vitest'
import { computeFunnelSummary, median, phtWeekStartMs } from '../compute'
import type { FunnelRow } from '../types'

const DAY = 86_400_000
const NOW = Date.parse('2026-06-20T04:00:00.000Z') // ~noon PHT 2026-06-20

function row(p: Partial<FunnelRow> & { id: string; status: string }): FunnelRow {
  return {
    createdAtMs: NOW - 30 * DAY,
    name: p.id, assignedTo: null, meta: {},
    ...p,
  }
}
function hist(entries: Array<{ from: string; to: string; at: string }>) {
  return { status_history: entries.map((e) => ({ ...e, actor: null, reason: null })) }
}

describe('median', () => {
  it('returns null for empty', () => expect(median([])).toBeNull())
  it('odd length', () => expect(median([3, 1, 2])).toBe(2))
  it('even length averages middle two', () => expect(median([1, 2, 3, 4])).toBe(2.5))
})

describe('phtWeekStartMs', () => {
  it('floors to Monday 00:00 PHT', () => {
    // 2026-06-20 is a Saturday; its PHT week starts Mon 2026-06-15 00:00 PHT.
    const wk = phtWeekStartMs(Date.parse('2026-06-20T04:00:00Z'))
    expect(new Date(wk).toISOString()).toBe('2026-06-14T16:00:00.000Z') // = 2026-06-15 00:00 +08:00
  })
})

describe('computeFunnelSummary — sales', () => {
  it('empty input → all-zero, null rates', () => {
    const s = computeFunnelSummary([], { kind: 'sales', windowDays: null, nowMs: NOW })
    expect(s.total).toBe(0)
    expect(s.overallConversionPct).toBeNull()
    expect(s.winRatePct).toBeNull()
    expect(s.stages.find((x) => x.stage === 'new')!.reach).toBe(0)
    expect(s.stages.find((x) => x.stage === 'new')!.conversionPct).toBeNull()
  })

  it('reach uses current status floor even with no history', () => {
    const rows = [row({ id: 'a', status: 'qualified' })] // no status_history
    const s = computeFunnelSummary(rows, { kind: 'sales', windowDays: null, nowMs: NOW })
    expect(s.stages.find((x) => x.stage === 'new')!.reach).toBe(1)
    expect(s.stages.find((x) => x.stage === 'contacted')!.reach).toBe(1)
    expect(s.stages.find((x) => x.stage === 'qualified')!.reach).toBe(1)
    expect(s.stages.find((x) => x.stage === 'quoted')!.reach).toBe(0)
  })

  it('lost lead reaches the stage it dropped from (terminal from)', () => {
    const rows = [row({ id: 'b', status: 'lost', meta: hist([{ from: 'contacted', to: 'lost', at: '2026-06-10T00:00:00Z' }]) })]
    const s = computeFunnelSummary(rows, { kind: 'sales', windowDays: null, nowMs: NOW })
    expect(s.stages.find((x) => x.stage === 'contacted')!.reach).toBe(1)
    expect(s.stages.find((x) => x.stage === 'qualified')!.reach).toBe(0)
    expect(s.lostTotal).toBe(1)
  })

  it('conversion + win/loss + overall over a small cohort', () => {
    const rows = [
      row({ id: 'w', status: 'won', meta: hist([
        { from: 'new', to: 'contacted', at: '2026-06-01T00:00:00Z' },
        { from: 'contacted', to: 'qualified', at: '2026-06-03T00:00:00Z' },
        { from: 'qualified', to: 'quoted', at: '2026-06-05T00:00:00Z' },
        { from: 'quoted', to: 'won', at: '2026-06-08T00:00:00Z' },
      ]) }),
      row({ id: 'l', status: 'lost', meta: hist([{ from: 'qualified', to: 'lost', at: '2026-06-06T00:00:00Z' }]) }),
      row({ id: 'open', status: 'contacted' }),
    ]
    const s = computeFunnelSummary(rows, { kind: 'sales', windowDays: null, nowMs: NOW })
    expect(s.total).toBe(3)
    expect(s.wonTotal).toBe(1)
    expect(s.lostTotal).toBe(1)
    expect(s.decidedTotal).toBe(2)
    expect(s.winRatePct).toBeCloseTo(0.5)
    expect(s.overallConversionPct).toBeCloseTo(1 / 3)
    // reach: new 3, contacted 3, qualified 2, quoted 1, won 1
    expect(s.stages.find((x) => x.stage === 'new')!.reach).toBe(3)
    expect(s.stages.find((x) => x.stage === 'qualified')!.reach).toBe(2)
    expect(s.stages.find((x) => x.stage === 'quoted')!.reach).toBe(1)
    // contacted→qualified conversion = 2/3
    expect(s.stages.find((x) => x.stage === 'contacted')!.conversionPct).toBeCloseTo(2 / 3)
  })

  it('median dwell only counts leads that entered AND left a stage', () => {
    const rows = [
      row({ id: 'x', status: 'qualified', meta: hist([
        { from: 'new', to: 'contacted', at: '2026-06-01T00:00:00Z' },     // left new after 0d from createdAt? new entered = createdAt
        { from: 'contacted', to: 'qualified', at: '2026-06-03T00:00:00Z' }, // contacted dwell = 2d
      ]) }),
    ]
    const s = computeFunnelSummary(rows, { kind: 'sales', windowDays: null, nowMs: NOW })
    const contacted = s.stages.find((x) => x.stage === 'contacted')!
    expect(contacted.dwellSampleSize).toBe(1)
    expect(contacted.medianDwellDays).toBeCloseTo(2)
    // qualified never left → no dwell
    const qualified = s.stages.find((x) => x.stage === 'qualified')!
    expect(qualified.dwellSampleSize).toBe(0)
    expect(qualified.medianDwellDays).toBeNull()
  })

  it('window filter drops out-of-window leads', () => {
    const rows = [
      row({ id: 'old', status: 'won', createdAtMs: NOW - 200 * DAY }),
      row({ id: 'recent', status: 'new', createdAtMs: NOW - 5 * DAY }),
    ]
    const s = computeFunnelSummary(rows, { kind: 'sales', windowDays: 90, nowMs: NOW })
    expect(s.total).toBe(1)
    expect(s.wonTotal).toBe(0)
  })

  it('unassigned counts only open leads with no assignee', () => {
    const rows = [
      row({ id: 'o1', status: 'contacted', assignedTo: null }),
      row({ id: 'o2', status: 'contacted', assignedTo: 'u1' }),
      row({ id: 'w', status: 'won', assignedTo: null }),
    ]
    const s = computeFunnelSummary(rows, { kind: 'sales', windowDays: null, nowMs: NOW })
    expect(s.unassignedOpen).toBe(1)
  })

  it('close-the-loop: won with/without converted detachment', () => {
    const rows = [
      row({ id: 'closed', status: 'won', name: 'Acme', meta: { converted: { detachment_id: 'd1', client_id: 'c1' } } }),
      row({ id: 'open', status: 'won', name: 'Vista' }),
    ]
    const s = computeFunnelSummary(rows, { kind: 'sales', windowDays: null, nowMs: NOW })
    expect(s.wonTotal).toBe(2)
    expect(s.loopClosedCount).toBe(1)
    expect(s.loopOpenCount).toBe(1)
    expect(s.loopRefs).toEqual([{ leadId: 'closed', leadName: 'Acme', targetId: 'd1', targetName: null }])
  })

  it('sources fall back to Direct and compute conversion', () => {
    const rows = [
      row({ id: 'g1', status: 'won', meta: { utm: { source: 'google', medium: 'cpc' } } }),
      row({ id: 'g2', status: 'new', meta: { utm: { source: 'google', medium: 'cpc' } } }),
      row({ id: 'd1', status: 'new' }),
    ]
    const s = computeFunnelSummary(rows, { kind: 'sales', windowDays: null, nowMs: NOW })
    const google = s.sources.find((x) => x.source === 'google / cpc')!
    expect(google.total).toBe(2)
    expect(google.won).toBe(1)
    expect(google.conversionPct).toBeCloseTo(0.5)
    expect(s.sources.find((x) => x.source === 'Direct')!.total).toBe(1)
  })

  it('proposals + surveys (future only) counted for sales', () => {
    const rows = [
      row({ id: 'p', status: 'quoted', meta: { proposal_sent_at: '2026-06-01T00:00:00Z' } }),
      row({ id: 'sv-future', status: 'qualified', meta: { survey: { date: '2026-12-01' } } }),
      row({ id: 'sv-past', status: 'qualified', meta: { survey: { date: '2026-01-01' } } }),
    ]
    const s = computeFunnelSummary(rows, { kind: 'sales', windowDays: null, nowMs: NOW })
    expect(s.proposalsSentCount).toBe(1)
    expect(s.surveysScheduledCount).toBe(1) // only the future-dated survey
  })
})

describe('computeFunnelSummary — recruitment', () => {
  it('hired loop uses meta.hired_employee_id; offers + documents counted', () => {
    const rows = [
      row({ id: 'h', status: 'hired', name: 'Pedro', meta: { hired_employee_id: 'e1', offer_accepted: { at: '2026-06-01T00:00:00Z' }, documents: [{ type: 'nbi', path: 'p', name: 'n', at: 'x' }] } }),
      row({ id: 'h2', status: 'hired', name: 'Juan' }),
    ]
    const s = computeFunnelSummary(rows, { kind: 'recruitment', windowDays: null, nowMs: NOW })
    expect(s.wonTotal).toBe(2)
    expect(s.loopClosedCount).toBe(1)
    expect(s.loopOpenCount).toBe(1)
    expect(s.offersAcceptedCount).toBe(1)
    expect(s.withDocumentsCount).toBe(1)
    expect(s.proposalsSentCount).toBe(0) // sales-only
  })

  it('throughput buckets created + won weekly with gaps filled', () => {
    const rows = [
      row({ id: 'a', status: 'new', createdAtMs: Date.parse('2026-06-01T00:00:00Z') }),
      row({ id: 'b', status: 'hired', createdAtMs: Date.parse('2026-06-15T00:00:00Z'), meta: hist([{ from: 'interview', to: 'hired', at: '2026-06-16T00:00:00Z' }]) }),
    ]
    const s = computeFunnelSummary(rows, { kind: 'recruitment', windowDays: null, nowMs: NOW })
    expect(s.throughput.length).toBeGreaterThanOrEqual(2)
    expect(s.throughput.reduce((a, b) => a + b.created, 0)).toBe(2)
    expect(s.throughput.reduce((a, b) => a + b.won, 0)).toBe(1)
  })
})
