// The IDOF save / delete write as service_role (save_idof_entry / delete_idof_entry), which bypasses the is_active_user() the old
// session-client RLS policies enforced. These tests run the REAL gate chain (requireAdminSectionEdit -> getAdminAccess) with only the
// profile and the restriction matrix faked, so an inactive admin / read-only-clients admin is proved to be refused before any RPC.
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }))

const { profile, restrictions, rpc, redirect, detachmentInsert } = vi.hoisted(() => ({
  detachmentInsert: vi.fn(),
  profile: { current: null as Record<string, unknown> | null },
  restrictions: { current: [] as Array<{ classification: string; section_key: string; restricted_action: string }> },
  rpc: vi.fn(),
  redirect: vi.fn(),
}))

// requireAdmin is role-only (lib/auth.ts): it lets an inactive profile through while its session is warm, which is the bug's premise.
vi.mock('@/lib/auth', () => ({
  requireAdmin: async () => undefined,
  getAuthUser: async () => ({ id: 'u1' }),
  getMyProfile: async () => profile.current,
  getMyProfileRead: async () => ({ profile: profile.current, readFailed: false }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    // the restriction matrix is read whole (`await select()`); the delete's ownership read chains .eq().maybeSingle() and finds no row
    from: (table: string) => {
      // createDetachment reads every picked person back before it writes.
      if (table === 'employees') return { select: () => ({ in: async () => ({ data: [{ id: 'sup-1', status: 'on_duty' }], error: null }) }) }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const q: any = {
        select: () => q, eq: () => q, maybeSingle: async () => ({ data: null, error: null }),
        insert: (row: unknown) => { detachmentInsert(row); return q }, single: async () => ({ data: { id: DET }, error: null }),
        then: (res: (v: unknown) => unknown) => Promise.resolve({ data: restrictions.current }).then(res),
      }
      return q
    },
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    rpc: async () => ({ error: null }),
  }),
}))
vi.mock('@/lib/detachments/resolve-location', () => ({ resolveLocation: async () => ({ lat: null, lng: null }) }))
vi.mock('@/lib/screening/data', () => ({ upsertScreeningCriteriaFromForm: async () => undefined }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc }) }))
vi.mock('next/navigation', () => ({ redirect, RedirectType: { push: 'push', replace: 'replace' } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', () => ({ after: (fn: () => void) => fn() }))
vi.mock('@/lib/allowance/tier-crossing-orchestrator', () => ({ snapshotStandards: async () => ({}), notifyAfterIDOFWrite: vi.fn() }))
vi.mock('@/lib/idof/accounting-notify', () => ({ notifyAccountingAfterIdofWrite: vi.fn(), idofCountsChanged: () => false }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { idof: {} } }))

import { createIdof, updateIdof, deleteIdof, matchIdofHours, restoreIdofHours, changeIdofHoursFromDate } from './actions'
import { createDetachment } from '../../actions'

const DET = 'det-1'

function adminProfile(status: string, roles = ['admin']) {
  return { id: 'u1', full_name: 'A', email: 'a@x', roles, admin_classifications: ['operations'], manager_classifications: [], status }
}

function form(): FormData {
  const fd = new FormData()
  fd.set('post_assignment', 'Main Gate')
  fd.set('request_type', 'increase')
  fd.set('post_type', 'permanent')
  fd.set('start_date', '2026-09-01')
  fd.set('mon_ds_count', '1')
  return fd
}

// The dated hours change, its undo and the row menu write as service_role too.
async function hoursWrites() {
  const line = { id: 'idof-1', hours: 8, start_date: '2026-01-01', end_date: null }
  return [
    await matchIdofHours({ detachmentId: DET, shift: 'ds', lines: [line], fromDate: '2026-09-01', newHours: 12 }),
    await restoreIdofHours({ detachmentId: DET, shift: 'ds', undo: { changedAt: 'x', lines: [{ id: 'idof-1', new_id: null, old_hours: 8 }] } }),
    await changeIdofHoursFromDate({ detachmentId: DET, line, fromDate: '2026-09-01', hoursBefore: 8, hoursAfter: 12, tellAccounting: false }),
  ]
}

beforeEach(() => {
  vi.clearAllMocks()
  profile.current = adminProfile('active')
  restrictions.current = []
  rpc.mockImplementation(async (name: string) =>
    name.startsWith('save_idof_entry')
      ? { data: [{ outcome: 'saved', id: 'idof-9', store_status: 'operational', store_end_date: null }], error: null }
      : { data: [{ outcome: 'deleted' }], error: null })
})

describe('IDOF service-role writes — who may reach the RPC', () => {
  it('refuses an INACTIVE admin on create, update and delete, with no RPC call', async () => {
    profile.current = adminProfile('inactive')
    expect(await createIdof(DET, {}, form())).toEqual({ error: 'Your account is not active.' })
    expect(await updateIdof(DET, 'idof-1', {}, form())).toEqual({ error: 'Your account is not active.' })
    await expect(deleteIdof(DET, 'idof-1')).rejects.toThrow('Your account is not active.')
    expect(await hoursWrites()).toEqual(Array(3).fill({ error: 'Your account is not active.' }))
    expect(rpc).not.toHaveBeenCalled()
  })

  it('refuses an admin whose classification is read-only on clients, with no RPC call', async () => {
    restrictions.current = [{ classification: 'operations', section_key: 'clients', restricted_action: 'write' }]
    expect(await createIdof(DET, {}, form())).toEqual({ error: 'Read-only access for your classification' })
    expect(await updateIdof(DET, 'idof-1', {}, form())).toEqual({ error: 'Read-only access for your classification' })
    await expect(deleteIdof(DET, 'idof-1')).rejects.toThrow('Read-only access for your classification')
    expect(await hoursWrites()).toEqual(Array(3).fill({ error: 'Read-only access for your classification' }))
    expect(rpc).not.toHaveBeenCalled()
  })

  it('lets an ACTIVE admin through, and stamps the gate-verified user id as the actor', async () => {
    await createIdof(DET, {}, form())
    const save = rpc.mock.calls.find((c) => c[0] === 'save_idof_entry')
    expect(save?.[1]).toMatchObject({ p_op: 'insert', p_actor: 'u1' })
    expect(await deleteIdof(DET, 'idof-1')).toEqual({ deleted: true })
    expect(rpc).toHaveBeenCalledWith('delete_idof_entry', { p_detachment_id: DET, p_id: 'idof-1' })
  })
})

// createDetachment writes its first manhours line through the same service-role RPC, so it needs the same gate.
describe('Add Detachment — who may create it with its first line', () => {
  function newStore(): FormData {
    const fd = new FormData()
    const fields = {
      name: 'Synthetic Post', city: 'Manila', area: 'NCR', status: 'operational', batch_id: 'b1',
      first_line_post_type: 'permanent', first_line_start_date: '2026-09-01', first_line_mon_ds_count: '1',
      supervisor_ids: 'sup-1', supervisor_positions: 'Supervisor',
    }
    for (const [k, v] of Object.entries(fields)) fd.set(k, v)
    return fd
  }

  it('refuses an inactive or read-only admin before the detachment or the line is written', async () => {
    profile.current = adminProfile('inactive')
    expect(await createDetachment({}, newStore())).toEqual({ error: 'Your account is not active.' })
    profile.current = adminProfile('active')
    restrictions.current = [{ classification: 'operations', section_key: 'clients', restricted_action: 'write' }]
    expect(await createDetachment({}, newStore())).toEqual({ error: 'Read-only access for your classification' })
    expect(detachmentInsert).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('lets an ACTIVE editor create it, saving the line as that user', async () => {
    await createDetachment({}, newStore())
    expect(detachmentInsert).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('save_idof_entry', expect.objectContaining({ p_op: 'insert', p_actor: 'u1' }))
  })
})
