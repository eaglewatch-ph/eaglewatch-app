import { describe, it, expect, vi } from 'vitest'
import { loadCanonicalRows, loadContext } from '@/lib/sa-payroll/corrections/canonical'
import { fakeWith, so, uid, SA } from './fake-admin'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('not in tests') } }))

const W1 = { startDate: '2026-05-01', endDate: '2026-05-15' }
const W2 = { startDate: '2026-05-16', endDate: '2026-05-31' }
// 16 May 04:00 PHT = 15 May 20:00Z: inside BOTH padded windows ([04-30, 05-17) and [05-15, 06-02))
const BOUNDARY = so(1, 'start', '2026-05-15T20:00:00Z')

describe('loadCanonicalRows', () => {
  it('issues one sound-off query per window, each ordered by id, with no deleted_at filter', async () => {
    const f = fakeWith([BOUNDARY])
    await loadCanonicalRows(f.client, SA, [W1, W2])
    const q = f.soundoffRequests('canonical')
    expect(q).toHaveLength(2)
    for (const r of q) {
      expect(r.orders).toContain('id')
      expect(r.filters.some(([op, a]) => op === 'is' && a[0] === 'deleted_at')).toBe(false)
      expect(r.filters.find(([op, a]) => op === 'eq' && a[0] === 'sa_id')?.[1][1]).toBe(SA)
    }
    expect(q.map((r) => r.filters.find(([op, a]) => op === 'gte' && a[0] === 'submitted_at')?.[1][1]))
      .toEqual(['2026-04-30T00:00:00Z', '2026-05-15T00:00:00Z'])
  })

  it('a row in the pad overlap of two windows appears ONCE; deleted rows ARE kept; other SAs are not read; the result is in id order', async () => {
    const trashed = so(3, 'end', '2026-05-16T01:00:00Z', { deleted_at: '2026-05-17T00:00:00Z' })
    const f = fakeWith([so(9, 'start', '2026-05-10T00:00:00Z'), trashed, BOUNDARY, so(7, 'end', '2026-05-10T09:00:00Z', { sa_id: 'someone-else' })])
    const all = await loadCanonicalRows(f.client, SA, [W1, W2])
    expect(all.map((r) => r.id)).toEqual([uid(1), uid(3), uid(9)])
    expect(all.find((r) => r.id === uid(3))?.deleted_at).toBe('2026-05-17T00:00:00Z')
  })

  it('pages past 1,000 rows with a unique order (the silent PostgREST ceiling would otherwise drop the tail)', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => so(100 + i, 'start', new Date(Date.UTC(2026, 4, 6, 0, i)).toISOString()))
    const f = fakeWith(rows)
    expect(await loadCanonicalRows(f.client, SA, [W1])).toHaveLength(1001)
    expect(f.soundoffRequests('canonical').map((r) => r.range)).toEqual([[0, 999], [1000, 1999]])
  })

  it('throws when a page fails — including the SECOND page of a window', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => so(100 + i, 'start', new Date(Date.UTC(2026, 4, 6, 0, i)).toISOString()))
    await expect(loadCanonicalRows(fakeWith(rows, { failWhen: (q) => q.kind === 'canonical' && q.range?.[0] === 1000 }).client, SA, [W1])).rejects.toThrow()
    await expect(loadCanonicalRows(fakeWith([BOUNDARY], { failWhen: (q) => q.kind === 'canonical' }).client, SA, [W1, W2])).rejects.toThrow()
  })
})

