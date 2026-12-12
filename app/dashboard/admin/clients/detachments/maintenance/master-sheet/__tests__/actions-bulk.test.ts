import { afterEach, describe, expect, it, vi } from 'vitest'

// Failure caught: a bulk confirm checks "still an exact match" once, then pairs row by row; a newer successful read that renames or merges a row in
// between ("Alpha" -> "Alpha / Beta") still passes the database's live-and-unique check, so the old exact match was paired without a review. The
// database refuses a pair whose expected run is no longer the newest one (master_sheet_run_stale); the action sends that pair and the rest back for review.
let newestRun = 'run-1'
const rpc = vi.fn(async (_fn: string, args: { p_expected_run_id?: string }) =>
  args.p_expected_run_id !== undefined && args.p_expected_run_id !== newestRun ? { error: { code: 'P0001', message: 'master_sheet_run_stale' } } : { error: null })
const revalidatePath = vi.hoisted(() => vi.fn())
vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc }) }))
// master_sheet_runs: one run started inside the last minute (the Check now cooldown).
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => ({ select: () => ({ gte: () => ({ limit: async () => ({ data: [{ id: 'run-1' }] }) }) }) }) }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true, access: { userId: 'u1' } }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ canViewSection: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'slow down' }) }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { detachment: {} }, logAuditEventChecked: vi.fn() }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => [] }))
vi.mock('@/lib/master-sheet/links', () => ({ loadAllLinks: async () => [] }))
vi.mock('@/lib/master-sheet/snapshot', () => ({ loadLatestRun: async () => ({ run: null, lastOk: { id: 'run-1' }, rows: [] }), readAndSnapshot: vi.fn() }))
vi.mock('@/lib/master-sheet/pairing', async (orig) => ({
  ...(await orig<typeof import('@/lib/master-sheet/pairing')>()),
  suggestPairs: () => [
    { sheetRowId: 'R1', sheetName: 'Alpha', confidence: 'exact', candidates: [{ id: 'dA', name: 'Alpha' }] },
    { sheetRowId: 'R2', sheetName: 'Beta', confidence: 'exact', candidates: [{ id: 'dB', name: 'Beta' }] },
  ],
}))

import { checkNow, confirmPairs } from '../actions'

afterEach(() => { vi.clearAllMocks(); newestRun = 'run-1' })

describe('confirmPairs bulk', () => {
  const pairs = [{ sheetRowId: 'R1', detachmentId: 'dA' }, { sheetRowId: 'R2', detachmentId: 'dB' }]

  it('pairs every exact match, each carrying the read it came from, while no newer read has arrived', async () => {
    expect(await confirmPairs(pairs, 'bulk')).toEqual({ ok: true, paired: 2, skipped: [] })
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(rpc.mock.calls.every(([, a]) => a.p_expected_run_id === 'run-1')).toBe(true)
  })

  it('a newer read arriving mid-run: the database refuses the pair and the action reports it, and the rest, for review', async () => {
    rpc.mockImplementationOnce(async () => ({ error: null })).mockImplementationOnce(async () => ({ error: { code: 'P0001', message: 'master_sheet_run_stale' } }))
    expect(await confirmPairs(pairs, 'bulk')).toEqual({ ok: true, paired: 1, skipped: ['R2'] })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('a manual pair sends no expected run (the picked target is the staff member\'s own decision)', async () => {
    newestRun = 'run-2'
    expect(await confirmPairs([pairs[0]], 'manual')).toEqual({ ok: true, paired: 1, skipped: [] })
    expect(rpc.mock.calls[0][1]).not.toHaveProperty('p_expected_run_id')
  })
})

// Failure caught (#2916 R1-B1): the page no longer refreshes after Check now, so a click refused by the one-minute cooldown (another editor or the cron
// just read the sheet) left a stale tab on its old Last read, counts and lists. The refusal itself must re-render the page.
describe('checkNow cooldown', () => {
  it('a check refused because the sheet was just read still re-renders the page with that read', async () => {
    expect(await checkNow()).toEqual({ error: 'The sheet was read less than a minute ago — wait a moment.' })
    expect(revalidatePath).toHaveBeenCalledTimes(1)
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/admin/clients/detachments/maintenance/master-sheet')
  })
})
