import { describe, it, expect } from 'vitest'
import {
  statusPill, matchesStatus, matchesGuards, isTerminatedWithGuards, linkedFlag, sortLinkedRows,
  filterQueueRows, filterLinkedRows, filterClassifiedRows, filterStores, isBulkConfirmable, topIsClosed, summarize,
} from '../reconcile-view'
import type { GuardCoverage } from '../coverage'
import type { ReconRow, LinkedRow, ClassifiedRow, StoreLite } from '@/app/dashboard/reports/securityassistant/mcdonalds/stores/reconcile/types'

const cov = (posted = 0, onShift = 0): GuardCoverage => ({ posted, postedNames: [], onShift, lastSoundoffDate: null })
const det = (id: string, status = 'operational', name = `Det ${id}`) =>
  ({ id, name, status, city: null, area: null, latitude: null, longitude: null, store_code: null })
const store = (id: string, name = `Store ${id}`, closed_at: string | null = null): StoreLite & { closed_at: string | null } =>
  ({ id, store_code: `C-${id}`, store_name: name, region: 'NCR', pc: 'PC1', agency: null, closed_at })
const linked = (id: string, status: string, closed: boolean, posted = 0, onShift = 0): LinkedRow => ({
  detachment: det(id, status), store: store(id, `Store ${id}`, closed ? '2026-10-01T00:00:00Z' : null), saName: null, coverage: cov(posted, onShift),
})
const queue = (id: string, status: string, band: 'high' | 'medium' | 'low' | null, posted = 0, closed = false): ReconRow => ({
  detachment: det(id, status),
  candidates: band ? [{ store: store(id, `Store ${id}`, closed ? '2026-10-01T00:00:00Z' : null), score: 90, band }] : [],
  saName: null, coverage: cov(posted),
})

describe('statusPill', () => {
  it('reads Active for both deployable statuses, never the raw word', () => {
    expect(statusPill('operational')).toMatchObject({ label: 'Active', tone: 'active', detail: 'Operational' })
    expect(statusPill('single_post')).toMatchObject({ label: 'Active', tone: 'active', detail: 'Single-post' })
  })
  it('reads Terminated, and falls back to readable words for an unknown status', () => {
    expect(statusPill('terminated')).toMatchObject({ label: 'Terminated', tone: 'terminated' })
    expect(statusPill('on_hold')).toMatchObject({ label: 'On hold', tone: 'other' })
  })
})

describe('status + guards filters', () => {
  it('status: active / terminated-or-other / all', () => {
    expect(matchesStatus('operational', 'active')).toBe(true)
    expect(matchesStatus('terminated', 'active')).toBe(false)
    expect(matchesStatus('terminated', 'terminated')).toBe(true)
    expect(matchesStatus('single_post', 'terminated')).toBe(false)
    expect(matchesStatus('terminated', 'all')).toBe(true)
  })
  it('guards: posted / on shift now / none posted', () => {
    expect(matchesGuards(cov(2, 0), 'posted')).toBe(true)
    expect(matchesGuards(cov(0, 0), 'posted')).toBe(false)
    expect(matchesGuards(cov(2, 1), 'on_shift')).toBe(true)
    expect(matchesGuards(cov(2, 0), 'on_shift')).toBe(false)
    expect(matchesGuards(cov(0, 0), 'none')).toBe(true)
    expect(matchesGuards(cov(1, 0), 'none')).toBe(false)
    expect(matchesGuards(cov(0, 0), '')).toBe(true)
  })
  it('unavailable guard figures match no guard filter and raise no terminated-with-guards flag (unknown is not zero)', () => {
    const u: GuardCoverage = { posted: 0, postedNames: [], onShift: 0, lastSoundoffDate: null, unavailable: true }
    expect(matchesGuards(u, 'none')).toBe(false)
    expect(matchesGuards(u, 'posted')).toBe(false)
    expect(matchesGuards(u, 'on_shift')).toBe(false)
    expect(matchesGuards(u, '')).toBe(true)
    expect(isTerminatedWithGuards('terminated', { ...u, posted: 3 })).toBe(false)
  })
  it('flags a non-active detachment that still has posted guards', () => {
    expect(isTerminatedWithGuards('terminated', cov(1))).toBe(true)
    expect(isTerminatedWithGuards('terminated', cov(0))).toBe(false)
    expect(isTerminatedWithGuards('operational', cov(3))).toBe(false)
  })
})

describe('linkedFlag', () => {
  it('closed store + active detachment is flagged, severe only with guards posted', () => {
    expect(linkedFlag(linked('a', 'operational', true, 0))).toEqual({ flag: 'closed_active', severe: false })
    expect(linkedFlag(linked('a', 'single_post', true, 2))).toEqual({ flag: 'closed_active', severe: true })
  })
  it('terminated detachment + open store is flagged', () => {
    expect(linkedFlag(linked('a', 'terminated', false, 0))).toEqual({ flag: 'terminated_open', severe: false })
    expect(linkedFlag(linked('a', 'terminated', false, 1))).toEqual({ flag: 'terminated_open', severe: true })
  })
  it('consistent pairs carry no flag (terminated + closed, active + open)', () => {
    expect(linkedFlag(linked('a', 'terminated', true)).flag).toBeNull()
    expect(linkedFlag(linked('a', 'operational', false)).flag).toBeNull()
  })
  it('sorts severe flags first, then plain flags, then the rest by name', () => {
    const rows = [linked('d', 'operational', false), linked('c', 'terminated', false), linked('b', 'operational', true, 2), linked('a', 'operational', true)]
    expect(sortLinkedRows(rows).map((r) => r.detachment.id)).toEqual(['b', 'a', 'c', 'd'])
  })
})

