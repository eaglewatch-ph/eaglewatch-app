import { describe, it, expect, vi, afterEach } from 'vitest'
import { recordGuardPageView, GUARD_DOCUMENTS_PAGE_KEY } from '@/lib/page-views'

/** Minimal PostgREST-shaped stub: supabase-js RETURNS errors, never throws. */
function clientReturning(result: { error: { code?: string; message?: string } | null }) {
  const insert = vi.fn().mockResolvedValue(result)
  return { client: { from: vi.fn(() => ({ insert })) }, insert }
}

afterEach(() => vi.restoreAllMocks())

describe('recordGuardPageView', () => {
  it('writes a plain INSERT — never an upsert, which needs a SELECT policy guards do not have', async () => {
    const { client, insert } = clientReturning({ error: null })
    const table = client.from as unknown as ReturnType<typeof vi.fn>

    const out = await recordGuardPageView(client, 'user-1', GUARD_DOCUMENTS_PAGE_KEY)

    expect(out).toBe('recorded')
    expect(table).toHaveBeenCalledWith('guard_page_views')
    expect(insert).toHaveBeenCalledTimes(1)
    // One argument only: an upsert would pass a second options object.
    expect(insert.mock.calls[0]).toHaveLength(1)
    expect(insert.mock.calls[0][0]).toMatchObject({
      user_id: 'user-1',
      page_key: GUARD_DOCUMENTS_PAGE_KEY,
    })
    expect(insert.mock.calls[0][0].view_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('treats a duplicate key as the daily-grain dedupe, not a failure, and stays quiet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { client } = clientReturning({
      error: { code: '23505', message: 'duplicate key value violates unique constraint' },
    })

    expect(await recordGuardPageView(client, 'user-1', GUARD_DOCUMENTS_PAGE_KEY)).toBe('duplicate')
    expect(warn).not.toHaveBeenCalled()
  })

  it('reports a returned RLS error instead of swallowing it (the 42501 that hid for 4 days)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { client } = clientReturning({
      error: { code: '42501', message: 'new row violates row-level security policy' },
    })

    expect(await recordGuardPageView(client, 'user-1', GUARD_DOCUMENTS_PAGE_KEY)).toBe('failed')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toBe('[page-views] insert failed')
    expect(warn.mock.calls[0][1]).toMatchObject({ pageKey: GUARD_DOCUMENTS_PAGE_KEY, code: '42501' })
  })

  it('never rethrows a transport failure — the page must still render', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const client = { from: () => ({ insert: () => Promise.reject(new Error('ECONNREFUSED')) }) }

    await expect(recordGuardPageView(client, 'user-1', GUARD_DOCUMENTS_PAGE_KEY)).resolves.toBe('failed')
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
