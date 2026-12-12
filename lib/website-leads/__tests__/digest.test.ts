import { describe, it, expect } from 'vitest'
import { buildLeadDigest, type DigestRow } from '@/lib/website-leads/digest'

const INQUIRY = { positive: new Set(['won']), negative: new Set(['lost']) }
const now = new Date('2026-06-16T00:00:00.000Z')
const since = new Date('2026-06-12T00:00:00.000Z')
const day = (n: number) => new Date(now.getTime() - n * 86400000).toISOString()

function row(p: Partial<DigestRow> & { id: string }): DigestRow {
  return { id: p.id, createdAt: p.createdAt ?? day(1), status: p.status ?? 'new',
    statusHistory: p.statusHistory ?? [], label: p.label ?? p.id, sub: p.sub ?? null }
}

describe('buildLeadDigest', () => {
  it('buckets New within the window only', () => {
    const d = buildLeadDigest(
      [row({ id: 'fresh', createdAt: day(1) }), row({ id: 'old', createdAt: day(10) })],
      { since, now, staleDays: 7, ...INQUIRY })
    expect(d.newLeads.map((l) => l.id)).toEqual(['fresh'])
  })

  it('counts Won/Lost only when the terminal transition happened in the window', () => {
    const wonNow = row({ id: 'wonNow', status: 'won',
      statusHistory: [{ actor: null, from: 'quoted', to: 'won', reason: null, at: day(2) }] })
    const wonBefore = row({ id: 'wonBefore', status: 'won',
      statusHistory: [{ actor: null, from: 'quoted', to: 'won', reason: null, at: day(20) }] })
    const lostNow = row({ id: 'lostNow', status: 'lost',
      statusHistory: [{ actor: null, from: 'new', to: 'lost', reason: 'budget', at: day(1) }] })
    const d = buildLeadDigest([wonNow, wonBefore, lostNow], { since, now, staleDays: 7, ...INQUIRY })
    expect(d.won.map((l) => l.id)).toEqual(['wonNow'])
    expect(d.lost.map((l) => l.id)).toEqual(['lostNow'])
  })

  it('flags Stale: non-terminal AND last-touch older than staleDays', () => {
    const idleNew = row({ id: 'idle', status: 'new', createdAt: day(10), statusHistory: [] }) // last touch = created 10d ago
    const recentlyTouched = row({ id: 'touched', status: 'contacted', createdAt: day(10),
      statusHistory: [{ actor: null, from: 'new', to: 'contacted', reason: null, at: day(2) }] })
    const wonOld = row({ id: 'wonOld', status: 'won', createdAt: day(30),
      statusHistory: [{ actor: null, from: 'quoted', to: 'won', reason: null, at: day(25) }] })
    const d = buildLeadDigest([idleNew, recentlyTouched, wonOld], { since, now, staleDays: 7, ...INQUIRY })
    expect(d.stale.map((l) => l.id)).toEqual(['idle']) // touched=2d ago excluded; won is terminal
  })

  it('open-by-stage counts non-terminal only; isEmpty when nothing to report', () => {
    const d = buildLeadDigest(
      [row({ id: 'wonOld', status: 'won', createdAt: day(30),
        statusHistory: [{ actor: null, from: 'quoted', to: 'won', reason: null, at: day(25) }] })],
      { since, now, staleDays: 7, ...INQUIRY })
    expect(d.openByStage).toEqual([])
    expect(d.isEmpty).toBe(true)
  })
})
