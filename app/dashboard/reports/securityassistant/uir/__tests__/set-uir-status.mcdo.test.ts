// Approve step -> McDo (plan Task 10): setUirStatus / setUirStatusBulk hand the SA's McDo choice to recordApprovalChoice
// AFTER the existing gates and the status write, then schedule the prep-only kick. Synthetic data only.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const assertSaUirAccess = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())
const recordApprovalChoice = vi.hoisted(() => vi.fn())
const kickPrep = vi.hoisted(() => vi.fn())
const afterCallbacks = vi.hoisted(() => [] as Array<() => unknown>)

type Row = { id: string; store_id: string | null; detachment_id: string | null; review_status: string }
const db = vi.hoisted(() => ({ rows: [] as Row[], updateHits: null as string[] | null }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', () => ({ after: (fn: () => unknown) => { afterCallbacks.push(fn) } }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin, assertSaUirAccess }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: vi.fn(), requireSectionEdit }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent }))
vi.mock('@/lib/mcdo-form/approval', () => ({ recordApprovalChoice, kickPrep }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => {
        const c = {
          eq: (_col: string, v: unknown) => { void v; return c },
          in: () => c,
          is: () => c,
          maybeSingle: async () => ({ data: db.rows[0] ? { ...db.rows[0] } : null, error: null }),
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve({ data: db.rows, error: null }).then(res, rej),
        }
        return c
      },
      update: () => {
        // the bulk write is ONE id per statement (McDo lock order, R-h(2)): .eq('id', x) names the row this statement hits
        let ids: string[] = db.rows.map((r) => r.id)
        const c = {
          eq: (_col: string, v: string) => { ids = [v]; return c },
          in: () => c,
          is: () => c,
          select: async () => ({ data: ids.filter((id) => (db.updateHits ?? ids).includes(id)).map((id) => ({ id })), error: null }),
        }
        return c
      },
    }),
  }),
}))

import { setUirStatus, setUirStatusBulk } from '../actions'

function fd(e: Record<string, string>) { const f = new FormData(); for (const [k, v] of Object.entries(e)) f.set(k, v); return f }
async function runAfter() { for (const cb of afterCallbacks.splice(0)) await cb() }

beforeEach(() => {
  vi.clearAllMocks()
  afterCallbacks.length = 0
  db.rows = [{ id: 'u1', store_id: 's1', detachment_id: 'd1', review_status: 'pending' }]
  db.updateHits = null
  requireSaOrAdmin.mockResolvedValue({ userId: 'sa-1', roles: ['sa'], isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] }) // own scope covers the seeded row
  assertSaUirAccess.mockReturnValue(true)
  requireSectionEdit.mockResolvedValue({ ok: true })
  recordApprovalChoice.mockResolvedValue({ recorded: 1, skipped: 0 })
  kickPrep.mockResolvedValue(undefined)
})

describe('setUirStatus approve -> McDo choice', () => {
  it('passes the SA\'s status and McDo type to recordApprovalChoice with the actor', async () => {
    const res = await setUirStatus('u1', 'approved', fd({ mcdo_status: 'CASE CLOSED', mcdo_type: 'Burnt Light Bulb' }))
    expect(res).toEqual({ success: true })
    expect(recordApprovalChoice).toHaveBeenCalledWith(['u1'], { status: 'CASE CLOSED', mcdoType: 'Burnt Light Bulb' }, 'sa-1')
  })

  it('missing or unknown fields: approval still succeeds and the choice is empty (rule default)', async () => {
    expect(await setUirStatus('u1', 'approved', new FormData())).toEqual({ success: true })
    expect(recordApprovalChoice).toHaveBeenLastCalledWith(['u1'], { status: null, mcdoType: null }, 'sa-1')
    expect(await setUirStatus('u1', 'approved', fd({ mcdo_status: 'NOT A STATUS', mcdo_type: '   ' }))).toEqual({ success: true })
    expect(recordApprovalChoice).toHaveBeenLastCalledWith(['u1'], { status: null, mcdoType: null }, 'sa-1')
    expect(await setUirStatus('u1', 'approved')).toEqual({ success: true })
  })

  it('a recording failure never fails the approval', async () => {
    recordApprovalChoice.mockRejectedValue(new Error('boom'))
    expect(await setUirStatus('u1', 'approved', fd({ mcdo_status: 'CASE CLOSED' }))).toEqual({ success: true })
  })

  it('schedules the prep-only kick after the response, with the request start time', async () => {
    const before = Date.now()
    await setUirStatus('u1', 'approved', fd({}))
    expect(kickPrep).not.toHaveBeenCalled() // only inside after()
    await runAfter()
    expect(kickPrep).toHaveBeenCalledTimes(1)
    const [ids, startedAt] = kickPrep.mock.calls[0]
    expect(ids).toEqual(['u1'])
    expect(startedAt).toBeGreaterThanOrEqual(before)
    expect(startedAt).toBeLessThanOrEqual(Date.now())
  })

  it('other decisions never touch McDo', async () => {
    db.rows[0].review_status = 'pending'
    await setUirStatus('u1', 'for_revision', fd({ mcdo_status: 'CASE CLOSED' }))
    await setUirStatus('u1', 'rejected', fd({ rejection_reason: 'no', mcdo_status: 'CASE CLOSED' }))
    expect(recordApprovalChoice).not.toHaveBeenCalled()
    expect(afterCallbacks).toHaveLength(0)
  })

  it('gates run first: no access, no section edit, no row -> nothing recorded, nothing scheduled', async () => {
    db.rows = [{ id: 'u1', store_id: 's9', detachment_id: 'd9', review_status: 'pending' }] // outside the viewer's own scope
    assertSaUirAccess.mockReturnValue(false)
    expect(await setUirStatus('u1', 'approved', fd({ mcdo_status: 'CASE CLOSED' }))).toEqual({ error: 'Access denied for this UIR.' })
    assertSaUirAccess.mockReturnValue(true)
    db.rows = [{ id: 'u1', store_id: 's1', detachment_id: 'd1', review_status: 'pending' }]
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'nope' })
    expect(await setUirStatus('u1', 'approved', fd({ mcdo_status: 'CASE CLOSED' }))).toEqual({ error: 'nope' })
    requireSectionEdit.mockResolvedValue({ ok: true })
    db.rows = []
    expect(await setUirStatus('u1', 'approved', fd({ mcdo_status: 'CASE CLOSED' }))).toEqual({ error: 'UIR not found.' })
    expect(recordApprovalChoice).not.toHaveBeenCalled()
    expect(afterCallbacks).toHaveLength(0)
  })

  it('requireSaOrAdmin rejecting stops everything', async () => {
    requireSaOrAdmin.mockRejectedValue(new Error('denied'))
    await expect(setUirStatus('u1', 'approved', fd({ mcdo_status: 'CASE CLOSED' }))).rejects.toThrow('denied')
    expect(recordApprovalChoice).not.toHaveBeenCalled()
  })
})