describe('queue filter and bulk-confirm eligibility', () => {
  const rows = [queue('a', 'operational', 'high', 2), queue('b', 'terminated', 'medium', 1), queue('c', 'operational', null, 0), queue('d', 'operational', 'high', 0, true)]
  const base = { q: '', conf: '' as const, status: 'all' as const, guards: '' as const }
  it('combines search, confidence, status and guards', () => {
    expect(filterQueueRows(rows, { ...base, status: 'active' }).map((r) => r.detachment.id)).toEqual(['a', 'c', 'd'])
    expect(filterQueueRows(rows, { ...base, status: 'terminated' }).map((r) => r.detachment.id)).toEqual(['b'])
    expect(filterQueueRows(rows, { ...base, guards: 'posted' }).map((r) => r.detachment.id)).toEqual(['a', 'b'])
    expect(filterQueueRows(rows, { ...base, guards: 'none' }).map((r) => r.detachment.id)).toEqual(['c', 'd'])
    expect(filterQueueRows(rows, { ...base, conf: 'manual' }).map((r) => r.detachment.id)).toEqual(['c'])
    expect(filterQueueRows(rows, { ...base, q: 'DET B' }).map((r) => r.detachment.id)).toEqual(['b'])
  })
  it('never offers a closed top candidate to bulk confirm, but still shows it', () => {
    expect(isBulkConfirmable(rows[0])).toBe(true)
    expect(isBulkConfirmable(rows[3])).toBe(false)
    expect(topIsClosed(rows[3])).toBe(true)
    expect(isBulkConfirmable(rows[2])).toBe(false)
    expect(filterQueueRows(rows, { ...base, conf: 'high' }).map((r) => r.detachment.id)).toEqual(['a', 'd'])
  })
})

describe('linked / classified / store filters', () => {
  const rows = [linked('a', 'operational', true, 1), linked('b', 'terminated', false), linked('c', 'operational', false, 0, 1)]
  const base = { q: '', status: 'all' as const, guards: '' as const, flag: '' as const }
  it('filters by flag chip, store fields and guards', () => {
    expect(filterLinkedRows(rows, { ...base, flag: 'closed_active' }).map((r) => r.detachment.id)).toEqual(['a'])
    expect(filterLinkedRows(rows, { ...base, flag: 'terminated_open' }).map((r) => r.detachment.id)).toEqual(['b'])
    expect(filterLinkedRows(rows, { ...base, q: 'c-c' }).map((r) => r.detachment.id)).toEqual(['c'])
    expect(filterLinkedRows(rows, { ...base, guards: 'on_shift' }).map((r) => r.detachment.id)).toEqual(['c'])
    expect(filterLinkedRows(rows, { ...base, status: 'terminated' }).map((r) => r.detachment.id)).toEqual(['b'])
  })
  it('filters classified rows by name / note / status / guards, and stores by name / code / region', () => {
    const cl: ClassifiedRow[] = [
      { detachment: det('x', 'operational', 'Roving North'), classification: 'roving', note: 'covers 3 stores', coverage: cov(1) },
      { detachment: det('y', 'terminated', 'Old Post'), classification: 'non_store', note: null, coverage: cov(0) },
    ]
    expect(filterClassifiedRows(cl, { q: 'covers', status: 'all', guards: '', classification: '' }).map((r) => r.detachment.id)).toEqual(['x'])
    expect(filterClassifiedRows(cl, { q: '', status: 'terminated', guards: 'none', classification: '' }).map((r) => r.detachment.id)).toEqual(['y'])
    const stores = [store('1', 'Alpha'), store('2', 'Beta')]
    expect(filterStores(stores, 'bet').map((s) => s.id)).toEqual(['2'])
    expect(filterStores(stores, 'ncr')).toHaveLength(2)
    expect(filterStores(stores, '  ')).toHaveLength(2)
  })
})

describe('franchise tile', () => {
  // Catches: roving / non-store rows counted under (or shown by) the franchise tile.
  it('the franchise tile shows only franchise posts', () => {
    const cl: ClassifiedRow[] = [
      { detachment: det('f', 'operational'), classification: 'franchise', note: null, coverage: cov(0) },
      { detachment: det('r', 'operational'), classification: 'roving', note: null, coverage: cov(0) },
      { detachment: det('n', 'operational'), classification: 'non_store', note: null, coverage: cov(0) },
    ]
    expect(filterClassifiedRows(cl, { q: '', status: 'all', guards: '', classification: 'franchise' }).map((r) => r.detachment.id)).toEqual(['f'])
    expect(filterClassifiedRows(cl, { q: '', status: 'all', guards: '', classification: '' })).toHaveLength(3)
    expect(summarize([], [], cl, [])).toMatchObject({ franchise: 1, intentional: 2 })
  })
})

describe('summarize', () => {
  it('tallies gaps, closed-still-active, and terminated-with-guards across every bucket', () => {
    const q = [queue('a', 'operational', 'high'), queue('b', 'terminated', null, 2)]
    const l = [linked('c', 'operational', true), linked('d', 'terminated', false, 1), linked('e', 'operational', false)]
    const cl: ClassifiedRow[] = [{ detachment: det('f', 'terminated'), classification: 'roving', note: null, coverage: cov(3) }]
    expect(summarize(q, l, cl, [store('s1')])).toEqual({
      gaps: 1, intentional: 1, franchise: 0, storesUnlinked: 1, closedStillActive: 1, terminatedWithGuards: 3,
    })
  })
})
