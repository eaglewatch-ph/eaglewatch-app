import { beforeEach, describe, expect, it, vi } from 'vitest'

// removePastRetentionScans: the gate, the bounded batch, the re-check against the CURRENT past-retention list, the 'retention' reason on every
// purge, and a per-row result when one row fails.
const h = vi.hoisted(() => ({
  gate: { ok: true, userId: 'u1' } as { ok: true; userId: string } | { ok: false; error: string },
  eligible: [] as number[],
  rpcError: false,
  purge: vi.fn(),
  rpc: vi.fn(),
  limit: vi.fn(),
  allowed: true,
  access: { marker: 'access' } as unknown,
  hrView: true,
}))

vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: vi.fn(async () => h.gate) }))
// The view rule of the Old Scans list (Human Resources view) is re-checked by the action itself: the list is hidden from Deployment-only editors.
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => h.access,
  canViewSection: (_a: unknown, key: string) => key === 'human-resources' && h.hrView,
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-09' }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: (fn: string, args: unknown) => { h.rpc(fn, args); return Promise.resolve(h.rpcError ? { data: null, error: { code: 'x' } } : { data: h.eligible.map((i) => ({ history_id: i, total_count: h.eligible.length })), error: null }) },
  }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => { h.limit(...a); return Promise.resolve({ allowed: h.allowed }) },
  rateLimitError: () => ({ message: 'Too many requests — wait a moment.' }),
}))
// The bulk path calls the server-only internal purge (no per-call token), never the rate-limited server action.
vi.mock('@/lib/doc201/scan-purge-server', () => ({ purgeScanHistoryUnthrottled: (...a: unknown[]) => h.purge(...a) }))

import { removePastRetentionScans } from '../scan-retention-actions'

const OLD_SCANS_DENIED = 'You do not have permission to remove old scans.'

beforeEach(() => {
  h.gate = { ok: true, userId: 'u1' }; h.eligible = [1, 2, 3]; h.rpcError = false
  h.purge.mockReset(); h.purge.mockResolvedValue({ ok: true, data: {} }); h.rpc.mockReset(); h.limit.mockReset(); h.allowed = true
  h.access = { marker: 'access' }; h.hrView = true
})

describe('removePastRetentionScans', () => {
  it('refuses an admin without 201 edit rights and touches nothing', async () => {
    h.gate = { ok: false, error: 'Read-only access for your classification' }
    expect(await removePastRetentionScans([1])).toEqual({ error: 'Read-only access for your classification' })
    expect(h.rpc).not.toHaveBeenCalled(); expect(h.purge).not.toHaveBeenCalled()
  })
  it('refuses an editor who cannot VIEW Human Resources (Deployment-only) before any limit token, list read or purge', async () => {
    h.hrView = false   // requireDocumentEdit passed (Deployment edit), but the Old Scans list is hidden from this admin
    expect(await removePastRetentionScans([1, 2, 3])).toEqual({ error: OLD_SCANS_DENIED })
    expect(h.limit).not.toHaveBeenCalled(); expect(h.rpc).not.toHaveBeenCalled(); expect(h.purge).not.toHaveBeenCalled()
  })
  it('the denial is the same whatever the ids are (it reveals nothing about the hidden list)', async () => {
    h.hrView = false
    expect(await removePastRetentionScans([-1, 1.5])).toEqual({ error: OLD_SCANS_DENIED })
    expect(await removePastRetentionScans([])).toEqual({ error: OLD_SCANS_DENIED })
    expect(await removePastRetentionScans([1, 99])).toEqual({ error: OLD_SCANS_DENIED })
  })
  it('a null access snapshot is denied too', async () => {
    h.access = null; h.hrView = false
    expect(await removePastRetentionScans([1])).toEqual({ error: OLD_SCANS_DENIED })
    expect(h.purge).not.toHaveBeenCalled()
  })
  it('lets an editor with Human Resources view through (HR editor, or a Deployment editor who also has HR view)', async () => {
    h.hrView = true
    expect(await removePastRetentionScans([1])).toMatchObject({ ok: true, data: { removed: 1, failed: 0 } })
    expect(h.purge).toHaveBeenCalledWith(1, 'retention')
  })
  it('takes the rate limit ONCE for the whole batch, however many ids', async () => {
    h.eligible = [1, 2, 3, 4, 5]
    const res = await removePastRetentionScans([1, 2, 3, 4, 5])
    expect(res).toMatchObject({ ok: true, data: { removed: 5, failed: 0 } })
    expect(h.limit).toHaveBeenCalledTimes(1)
    expect(h.limit).toHaveBeenCalledWith('default_server_action', 'user:u1', { userId: 'u1', resourceType: 'doc201_scan_history' })
    expect(h.purge).toHaveBeenCalledTimes(5)
  })
  it('a rate-limited bulk call purges nothing and does not even read the retention list', async () => {
    h.allowed = false
    expect(await removePastRetentionScans([1, 2, 3])).toEqual({ error: 'Too many requests — wait a moment.' })
    expect(h.purge).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('purges every picked, eligible row with reason retention', async () => {
    const res = await removePastRetentionScans([1, 2])
    expect(res).toEqual({ ok: true, data: { rows: [{ id: 1, ok: true }, { id: 2, ok: true }], removed: 2, failed: 0 } })
    expect(h.purge).toHaveBeenCalledTimes(2)
    expect(h.purge).toHaveBeenNthCalledWith(1, 1, 'retention'); expect(h.purge).toHaveBeenNthCalledWith(2, 2, 'retention')
    expect(h.rpc).toHaveBeenCalledWith('doc201_scan_retention_candidates', expect.objectContaining({ p_years: 5, p_today: '2026-11-09' }))
  })
  it('never purges an id that is not on the current past-retention list', async () => {
    const res = await removePastRetentionScans([1, 99])
    expect(h.purge).toHaveBeenCalledTimes(1); expect(h.purge).toHaveBeenCalledWith(1, 'retention')
    expect(res).toMatchObject({ ok: true, data: { removed: 1, failed: 1 } })
    expect((res as any).data.rows[1]).toEqual({ id: 99, ok: false, error: 'This scan is no longer past the retention period.' })
  })
  it('a partial failure is reported per row and does not stop the rest', async () => {
    h.purge.mockResolvedValueOnce({ error: 'Could not remove the file — try again.' }).mockResolvedValue({ ok: true, data: {} })
    const res = await removePastRetentionScans([1, 2, 3])
    expect(h.purge).toHaveBeenCalledTimes(3)
    expect(res).toEqual({ ok: true, data: { rows: [{ id: 1, ok: false, error: 'Could not remove the file — try again.' }, { id: 2, ok: true }, { id: 3, ok: true }], removed: 2, failed: 1 } })
  })
  it('validates the batch: empty, too many, not an id', async () => {
    expect('error' in (await removePastRetentionScans([]))).toBe(true)
    expect('error' in (await removePastRetentionScans(Array.from({ length: 26 }, (_, i) => i + 1)))).toBe(true)
    expect('error' in (await removePastRetentionScans([1.5]))).toBe(true)
    expect('error' in (await removePastRetentionScans([-1]))).toBe(true)
    expect(h.purge).not.toHaveBeenCalled()
  })
  it('a failed list check removes nothing', async () => {
    h.rpcError = true
    expect('error' in (await removePastRetentionScans([1]))).toBe(true)
    expect(h.purge).not.toHaveBeenCalled()
  })
})
