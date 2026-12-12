import { describe, it, expect } from 'vitest'
import { hiddenSoundoffDetachments, liveIdofDetachments } from '../soundoffs-hidden'
import type { IdofEntry } from '@/types/master-lists'

const none = new Set<string>()

describe('hiddenSoundoffDetachments', () => {
  it('flags a terminated detachment with a soundoff as terminated', () => {
    const statusById = new Map([['d1', 'terminated']])
    const result = hiddenSoundoffDetachments(['d1'], statusById, none, none)
    expect(result).toEqual([{ detachmentId: 'd1', reason: 'terminated' }])
  })

  it('flags an active detachment with no IDOF rows at all as no_idof', () => {
    const statusById = new Map([['d2', 'operational']])
    const result = hiddenSoundoffDetachments(['d2'], statusById, none, none)
    expect(result).toEqual([{ detachmentId: 'd2', reason: 'no_idof' }])
  })

  it('flags an active detachment whose IDOF rows exist but net to zero as idof_zero', () => {
    // The Hilario shape: rows on file, none live → the grid hides it, and the
    // old row-existence check was blind to it for a month.
    const statusById = new Map([['d-zero', 'single_post']])
    const result = hiddenSoundoffDetachments(['d-zero'], statusById, new Set(['d-zero']), none)
    expect(result).toEqual([{ detachmentId: 'd-zero', reason: 'idof_zero' }])
  })

  it('excludes an active detachment with a LIVE requirement (grid renders it)', () => {
    const statusById = new Map([['d3', 'operational']])
    const result = hiddenSoundoffDetachments(['d3'], statusById, new Set(['d3']), new Set(['d3']))
    expect(result).toEqual([])
  })

  it('treats a detachment with unknown status (not in map) as terminated', () => {
    const statusById = new Map<string, string | null>()
    const result = hiddenSoundoffDetachments(['d-unknown'], statusById, none, none)
    expect(result).toEqual([{ detachmentId: 'd-unknown', reason: 'terminated' }])
  })

  it('returns empty output for empty input', () => {
    const statusById = new Map<string, string | null>()
    const result = hiddenSoundoffDetachments([], statusById, none, none)
    expect(result).toEqual([])
  })

  it('deduplicates: same detachmentId appearing multiple times yields ONE entry', () => {
    const statusById = new Map([['d4', 'terminated']])
    const result = hiddenSoundoffDetachments(['d4', 'd4', 'd4'], statusById, none, none)
    expect(result).toHaveLength(1)
    expect(result[0]).toEqual({ detachmentId: 'd4', reason: 'terminated' })
  })

  it('handles mixed detachments correctly — flags only the hidden ones', () => {
    const statusById = new Map<string, string | null>([
      ['d-term', 'terminated'],
      ['d-no-idof', 'operational'],
      ['d-zero', 'operational'],
      ['d-ok', 'operational'],
      ['d-single', 'single_post'],
    ])
    const idofRowDetIds = new Set(['d-zero', 'd-ok', 'd-single'])
    const liveIdofDetIds = new Set(['d-ok', 'd-single'])
    const result = hiddenSoundoffDetachments(
      ['d-term', 'd-no-idof', 'd-zero', 'd-ok', 'd-single'],
      statusById,
      idofRowDetIds,
      liveIdofDetIds,
    )
    expect(result).toHaveLength(3)
    expect(result.find((r) => r.detachmentId === 'd-term')?.reason).toBe('terminated')
    expect(result.find((r) => r.detachmentId === 'd-no-idof')?.reason).toBe('no_idof')
    expect(result.find((r) => r.detachmentId === 'd-zero')?.reason).toBe('idof_zero')
    expect(result.find((r) => r.detachmentId === 'd-ok')).toBeUndefined()
    expect(result.find((r) => r.detachmentId === 'd-single')).toBeUndefined()
  })
})

// A minimal permanent IDOF row: 1 guard on the given shift every weekday.
function row(det: string, opts: { type: 'increase' | 'decrease'; shift: 'day' | 'night'; start: string; end?: string | null }): IdofEntry {
  const ds = opts.shift === 'day' ? 1 : 0
  const ns = opts.shift === 'night' ? 1 : 0
  return {
    id: `${det}-${opts.shift}-${opts.type}-${opts.start}`,
    detachment_id: det,
    shift: opts.shift,
    post_type: 'permanent',
    request_type: opts.type,
    start_date: opts.start,
    end_date: opts.end ?? null,
    hours_per_day: 12,
    mon_ds_count: ds, tue_ds_count: ds, wed_ds_count: ds, thu_ds_count: ds, fri_ds_count: ds, sat_ds_count: ds, sun_ds_count: ds,
    mon_ns_count: ns, tue_ns_count: ns, wed_ns_count: ns, thu_ns_count: ns, fri_ns_count: ns, sat_ns_count: ns, sun_ns_count: ns,
  } as unknown as IdofEntry
}

describe('liveIdofDetachments', () => {
  const today = '2026-09-07'

  it('a standing increase row makes the detachment live', () => {
    const byDet = new Map([['d1', [row('d1', { type: 'increase', shift: 'day', start: '2026-04-15' })]]])
    expect(liveIdofDetachments(['d1'], byDet, today)).toEqual(new Set(['d1']))
  })

  it('Hilario shape: the old post is end-dated AND the new post is filed as a decrease → NOT live', () => {
    const byDet = new Map([['h', [
      row('h', { type: 'increase', shift: 'day', start: '2026-04-15', end: '2026-08-04' }),
      row('h', { type: 'decrease', shift: 'night', start: '2026-08-05' }),
    ]]])
    expect(liveIdofDetachments(['h'], byDet, today).has('h')).toBe(false)
  })

  it('the corrected Hilario ledger (new post as increase) IS live', () => {
    const byDet = new Map([['h', [
      row('h', { type: 'increase', shift: 'day', start: '2026-04-15', end: '2026-08-04' }),
      row('h', { type: 'increase', shift: 'night', start: '2026-08-05' }),
    ]]])
    expect(liveIdofDetachments(['h'], byDet, today).has('h')).toBe(true)
  })

  it('a row that only starts after this week is not live yet', () => {
    const byDet = new Map([['f', [row('f', { type: 'increase', shift: 'day', start: '2026-09-20' })]]])
    expect(liveIdofDetachments(['f'], byDet, today).has('f')).toBe(false)
  })

  it('detachments with no rows are simply absent', () => {
    expect(liveIdofDetachments(['x', 'y'], new Map(), today).size).toBe(0)
  })
})
