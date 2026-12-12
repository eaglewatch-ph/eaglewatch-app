import { beforeEach, describe, expect, it, vi } from 'vitest'

// "Return now" (PR 4b, Task 8): ONE gm_return_borrowed rpc, no direct write. `returned` is a plain success; `stamped` (the loan was
// closed but the guard was NOT moved) is a success that SAYS SO and tells the admins to check the guard's placement (O24); a guard with
// several open loans is refused with the counted sentence (O4); a lost response is the D1 sentence and writes no audit event (O3).
// The closed-store prompt and its confirmed retry are pinned in actions-store-closed.test.ts.

const SECRET = 'relation "guard_movement_reports" secret_sql_text'

const mocks = vi.hoisted(() => ({
  editGate: vi.fn(),
  sectionGate: vi.fn(),
  roles: ['admin'] as string[],
  profileStatus: 'active',
  movementRow: null as Record<string, unknown> | null,
  guard: null as Record<string, unknown> | null,
  rpc: vi.fn(),
  rpcImpl: null as null | (() => Promise<unknown>),
  directWrites: [] as string[],
  audit: vi.fn(async (_e: unknown) => undefined),
  notify: vi.fn(async (_i: unknown) => ({ inAppExpected: true, inAppRowId: 'n-1' })),
  consoleError: vi.fn(),
  order: [] as string[],
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
// The client-safe commit-messages module (the real copy and classifiers) is NOT mocked: a regression in isDefiniteDbRejection / isRolledBackDbError must fail these tests.
vi.mock('@/lib/movements/status-transitions', async () => {
  // Re-export the REAL copy and classifiers; only the funnel itself is a stub.
  const real = await vi.importActual<typeof import('@/lib/movements/commit-messages')>('@/lib/movements/commit-messages')
  return {
    ...real,
    transitionMovement: vi.fn(),
    statusForMovement: vi.fn(),
    OUTCOME_UNKNOWN_MESSAGE: 'Outcome unknown — open the movement to check',
  }
})
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.editGate, requireSectionEdit: mocks.sectionGate }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(), canViewSection: vi.fn(), canEditSection: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({
  notifyAdmins: (i: unknown) => {
    mocks.order.push('notify')
    return mocks.notify(i)
  },
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (e: unknown) => {
    mocks.order.push('audit')
    return mocks.audit(e)
  },
  AUDIT_ACTIONS: { movement: { borrowed_return: 'guard_movement.borrowed_return' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) },
    rpc: async (name: string, args: unknown) => {
      mocks.order.push('rpc')
      mocks.rpc(name, args)
      if (mocks.rpcImpl) return mocks.rpcImpl()
      return { data: { status: 'returned', guard_id: 'g-1', restored_detachment_id: 'd-home' }, error: null, status: 200 }
    },
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const k of ['select', 'eq', 'in']) q[k] = () => q
      for (const k of ['update', 'insert', 'delete', 'upsert']) q[k] = () => { mocks.directWrites.push(`${table}.${k}`); return q }
      q.maybeSingle = async () => {
        if (table === 'profiles') return { data: { status: mocks.profileStatus, roles: mocks.roles }, error: null }
        if (table === 'employees') return { data: mocks.guard, error: null }
        return { data: mocks.movementRow, error: null }
      }
      return q
    },
  }),
}))

import { returnBorrowedMovement } from '../actions'
import { COMMIT_REFUSED_MESSAGE, GUARD_RECORD_BUSY_MESSAGE, GUARD_RECORD_NOT_UPDATED_MESSAGE } from '@/lib/movements/commit-messages'
import {
  NOT_ACTIVE_LOAN_MESSAGE,
  RETURN_OUTCOME_UNKNOWN_MESSAGE,
  RETURN_TWO_LOANS_MESSAGE,
  STAMPED_NOTICE,
} from '@/lib/movements/return-borrowed'

const form = (entries: Record<string, string>) => {
  const fd = new FormData()
  for (const [k, v] of Object.entries(entries)) fd.set(k, v)
  return fd
}
const loan = { id: 'mv-1', guard_id: 'g-1', review_status: 'borrowed', returned_at: null, prior_detachment_id: 'd-home' }
const reply = (data: unknown, error: unknown = null, status = 200) => async () => ({ data, error, status })
const press = () => returnBorrowedMovement(form({ movementId: 'mv-1' }))
const auditMeta = () => (mocks.audit.mock.calls[0][0] as { metadata: Record<string, unknown> }).metadata

