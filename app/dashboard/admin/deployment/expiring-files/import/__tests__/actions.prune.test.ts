import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { DOC201_DOC_KEYS } from '@/lib/doc201/types'
import { makeFakeAdmin, hasCall, type Call, type RpcHandler } from './fake-admin'

const mocks = vi.hoisted(() => ({
  admin: { current: null as any },
  audit: vi.fn(),
  block: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true, access: { userId: 'u1' } })),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_name: unknown, fn: (user: unknown, ...a: any[]) => unknown) => (...a: any[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => mocks.admin.current }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: mocks.audit }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn(async () => {}) }))
vi.mock('@/lib/doc201/parse', () => ({
  parseDoc201Workbook: () => ({ rows: [], totalRows: 0, absentOptionalColumns: [], ignoredDateColumns: [] }),
}))
vi.mock('../unfinished', async (orig) => ({ ...(await orig<typeof import('../unfinished')>()), unfinishedImportBlock: mocks.block }))

import { parseDoc201Import } from '../actions'

const NOW = new Date('2026-10-30T12:00:00.000Z')
const PRUNE = 'doc201_prune_abandoned_previews'

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  mocks.audit.mockResolvedValue(undefined)
  mocks.block.mockResolvedValue(null)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks() })

function world(rpc: RpcHandler) {
  const fake = makeFakeAdmin((table, calls: Call[]) => {
    if (table === 'doc201_import_batches' && hasCall(calls, 'insert')) return { data: { id: 'new1' } }
    if (table === 'document_types') {
      if (hasCall(calls, 'in')) return { data: DOC201_DOC_KEYS.map((k) => ({ id: `t-${k}`, key: k, reminder_days: [60, 30, 7] })) }
      return { data: { id: 't-lesc' } }
    }
    return { data: null }
  }, rpc)
  mocks.admin.current = fake.admin
  return fake
}

const upload = async () => {
  const fd = new FormData()
  fd.set('file', new File([new Uint8Array([1])], 'list_20261020.xls'))
  fd.set('source', 'old_system')
  return parseDoc201Import(fd)
}
const auditActions = () => mocks.audit.mock.calls.map(([e]) => e.action)

describe('pruning abandoned previews after an upload', () => {
  it('asks the database function to do it, passing the new upload to keep and the 7-day cutoff', async () => {
    const { rpcCalls, chains } = world(() => ({ data: 2 }))
    expect(await upload()).toMatchObject({ ok: true })
    expect(rpcCalls.filter((c) => c.fn === PRUNE)).toEqual([
      { fn: PRUNE, args: { p_keep: 'new1', p_cutoff: new Date(NOW.getTime() - 7 * 86400_000).toISOString() } },
    ])
    // no client-side eligibility reads and no direct delete of batches or events
    expect(chains.some((c) => hasCall(c.calls, 'delete'))).toBe(false)
    expect(chains.some((c) => c.table === 'employee_document_events')).toBe(false)
  })

  it('audits the number the function reports', async () => {
    world(() => ({ data: 2 }))
    await upload()
    expect(mocks.audit).toHaveBeenCalledWith({
      action: 'doc201_import.prune_previews', resourceType: 'doc201_import', resourceId: 'new1',
      metadata: { deleted: 2, olderThanDays: 7 },
    })
  })

  it('writes no audit event when nothing was deleted', async () => {
    world(() => ({ data: 0 }))
    expect(await upload()).toMatchObject({ ok: true })
    expect(auditActions()).not.toContain('doc201_import.prune_previews')
  })

  it('on an error logs a constant message, deletes nothing, audits nothing, and the upload still succeeds', async () => {
    world(() => ({ error: { code: 'XX', message: 'personal detail' } }))
    expect(await upload()).toMatchObject({ ok: true })
    expect(auditActions()).not.toContain('doc201_import.prune_previews')
    const first = (console.error as any).mock.calls.find(([m]: [string]) => m === '[doc201 import] preview prune failed')
    expect(first).toBeDefined()
    expect(JSON.stringify(first)).not.toContain('personal detail')
  })
})
