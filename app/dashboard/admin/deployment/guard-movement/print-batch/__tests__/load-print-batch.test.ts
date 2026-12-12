import { describe, expect, it, vi } from 'vitest'
import { loadAoPrintBatch } from '../../[id]/print/load-print-data'

const ok = (id: string) => ({ ok: true as const, props: { report: { id } } as never })

describe('loadAoPrintBatch', () => {
  it('keeps the resolved order and turns a failed load into a reported row', async () => {
    const load = vi.fn(async (_s: unknown, id: string) => (id === 'b' ? { ok: false as const, message: 'Order not found.' } : ok(id)))
    const r = await loadAoPrintBatch({}, [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c' }], 8, load)
    expect(r.docs.map((d) => d.id)).toEqual(['a', 'c'])
    expect(r.failed).toEqual([{ id: 'b', reason: 'Order not found.', label: 'B' }])
  })

  it('a loader that THROWS does not abort the rest and never leaks its text', async () => {
    const load = vi.fn(async (_s: unknown, id: string) => {
      if (id === 'b') throw new Error('connection reset by peer at 10.0.0.1')
      return ok(id)
    })
    const r = await loadAoPrintBatch({}, [{ id: 'a' }, { id: 'b' }, { id: 'c' }], 8, load)
    expect(r.docs.map((d) => d.id)).toEqual(['a', 'c'])
    expect(r.failed).toEqual([{ id: 'b', reason: 'Could not load this order.' }])
  })

  it('never has more than `concurrency` loads in flight (8 by default) and still loads every row once', async () => {
    let inflight = 0, peak = 0
    const load = vi.fn(async (_s: unknown, id: string) => {
      inflight++; peak = Math.max(peak, inflight)
      await new Promise((r) => setTimeout(r, 2))
      inflight--
      return ok(id)
    })
    const rows = Array.from({ length: 40 }, (_, i) => ({ id: `r${i}` }))
    const r = await loadAoPrintBatch({}, rows, undefined, load)
    expect(r.docs).toHaveLength(40)
    expect(load).toHaveBeenCalledTimes(40)
    expect(peak).toBe(8)
    expect(r.docs.map((d) => d.id)).toEqual(rows.map((x) => x.id))
  })

  it('no rows → no loads', async () => {
    const load = vi.fn()
    expect(await loadAoPrintBatch({}, [], 8, load as never)).toEqual({ docs: [], failed: [] })
    expect(load).not.toHaveBeenCalled()
  })
})