beforeEach(() => {
  mocks.editGate.mockReset().mockResolvedValue({ ok: true })
  mocks.sectionGate.mockReset().mockResolvedValue({ ok: true })
  mocks.roles = ['admin']
  mocks.profileStatus = 'active'
  mocks.movementRow = loan
  mocks.guard = { full_name: 'Juan Synthetic', guard_code: 'G-100' }
  mocks.rpc.mockReset()
  mocks.rpcImpl = null
  mocks.directWrites = []
  mocks.audit.mockClear()
  mocks.notify.mockReset().mockResolvedValue({ inAppExpected: true, inAppRowId: 'n-1' })
  mocks.consoleError.mockReset()
  mocks.order = []
  vi.spyOn(console, 'error').mockImplementation(mocks.consoleError)
})

describe('returnBorrowedMovement: returned (the guard went back to the loan\'s store)', () => {
  it('is a plain success: no notice, no admin notification, audit once AFTER the rpc with how = returned', async () => {
    expect(await press()).toEqual({ ok: true })
    expect(mocks.notify).not.toHaveBeenCalled()
    expect(mocks.audit).toHaveBeenCalledTimes(1)
    expect(auditMeta()).toEqual({ guard_id: 'g-1', restored_detachment_id: 'd-home', how: 'returned' })
    expect(mocks.order).toEqual(['rpc', 'audit'])
  })

  it('makes exactly one gm_return_borrowed call and no direct write (no .update() anywhere)', async () => {
    await press()
    expect(mocks.rpc).toHaveBeenCalledTimes(1)
    expect(mocks.rpc).toHaveBeenCalledWith('gm_return_borrowed', { p_movement_id: 'mv-1', p_unassign_if_store_closed: false })
    expect(mocks.directWrites).toEqual([])
  })
})

describe('returnBorrowedMovement: stamped (P1-1: the loan was closed, the guard was NOT moved)', () => {
  beforeEach(() => {
    mocks.rpcImpl = reply({ status: 'stamped', guard_id: 'g-1' })
  })

  it('succeeds WITH the fixed notice, and the audit event says how = stamped (no restored store)', async () => {
    expect(await press()).toEqual({ ok: true, notice: STAMPED_NOTICE })
    expect(mocks.audit).toHaveBeenCalledTimes(1)
    expect(auditMeta()).toEqual({ guard_id: 'g-1', restored_detachment_id: null, how: 'stamped' })
  })

  it('raises ONE deployment.loan_return_check notice with the constant text and the not_moved payload (O24)', async () => {
    await press()
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    const input = mocks.notify.mock.calls[0][0] as Record<string, unknown>
    expect(input).toMatchObject({
      type: 'deployment.loan_return_check',
      priority: 'medium',
      resourceType: 'employees',
      resourceId: 'g-1',
      payload: { guard_id: 'g-1', guard_code: 'G-100', reason: 'not_moved', loans_closed: 1 },
    })
    // constant title/body: the guard's name never travels in them
    expect(JSON.stringify([input.title, input.body])).not.toContain('Juan')
    expect(typeof input.title).toBe('string')
    expect(typeof input.body).toBe('string')
    // the audit event is written and the notice sent after the rpc, never before
    expect(mocks.order[0]).toBe('rpc')
  })

  it('a notifyAdmins REJECTION (or an unreadable guard code) does not fail the return; the failure is logged with a constant line', async () => {
    mocks.notify.mockRejectedValue(new Error(SECRET))
    expect(await press()).toEqual({ ok: true, notice: STAMPED_NOTICE })
    expect(mocks.audit).toHaveBeenCalledTimes(1)
    const logged = JSON.stringify(mocks.consoleError.mock.calls)
    expect(logged).toContain('notice failed')
    expect(logged).not.toContain('secret_sql_text')
    expect(logged).not.toContain('Juan Synthetic')
  })

  it('without a readable guard code the notice is still sent (guard_code is optional)', async () => {
    mocks.guard = null
    expect(await press()).toEqual({ ok: true, notice: STAMPED_NOTICE })
    const payload = (mocks.notify.mock.calls[0][0] as { payload: Record<string, unknown> }).payload
    expect(payload).toEqual({ guard_id: 'g-1', reason: 'not_moved', loans_closed: 1 })
  })
})

