import { describe, it, expect, vi, beforeEach } from 'vitest'

const update = vi.hoisted(() => vi.fn())
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => {}) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ update: (v: unknown) => { update(v); return { eq: async () => ({ error: null }) } } }),
  }),
}))

import { setDetachmentPromotionOrderDate } from '../actions'

beforeEach(() => update.mockClear())

describe('setDetachmentPromotionOrderDate year range', () => {
  it('rejects the partial years a date input emits mid-typing and years outside 2000-2100, without writing', async () => {
    for (const d of ['0002-08-16', '0020-08-16', '0202-08-16', '1999-12-31', '2101-01-01']) {
      const res = await setDetachmentPromotionOrderDate('d1', d)
      expect(res).toEqual({ error: expect.stringContaining('2000') })
    }
    expect(update).not.toHaveBeenCalled()
  })
  it('rejects impossible calendar dates', async () => {
    expect('error' in (await setDetachmentPromotionOrderDate('d1', '2026-02-30'))).toBe(true)
    expect(update).not.toHaveBeenCalled()
  })
  it('saves a valid date, and null / blank clears it', async () => {
    expect(await setDetachmentPromotionOrderDate('d1', '2026-08-16')).toEqual({ ok: true })
    expect(update).toHaveBeenLastCalledWith({ promotion_order_date: '2026-08-16' })
    expect(await setDetachmentPromotionOrderDate('d1', null)).toEqual({ ok: true })
    expect(update).toHaveBeenLastCalledWith({ promotion_order_date: null })
    expect(await setDetachmentPromotionOrderDate('d1', '  ')).toEqual({ ok: true })
    expect(update).toHaveBeenLastCalledWith({ promotion_order_date: null })
  })
})
