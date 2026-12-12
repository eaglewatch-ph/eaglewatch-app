import { describe, it, expect, vi, beforeEach } from 'vitest'
// storageFrom / from record their argument: this route is the ONLY place a renewal scan is deleted, so the
// tests must see WHICH bucket it deletes from and WHICH table it logs to (a typo in either must go red).
const h = vi.hoisted(() => ({ rpc: vi.fn(), remove: vi.fn(), insert: vi.fn(), storageFrom: vi.fn(), from: vi.fn() }))
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: (sb: unknown, req: Request) => unknown) => (req: Request) =>
    handler({
      rpc: h.rpc,
      storage: { from: (bucket: string) => { h.storageFrom(bucket); return { remove: h.remove } } },
      from: (table: string) => { h.from(table); return { insert: h.insert } },
    }, req),
}))
import { GET } from '../route'
const run = () => GET(new Request('http://x/api/cron/renewal-scan-sweep')) as unknown as Promise<Record<string, unknown>>
const names = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `renewals/e/t/${i}.pdf`, created_at: '2026-10-01T00:00:00Z' }))
beforeEach(() => { vi.clearAllMocks(); h.insert.mockResolvedValue({ error: null }) })

describe('renewal-scan-sweep route', () => {
  it('asks for 48h / 500 and logs a zero run', async () => {
    h.rpc.mockResolvedValue({ data: [], error: null })
    expect(await run()).toEqual({ candidates: 0, deleted: 0, dropped: 0, failures: [] })
    expect(h.rpc).toHaveBeenCalledWith('get_orphan_renewal_scans', { older_than_hours: 48, limit_n: 500 })
    expect(h.insert).toHaveBeenCalledWith({ folder: 'employee-documents/renewals', deleted_count: 0, deleted_bytes: null })
    expect(h.from).toHaveBeenCalledWith('storage_cleanup_log')
  })
  it('removes in batches of 100', async () => {
    h.rpc.mockResolvedValue({ data: names(150), error: null })
    h.remove.mockImplementation(async (p: string[]) => ({ data: p.map((name) => ({ name })), error: null }))
    expect(await run()).toMatchObject({ candidates: 150, deleted: 150 })
    expect(h.remove.mock.calls.map((c) => c[0].length)).toEqual([100, 50])
    // The deletes go to the employee-documents bucket, and only to it.
    expect(h.storageFrom.mock.calls.map((c) => c[0])).toEqual(['employee-documents', 'employee-documents'])
    expect(h.insert).toHaveBeenCalledWith({ folder: 'employee-documents/renewals', deleted_count: 150, deleted_bytes: null })
    expect(h.from.mock.calls.map((c) => c[0])).toEqual(['storage_cleanup_log'])
  })
  it('a failed batch → degraded, the other batch still runs', async () => {
    h.rpc.mockResolvedValue({ data: names(150), error: null })
    h.remove.mockResolvedValueOnce({ data: null, error: { message: 'boom' } }).mockResolvedValueOnce({ data: names(50), error: null })
    const res = await run()
    expect(res).toMatchObject({ candidates: 150, deleted: 50, degraded: true, failures: ['batch 1: boom'] })
    // Batch 2 still ran after batch 1 failed, and the log row counts only what really went.
    expect(h.remove).toHaveBeenCalledTimes(2)
    expect(h.remove.mock.calls.map((c) => c[0].length)).toEqual([100, 50])
    expect(h.insert).toHaveBeenCalledWith({ folder: 'employee-documents/renewals', deleted_count: 50, deleted_bytes: null })
    // The first failure's text reaches the cron-health detail (the failures array is not what an operator sees).
    expect(String(res.degraded_detail)).toMatch(/1 batch/)
    expect(String(res.degraded_detail)).toContain('batch 1: boom')
  })
  it('never sends a name outside renewals/ to remove (defence in depth)', async () => {
    h.rpc.mockResolvedValue({ data: [{ name: 'emp-1/nbi.pdf', created_at: 'x' }, ...names(1)], error: null })
    h.remove.mockResolvedValue({ data: [{}], error: null })
    const res = await run()
    expect(h.remove.mock.calls.flatMap((c) => c[0])).toEqual(['renewals/e/t/0.pdf'])
    // The refused name is counted, not silently lost: candidates are what was sent, dropped what was refused.
    expect(res).toMatchObject({ candidates: 1, dropped: 1 })
  })
  it('an rpc error throws (cron-health records failed)', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'denied' } })
    await expect(run()).rejects.toThrow(/rpc: denied/)
  })
  it('a failed log insert → degraded', async () => {
    h.rpc.mockResolvedValue({ data: [], error: null }); h.insert.mockResolvedValue({ error: { message: 'x' } })
    expect(await run()).toMatchObject({ degraded: true })
  })
})
