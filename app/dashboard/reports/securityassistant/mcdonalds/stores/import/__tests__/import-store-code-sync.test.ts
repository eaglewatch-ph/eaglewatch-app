import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Store-code sync (migration 20261127100000): a trigger on mcdo_stores moves the linked detachment's copy of a recoded store's code in the SAME statement.
// The import confirm is one database function (mcdo_import_commit), so the app sends the recode as part of the store's write and never touches detachments
// (the sync inside the function is proved by pgTAP `committed`); a refused call moves nothing.
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, fn: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/audit-log', async (orig) => ({
  ...(await orig<object>()),
  logAuditEvent: vi.fn(async () => {}),
  resolveAuditContext: vi.fn(async () => ({ actor: { id: 'u1', email: 'Admin@pgtap.test', role: 'admin' }, ip: '203.0.113.9', userAgent: 'test-agent' })),
}))
vi.mock('@/lib/admin-rbac/require', async (orig) => ({ ...(await orig<object>()), requireSectionEdit: async () => ({ ok: true }) }))
// The notice delivery is the outbox's (notice-outbox.test.ts proves it); here only that the action asks for it.
vi.mock('@/lib/mcdo-stores/import/notice-outbox', () => ({
  deliverImportNotices: vi.fn(async () => ({ outcome: 'done', failed: 0 })),
  sweepImportNotices: vi.fn(async () => ({ rows: 0 })),
}))
vi.mock('@/lib/mcdo-stores/derived', () => ({ resolveDerivedForDetachments: async () => new Map() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) c[m] = () => c
      c.single = async () => ({ data: { status: 'active', roles: ['admin'] } })
      return c
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeAdmin() }))

import { db, resetDb, fakeAdmin, fileRow, storeRow, stagePreview, importCalls } from './fake-import-admin'
import { commitImport } from '../actions'
import { conflictSeen } from '@/lib/mcdo-stores/import/types'

const row = (o: Record<string, unknown> = {}) => fileRow({ store_code: '1064', store_name: 'Monumento', ...o })
const store = (o: Record<string, unknown> = {}) => storeRow({ id: 's1', store_code: '1036', store_name: 'Monumento', detachment_id: 'det-1', ...o })
const commit = (extra: Record<string, unknown> = {}) => commitImport({ importId: 'imp1', decisions: [], confirmClose: true, closeIds: [], payloadRev: 0, ...extra } as never)
const setOf = (id = 's1') => (importCalls()[0].args.p_writes as { id: string; set: Record<string, unknown> }[]).find((w) => w.id === id)!.set

beforeEach(() => { resetDb(); vi.clearAllMocks() })
afterEach(() => vi.restoreAllMocks())

describe('commitImport: the trigger carries the copy (no detachments write at all)', () => {
  it('reopened and conflict recodes (both choices) carry the new code in the store write and make no detachments or store request', async () => {
    stagePreview([store({ closed_at: '2026-01-01T00:00:00Z' })], [row()])
    expect(await commit()).toMatchObject({ ok: true })
    expect(setOf()).toMatchObject({ store_code: '1064', closed_at: null })
    for (const take of ['mine', 'file'] as const) {
      resetDb()
      stagePreview([store({ manually_edited: true, rgm_name: 'Old' })], [row({ rgm_name: 'New' })])
      await commit({ decisions: [{ key: '1036|monumento', take, ...(take === 'file' ? { seen: conflictSeen([{ field: 'rgm_name', from: 'Old', to: 'New' }]) } : {}) }] })
      // the code is identity tracking: written for BOTH choices; only take-file moves the content
      expect(setOf()).toMatchObject({ store_code: '1064', ...(take === 'file' ? { rgm_name: 'New', manually_edited: false } : {}) })
      expect(db.calls.filter((c) => c.table === 'detachments' || c.table === 'mcdo_stores')).toEqual([])
    }
  })

  // Failure caught (#2842): the commit's error line carried the database's own message to the admin's screen and the log; and a refused call was
  // reported as "1 row(s) failed" with part of the import possibly applied.
  it('a refused call: the fixed NOTHING text, no detachments write, the stores untouched, and no database message on the screen or in the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    stagePreview([store()], [row()])
    db.script.push(() => ({ data: null, error: { code: '23514', message: 'new row for relation "mcdo_stores" violates check constraint "secret_detail"' }, status: 400 }))
    const res = await commit()
    expect(res).toEqual({ error: 'The import did not go through, so nothing was imported. Please try again.' })
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret_detail')
    expect(db.stores[0].store_code).toBe('1036')
    expect(db.calls.filter((c) => c.table === 'detachments')).toEqual([])
  })
})
