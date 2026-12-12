import { describe, expect, it, vi } from 'vitest'
import { loadRecentAutoClosures } from '../auto-close-closures'

// Synthetic rows. A chainable, thenable fake of the PostgREST builder per table.
type Reply = { data: unknown; error: { code?: string; message: string } | null }

function builder(reply: Reply, log: Array<[string, unknown[]]> = []) {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'gte', 'order', 'in', 'range']) {
    b[m] = (...args: unknown[]) => { log.push([m, args]); return b }
  }
  b.then = (resolve: (r: Reply) => unknown) => resolve(reply)
  return b
}

const TODAY = '2026-11-10'

function fake(closures: Reply, stores: Reply = { data: [], error: null }) {
  const log: Array<[string, unknown[]]> = []
  const from = vi.fn((table: string) => {
    if (table === 'detachment_auto_closures') return builder(closures, log)
    if (table === 'detachments') return builder(stores)
    throw new Error(`unexpected table ${table}`)
  })
  return { sb: { from } as never, log }
}

describe('loadRecentAutoClosures', () => {
  it('joins store names and keeps newest-first order', async () => {
    const { sb } = fake(
      { data: [
        { id: 2, detachment_id: 'd2', last_end: '2026-10-30', closed_at: '2026-11-09T18:30:00Z' },
        { id: 1, detachment_id: 'd1', last_end: '2026-10-20', closed_at: '2026-11-02T18:30:00Z' },
      ], error: null },
      { data: [{ id: 'd1', name: 'Alpha' }, { id: 'd2', name: 'Beta' }], error: null },
    )
    const r = await loadRecentAutoClosures(sb, TODAY)
    expect(r).toEqual({
      state: 'ok',
      rows: [
        { id: 2, detachmentId: 'd2', name: 'Beta', lastEnd: '2026-10-30', closedAt: '2026-11-09T18:30:00Z' },
        { id: 1, detachmentId: 'd1', name: 'Alpha', lastEnd: '2026-10-20', closedAt: '2026-11-02T18:30:00Z' },
      ],
    })
  })

  it('limits to the last 30 PHT days', async () => {
    const { sb, log } = fake({ data: [], error: null })
    await loadRecentAutoClosures(sb, TODAY)
    // 30 days before 2026-11-10 is 2026-10-11, PHT midnight = 16:00Z the day before.
    expect(log).toContainEqual(['gte', ['closed_at', '2026-10-10T16:00:00.000Z']])
  })

  it.each(['PGRST205', '42P01'])('reports not_installed when the table does not exist (%s)', async (code) => {
    const { sb } = fake({ data: null, error: { code, message: 'missing' } })
    expect(await loadRecentAutoClosures(sb, TODAY)).toEqual({ state: 'not_installed' })
  })

  it('reports error for any other failure', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = fake({ data: null, error: { code: '42501', message: 'permission denied' } })
    expect(await loadRecentAutoClosures(sb, TODAY)).toEqual({ state: 'error' })
    spy.mockRestore()
  })

  it('reports error when the store-name read fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = fake(
      { data: [{ id: 1, detachment_id: 'd1', last_end: '2026-10-20', closed_at: '2026-11-02T18:30:00Z' }], error: null },
      { data: null, error: { code: '57014', message: 'timeout' } },
    )
    expect(await loadRecentAutoClosures(sb, TODAY)).toEqual({ state: 'error' })
    spy.mockRestore()
  })
})
