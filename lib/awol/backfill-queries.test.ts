import { describe, expect, it } from 'vitest'
import { getLatestPresentDates } from './backfill-queries'

// A dtr_entries query chain that answers per guard id: { data } or { error }.
const fakeSb = (answers: Record<string, { data?: { work_date: string } | null; error?: { message: string } | null; status?: number }>) => ({
  from: () => {
    let id = ''
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'order', 'limit']) {
      q[m] = (...a: unknown[]) => { if (m === 'eq' && a[0] === 'guard_id') id = String(a[1]); return q }
    }
    q.maybeSingle = () => Promise.resolve({ data: null, error: null, ...answers[id] })
    return q
  },
})

describe('getLatestPresentDates', () => {
  const sb = fakeSb({ g1: { data: { work_date: '2026-09-30' } }, g2: { error: { message: 'boom' } } })

  it('strict: a read error is reported by guard id next to the dates that did read, so one failure never blanks the rest', async () => {
    const { dates, failedIds } = await getLatestPresentDates(sb, ['g1', 'g2'], { strict: true })
    expect([...dates]).toEqual([['g1', '2026-09-30']])
    expect(failedIds).toEqual(['g2'])
  })

  it('strict: an error-less status 0 reply is a failed read, not a guard with no attendance', async () => {
    const dead = fakeSb({ g1: { data: { work_date: '2026-09-30' } }, g2: { data: null, error: null, status: 0 } })
    const { dates, failedIds } = await getLatestPresentDates(dead, ['g1', 'g2'], { strict: true })
    expect([...dates]).toEqual([['g1', '2026-09-30']])
    expect(failedIds).toEqual(['g2'])
  })

  it('without the option a read error is skipped (the nightly sweep keeps this contract)', async () => {
    const map = await getLatestPresentDates(sb, ['g1', 'g2'])
    expect([...map]).toEqual([['g1', '2026-09-30']])
  })

  it('strict: healthy reads return the same map', async () => {
    const { dates, failedIds } = await getLatestPresentDates(fakeSb({ g1: { data: { work_date: '2026-09-30' } }, g2: { data: null } }), ['g1', 'g2'], { strict: true })
    expect([...dates]).toEqual([['g1', '2026-09-30']])
    expect(failedIds).toEqual([])
  })
})