describe('returnBorrowedMovement: the other answers', () => {
  it('already_returned (a race / the nightly job) is ok with no event, no notice, no notification', async () => {
    mocks.rpcImpl = reply({ status: 'already_returned', guard_id: 'g-1' })
    expect(await press()).toEqual({ ok: true })
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('not_borrowed is "Not an active borrowed loan."', async () => {
    mocks.rpcImpl = reply({ status: 'not_borrowed' })
    expect(await press()).toEqual({ ok: false, error: NOT_ACTIVE_LOAN_MESSAGE })
    expect(NOT_ACTIVE_LOAN_MESSAGE).toBe('Not an active borrowed loan.')
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('other_open_loan is the owner sentence for two loans', async () => {
    mocks.rpcImpl = reply({ status: 'other_open_loan', open_loans: 2 })
    expect(await press()).toEqual({ ok: false, error: RETURN_TWO_LOANS_MESSAGE })
    expect(RETURN_TWO_LOANS_MESSAGE).toBe('This guard has two active loans. Cancel the wrong one, then return the other.')
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()
  })

  it('other_open_loan with the real count (stale page) is the counted sentence; a missing count is the two-loan sentence', async () => {
    mocks.rpcImpl = reply({ status: 'other_open_loan', open_loans: 3 })
    expect(await press()).toEqual({ ok: false, error: 'This guard has 3 active loans. Cancel the wrong ones, then return the last one.' })
    mocks.rpcImpl = reply({ status: 'other_open_loan' })
    expect(await press()).toEqual({ ok: false, error: RETURN_TWO_LOANS_MESSAGE })
  })

  it('busy (55P03), P0002 and a refused code get fixed text, the database text never appears, and nothing is audited', async () => {
    mocks.rpcImpl = reply(null, { code: '55P03', message: SECRET }, 500)
    expect(await press()).toEqual({ ok: false, error: GUARD_RECORD_BUSY_MESSAGE })
    mocks.rpcImpl = reply(null, { code: 'P0002', message: SECRET }, 400)
    expect(await press()).toEqual({ ok: false, error: GUARD_RECORD_NOT_UPDATED_MESSAGE })
    mocks.rpcImpl = reply(null, { code: '42501', message: SECRET }, 403)
    expect(await press()).toEqual({ ok: false, error: COMMIT_REFUSED_MESSAGE })
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(JSON.stringify(mocks.consoleError.mock.calls)).not.toContain('secret_sql_text')
  })

  it('a lost response (status 0, a 502, or a throw) is the D1 sentence, outcomeUnknown, and writes NO event', async () => {
    const lost = { ok: false, error: RETURN_OUTCOME_UNKNOWN_MESSAGE, outcomeUnknown: true }
    expect(RETURN_OUTCOME_UNKNOWN_MESSAGE).toBe("Couldn't confirm the return. Refresh: if the loan is still listed, press Return again.")
    mocks.rpcImpl = reply(null, { code: undefined, message: '<html>' }, 502)
    expect(await press()).toEqual(lost)
    mocks.rpcImpl = reply({ status: 'returned', guard_id: 'g-1', restored_detachment_id: 'd-home' }, null, 0)
    expect(await press()).toEqual(lost)
    mocks.rpcImpl = async () => { throw new Error(SECRET) }
    expect(await press()).toEqual(lost)
    expect(mocks.audit).not.toHaveBeenCalled()
    expect(mocks.notify).not.toHaveBeenCalled()
    expect(JSON.stringify(mocks.consoleError.mock.calls)).not.toContain('secret_sql_text')
  })

  it('a non-admin is refused before any rpc', async () => {
    mocks.roles = ['supervisor']
    expect(await press()).toEqual({ ok: false, error: 'Only admins can return a borrowed guard.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  // A deactivated / pending / rejected profile keeps its stored roles: refused exactly like a non-admin.
  it.each([['inactive'], ['pending'], ['rejected']])('a %s profile that still stores an admin-tier role is refused like a non-admin', async (status) => {
    for (const role of ['admin', 'super_admin', 'department_manager']) {
      mocks.roles = [role]; mocks.profileStatus = status
      expect(await press()).toEqual({ ok: false, error: 'Only admins can return a borrowed guard.' })
    }
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})
