import { describe, it, expect } from 'vitest'
import { summarizeDdoBulk, type DdoBulkItemResult } from '@/lib/ddo/bulk'

describe('summarizeDdoBulk', () => {
  it('counts generated, empty-shell sub-count, failures, and ids', () => {
    const results: DdoBulkItemResult[] = [
      { ok: true, id: 'a', detachmentId: 'd1', empty: false },
      { ok: true, id: 'b', detachmentId: 'd2', empty: true },
      { ok: false, detachmentId: 'd3', name: 'Site 3', error: 'boom' },
      { ok: true, id: 'c', detachmentId: 'd4', empty: true },
    ]
    expect(summarizeDdoBulk(results)).toEqual({
      generated: 3,
      skippedEmpty: 2,
      failed: [{ detachmentId: 'd3', name: 'Site 3', error: 'boom' }],
      ids: ['a', 'b', 'c'],
    })
  })
  it('empty input → zeroed summary', () => {
    expect(summarizeDdoBulk([])).toEqual({ generated: 0, skippedEmpty: 0, failed: [], ids: [] })
  })
  it('empty shells are still counted as generated', () => {
    const r: DdoBulkItemResult[] = [{ ok: true, id: 'x', detachmentId: 'd', empty: true }]
    const s = summarizeDdoBulk(r)
    expect(s.generated).toBe(1)
    expect(s.skippedEmpty).toBe(1)
  })
})