describe('setUirStatusBulk approve -> McDo status', () => {
  beforeEach(() => {
    db.rows = [
      { id: 'a', store_id: 's1', detachment_id: 'd1', review_status: 'pending' },
      { id: 'b', store_id: 's1', detachment_id: 'd1', review_status: 'pending' },
    ]
  })

  it('applies one status to every approved row and kicks only those rows', async () => {
    const res = await setUirStatusBulk(['a', 'b'], 'approved', { mcdoStatus: 'CASE CLOSED' })
    expect(res.updatedIds).toEqual(['a', 'b'])
    expect(recordApprovalChoice).toHaveBeenCalledWith(['a', 'b'], { status: 'CASE CLOSED', mcdoType: null }, 'sa-1')
    await runAfter()
    expect(kickPrep.mock.calls[0][0]).toEqual(['a', 'b'])
  })

  it('leaves an id whose choice write failed to the cron: the kick gets only the written ids', async () => {
    recordApprovalChoice.mockResolvedValue({ recorded: 1, skipped: 0, failed: ['a'] })
    await setUirStatusBulk(['a', 'b'], 'approved', { mcdoStatus: 'CASE CLOSED' })
    await runAfter()
    expect(kickPrep.mock.calls[0][0]).toEqual(['b'])
  })

  it('does not kick at all when every choice write failed or the recorder rejected', async () => {
    recordApprovalChoice.mockResolvedValueOnce({ recorded: 0, skipped: 0, failed: ['a', 'b'] })
    await setUirStatusBulk(['a', 'b'], 'approved', { mcdoStatus: 'CASE CLOSED' })
    recordApprovalChoice.mockRejectedValueOnce(new Error('boom'))
    await setUirStatusBulk(['a', 'b'], 'approved', { mcdoStatus: 'CASE CLOSED' })
    await runAfter()
    expect(kickPrep).not.toHaveBeenCalled()
  })

  it('records only the rows the status write actually returned', async () => {
    db.updateHits = ['b']
    await setUirStatusBulk(['a', 'b'], 'approved', { mcdoStatus: 'FOR FOLLOW-UP' })
    expect(recordApprovalChoice).toHaveBeenCalledWith(['b'], { status: 'FOR FOLLOW-UP', mcdoType: null }, 'sa-1')
  })

  it('no mcdoStatus: rule default (empty choice), approval unaffected', async () => {
    const res = await setUirStatusBulk(['a', 'b'], 'approved')
    expect(res.updated).toBe(2)
    expect(recordApprovalChoice).toHaveBeenCalledWith(['a', 'b'], { status: null, mcdoType: null }, 'sa-1')
  })

  it('non-approve bulk actions and gate failures never touch McDo', async () => {
    await setUirStatusBulk(['a', 'b'], 'pending', { mcdoStatus: 'CASE CLOSED' })
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'nope' })
    const denied = await setUirStatusBulk(['a', 'b'], 'approved', { mcdoStatus: 'CASE CLOSED' })
    expect(denied.error).toBe('nope')
    expect(recordApprovalChoice).not.toHaveBeenCalled()
    expect(afterCallbacks).toHaveLength(0)
  })
})
