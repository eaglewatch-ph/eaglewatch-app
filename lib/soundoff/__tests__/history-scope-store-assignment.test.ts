// history_scope_includes_store_assignment_only_sa: an SA whose ONLY access is an sa_store_assignments row (no detachment_supervisors
// row, no head client) must SEE and (own-site) WRITE the rows of that store. The History page takes both its read scope and its
// write identity from loadHistoryScopeDetachmentIds, so the loader must answer from the same DB helper the INSERT policy uses.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))

import { loadHistoryScopeDetachmentIds, resolveHistoryDetachmentIds } from '../history-filter'
import { soundoffWriteRight, type WriteDeps, type WriteRow } from '../staff-write-access'
import { sessionControls } from '../session-controls'

const D_STORE = 'd-store-assigned'

// Only the store-assignment arm of viewer_scope_detachment_ids() answers; no coverage.
const session = {
  rpc: vi.fn(async (fn: string) => (fn === 'viewer_scope_detachment_ids' ? { data: [D_STORE], error: null } : { data: [], error: null })),
  from: () => { throw new Error('the loader must not read detachment_supervisors / employees any more') },
}

const row: WriteRow = {
  id: 'so-1', guard_id: 'g1', type: 'start', detachment_id: D_STORE, submitted_at: '2026-09-22T04:00:00Z',
  submitted_by: 'guard-user', filed_on_behalf: false,
}
const deps: WriteDeps = {
  anchorOf: async () => ({ workDate: '2026-09-22', anchorDetachmentId: D_STORE }),
  covers: async () => false,
  deleteCells: async () => [{ detachmentId: D_STORE, workDate: '2026-09-22' }],
}

describe('a store-assignment-only SA through the History scope chain', () => {
  it('the scope keeps the detachment, the write identity carries it, and the delete right is own-site', async () => {
    const scope = await loadHistoryScopeDetachmentIds(session, 'sa-1')
    expect(scope.assigned).toEqual([D_STORE])
    expect(scope.scoped).toEqual([D_STORE])

    // The page's filter resolution keeps it (no filters; scoped viewer).
    expect(resolveHistoryDetachmentIds({
      clientDetachments: [], saDetachmentIds: null, scopedDetachmentIds: scope.scoped,
    })).toEqual([D_STORE])

    // The page's write identity: ownSiteIds = scope.assigned.
    const identity = { userId: 'sa-1', active: true, roles: ['sa'], ownSiteIds: scope.assigned }
    expect(await soundoffWriteRight(identity, row, deps, 'edit')).toBe('own-site')
    expect(await soundoffWriteRight(identity, row, deps, 'delete')).toBe('own-site')

    // ... and the session is bulk-selectable (item 30: own-site legs are bulk-trashable; the action re-checks each row).
    const rights = new Map([['so-1', { edit: 'own-site' as const, delete: 'own-site' as const }]])
    expect(sessionControls({ start: { id: 'so-1' }, end: null, day_off: null }, rights).bulkSelectable).toBe(true)
  })
})
