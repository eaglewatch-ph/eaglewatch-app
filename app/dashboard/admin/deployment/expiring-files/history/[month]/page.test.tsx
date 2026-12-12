import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  denied: false,
  load: vi.fn(async (..._a: unknown[]) => ({ state: 'ok', marker: {}, total: 0, rows: [], page: 1 }) as unknown),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSection: async (key: string) => {
    if (h.denied) throw new Error(`redirect:/dashboard (${key})`)
    return { userId: 'u1' }
  },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { name: 'Alpha' }, error: null }) }) }) }) }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-05' }))
vi.mock('@/lib/doc201/month-end-list', async () => {
  const actual = await vi.importActual<typeof import('@/lib/doc201/month-end-list')>('@/lib/doc201/month-end-list')
  return { ...actual, loadMonthEndListPage: h.load }
})
vi.mock('./MonthEndListTable', () => ({ default: () => null }))

import Page from './page'

beforeEach(() => { h.denied = false; h.load.mockClear() })

describe('month-end list page', () => {
  it('a non-deployment admin is redirected before anything is read [catches: the page reachable without the section gate]', async () => {
    h.denied = true
    await expect(Page({ params: Promise.resolve({ month: '2026-11' }), searchParams: Promise.resolve({}) })).rejects.toThrow('redirect:/dashboard (deployment)')
    expect(h.load).not.toHaveBeenCalled()
  })

  it('hands the loader the parsed filters and the request PHT date; a bad month never reaches it', async () => {
    const tree: any = await Page({ params: Promise.resolve({ month: '2026-11' }), searchParams: Promise.resolve({ doc: 'lesc', page: '2', det: ['11111111-1111-4111-8111-111111111111'] }) })
    expect(h.load).toHaveBeenCalledWith(expect.anything(), '2026-11', expect.objectContaining({ docs: ['lesc'], page: 2, detachmentId: '11111111-1111-4111-8111-111111111111' }), '2026-12-05')
    expect(tree.props.children.props.detachmentLabel).toBe('Alpha')
    h.load.mockClear()
    const bad: any = await Page({ params: Promise.resolve({ month: '2026-13' }), searchParams: Promise.resolve({}) })
    expect(h.load).not.toHaveBeenCalled()
    expect(bad.props.children.props.result).toEqual({ state: 'no_list', reason: 'invalid' })
  })
})
