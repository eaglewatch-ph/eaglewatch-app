import { describe, it, expect, vi, beforeEach } from 'vitest'

const calls: Array<[string, ...unknown[]]> = []
const selectAllInChunks = vi.fn()
vi.mock('@/lib/supabase/chunked-in', () => ({
  selectAllInChunks: (...a: unknown[]) => selectAllInChunks(...a),
}))

import { findReusedPhotoSoundoffIds, loadReusedPhotoSoundoffIds } from '../photo-reuse'

const P1 = 'https://x.supabase.co/storage/v1/object/public/soundoffs/g1/a.jpg'
const P2 = 'https://x.supabase.co/storage/v1/object/public/soundoffs/g1/b.jpg'

describe('findReusedPhotoSoundoffIds', () => {
  it('flags both the carried-over row and the original when a live row of the same guard shares the URL', () => {
    const rows = [
      { id: 'end1', guard_id: 'g1', photo_url: P1 },
      { id: 'start2', guard_id: 'g1', photo_url: P1 },
    ]
    expect([...findReusedPhotoSoundoffIds(rows, rows)].sort()).toEqual(['end1', 'start2'])
  })

  it('does not flag a row against itself', () => {
    const rows = [{ id: 'a', guard_id: 'g1', photo_url: P1 }]
    expect(findReusedPhotoSoundoffIds(rows, rows).size).toBe(0)
  })

  it('does not flag when the same URL belongs to a different guard', () => {
    const displayed = [{ id: 'a', guard_id: 'g1', photo_url: P1 }]
    const live = [...displayed, { id: 'b', guard_id: 'g2', photo_url: P1 }]
    expect(findReusedPhotoSoundoffIds(displayed, live).size).toBe(0)
  })

  it('does not flag a row whose photo is null, even if other rows are null too', () => {
    const displayed = [{ id: 'a', guard_id: 'g1', photo_url: null }]
    const live = [...displayed, { id: 'b', guard_id: 'g1', photo_url: null }]
    expect(findReusedPhotoSoundoffIds(displayed, live).size).toBe(0)
  })

  it('does not flag when the other row has a different URL', () => {
    const displayed = [{ id: 'a', guard_id: 'g1', photo_url: P1 }]
    const live = [...displayed, { id: 'b', guard_id: 'g1', photo_url: P2 }]
    expect(findReusedPhotoSoundoffIds(displayed, live).size).toBe(0)
  })
})

describe('loadReusedPhotoSoundoffIds', () => {
  beforeEach(() => { selectAllInChunks.mockReset(); calls.length = 0 })

  // A chainable stand-in for the supabase query builder that records each call.
  const fakeClient = () => {
    const b: any = {}
    for (const m of ['select', 'in', 'is', 'not', 'order', 'eq', 'gte', 'lte']) {
      b[m] = (...a: unknown[]) => { calls.push([m, ...a]); return b }
    }
    return { from: (t: string) => { calls.push(['from', t]); return b } }
  }

  it('runs ONE chunked query over the distinct guards, live rows with a photo only', async () => {
    selectAllInChunks.mockImplementation(async (ids: string[], build: (c: string[]) => unknown) => {
      build(ids)
      return [{ id: 'old', guard_id: 'g1', photo_url: P1 }]
    })
    const displayed = [
      { id: 'new', guard_id: 'g1', photo_url: P1, submitted_at: '2026-10-05T04:00:00Z' },
      { id: 'new2', guard_id: 'g1', photo_url: P2, submitted_at: '2026-10-07T04:00:00Z' },
      { id: 'nophoto', guard_id: 'g2', photo_url: null, submitted_at: '2026-10-30T04:00:00Z' },
    ]
    const out = await loadReusedPhotoSoundoffIds(fakeClient(), displayed)

    expect(selectAllInChunks).toHaveBeenCalledTimes(1)
    expect(selectAllInChunks.mock.calls[0][0]).toEqual(['g1'])
    expect(calls).toContainEqual(['from', 'guard_soundoffs'])
    expect(calls).toContainEqual(['in', 'guard_id', ['g1']])
    expect(calls).toContainEqual(['is', 'deleted_at', null])
    expect(calls).toContainEqual(['not', 'photo_url', 'is', null])
    expect([...out]).toEqual(['new'])
  })

  it('bounds the read to submitted_at within 8 days either side of the displayed photo rows (so a shared URL outside the window is never fetched, hence not flagged)', async () => {
    selectAllInChunks.mockImplementation(async (ids: string[], build: (c: string[]) => unknown) => { build(ids); return [] })
    await loadReusedPhotoSoundoffIds(fakeClient(), [
      { id: 'a', guard_id: 'g1', photo_url: P1, submitted_at: '2026-10-05T04:00:00.000Z' },
      { id: 'b', guard_id: 'g1', photo_url: P2, submitted_at: '2026-10-07T04:00:00.000Z' },
      // no photo: must not widen the window
      { id: 'c', guard_id: 'g2', photo_url: null, submitted_at: '2026-12-01T04:00:00.000Z' },
    ])
    expect(calls).toContainEqual(['gte', 'submitted_at', '2026-09-27T04:00:00.000Z'])
    expect(calls).toContainEqual(['lte', 'submitted_at', '2026-10-15T04:00:00.000Z'])
  })

  it('makes no query when no displayed row has a photo', async () => {
    const out = await loadReusedPhotoSoundoffIds(fakeClient(), [{ id: 'a', guard_id: 'g1', photo_url: null, submitted_at: '2026-10-05T04:00:00Z' }])
    expect(selectAllInChunks).not.toHaveBeenCalled()
    expect(out.size).toBe(0)
  })
})