describe('loadContext', () => {
  const T = so(1, 'start', '2026-05-06T00:00:00Z')

  it('reads the target once, then one canonical query per affected window', async () => {
    const f = fakeWith([T, so(2, 'end', '2026-05-06T10:00:00Z'), so(3, 'end', '2026-05-07T10:00:00Z', { deleted_at: '2026-05-08T00:00:00Z' })])
    const c = await loadContext(f.client, { soundoffId: uid(1), proposedAt: null })
    expect(c.state).toBe('ok')
    if (c.state !== 'ok') return
    expect(c.ctx.windows).toEqual([W1])
    expect(c.ctx.all.map((r) => r.id)).toEqual([uid(1), uid(2), uid(3)])   // deleted row included
    expect(c.ctx.target).toBe(c.ctx.all[0])                                  // the target is taken FROM the canonical set
    expect(c.ctx.timestamps).toEqual(['2026-05-06T00:00:00Z'])
    expect([f.soundoffRequests('target').length, f.soundoffRequests('canonical').length]).toEqual([1, 1])
  })

  it('a time kind uses the OLD and the NEW instant: both windows are read', async () => {
    const f = fakeWith([so(1, 'start', '2026-05-14T00:00:00Z')])
    const c = await loadContext(f.client, { soundoffId: uid(1), proposedAt: '2026-05-16T00:00:00Z' })
    expect(c.state === 'ok' && c.ctx.windows).toEqual([W1, W2])
    expect(c.state === 'ok' && c.ctx.timestamps).toEqual(['2026-05-14T00:00:00Z', '2026-05-16T00:00:00Z'])
    expect(f.soundoffRequests('canonical')).toHaveLength(2)
  })

  it('a missing or deleted target is not_open (with the row when there is one)', async () => {
    expect(await loadContext(fakeWith([T]).client, { soundoffId: uid(99), proposedAt: null })).toEqual({ state: 'not_open', target: null })
    const gone = { ...T, deleted_at: '2026-05-07T00:00:00Z' }
    expect(await loadContext(fakeWith([gone]).client, { soundoffId: uid(1), proposedAt: null })).toEqual({ state: 'not_open', target: gone })
  })

  it('a target outside every SA period window is not_open', async () => {
    expect((await loadContext(fakeWith([so(1, 'start', '2025-01-06T00:00:00Z')]).client, { soundoffId: uid(1), proposedAt: null })).state).toBe('not_open')
  })

  it.each([
    ['the target read', (q: { table: string; kind: string | null }) => q.kind === 'target'],
    ['the periods read', (q: { table: string; kind: string | null }) => q.table === 'payroll_periods'],
    ['a sound-off window read', (q: { table: string; kind: string | null }) => q.kind === 'canonical'],
  ])('a failed %s is unavailable, never not_open', async (_name, failWhen) => {
    const c = await loadContext(fakeWith([T], { failWhen }).client, { soundoffId: uid(1), proposedAt: null })
    expect(c.state).toBe('unavailable')
  })

  it('a LOST target read (status 0, no error) is unavailable, never not_open', async () => {
    const c = await loadContext(fakeWith([T], { lostWhen: (q) => q.kind === 'target' }).client, { soundoffId: uid(1), proposedAt: null })
    expect(c.state).toBe('unavailable')
  })

  it('a failed SECOND page of a window is unavailable', async () => {
    const filler = Array.from({ length: 1000 }, (_, i) => so(100 + i, 'end', new Date(Date.UTC(2026, 4, 7, 0, i)).toISOString()))
    const f = fakeWith([T, ...filler], { failWhen: (q) => q.kind === 'canonical' && q.range?.[0] === 1000 })
    expect((await loadContext(f.client, { soundoffId: uid(1), proposedAt: null })).state).toBe('unavailable')
  })

  it('a client that REJECTS (network) is unavailable', async () => {
    const f = fakeWith([T])
    const boom = { from: () => { throw new Error('network down') } } as never
    expect((await loadContext(boom, { soundoffId: uid(1), proposedAt: null })).state).toBe('unavailable')
    expect(f.requests).toHaveLength(0)
  })

  it('the target moved between the first read and the window read -> unavailable (never proceeds on the first read)', async () => {
    const f = fakeWith([T], { intercept: (q) => (q.kind === 'canonical' ? [{ ...T, submitted_at: '2026-05-06T03:00:00Z' }] : undefined) })
    const c = await loadContext(f.client, { soundoffId: uid(1), proposedAt: null })
    expect(c).toMatchObject({ state: 'unavailable', message: expect.stringContaining('changed while checking') })
  })

  it('the target was trashed or vanished between the two reads -> unavailable', async () => {
    const trashed = fakeWith([T], { intercept: (q) => (q.kind === 'canonical' ? [{ ...T, deleted_at: '2026-05-06T04:00:00Z' }] : undefined) })
    expect((await loadContext(trashed.client, { soundoffId: uid(1), proposedAt: null })).state).toBe('unavailable')
    const vanished = fakeWith([T], { intercept: (q) => (q.kind === 'canonical' ? [] : undefined) })
    expect((await loadContext(vanished.client, { soundoffId: uid(1), proposedAt: null })).state).toBe('unavailable')
  })

  it('NO SECOND READ: any sound-off query beyond the planned target + one-per-window is poisoned, and the context never reflects it', async () => {
    const POISON = so(666, 'start', '2026-05-06T01:00:00Z')
    const planned = 2   // target + 1 window
    const f = fakeWith([T], { intercept: (q) => (q.kind !== 'batch' && q.ordinal > planned ? [T, POISON] : undefined) })
    const c = await loadContext(f.client, { soundoffId: uid(1), proposedAt: null })
    expect(c.state === 'ok' && c.ctx.all.map((r) => r.id)).toEqual([uid(1)])
    expect(f.soundoffRequests('target').length + f.soundoffRequests('canonical').length).toBe(planned)
  })
})
