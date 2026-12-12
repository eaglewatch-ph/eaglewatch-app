import { describe, it, expect, vi, beforeEach } from 'vitest'

// Failure caught: an admin deleting a report that carries a supervisor address check (the check and its HR case are the record, so the database refuses with a
// foreign-key violation, SQLSTATE 23503) sees the raw database sentence instead of why. Every other delete error keeps its text.
// And the edit twin: an admin who rewrites the address of a checked update would leave "Confirmed by <reviewer>" on an address that reviewer never saw.

const deleteEq = vi.fn()
const updateEq = vi.fn()
const checkRead = vi.fn()
const requireSectionEdit = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    from: () => ({
      select: () => ({ eq: () => ({
        maybeSingle: async () => ({ data: { id: 'r1', submitted_by: null, employee_id: 'e1' } }),
        single: async () => ({ data: { contact_number: '0917', civil_status: 'single', address_line_1: '1 Old St', address_line_2: 'Uno', city: 'Cebu City', mode_of_transportation: 'walk', travel_time_to_detachment: '10 mins', travel_time_home: '10 mins', children_visit_frequency: null, spouse_visit_frequency: null } }),
      }) }),
      update: () => ({ eq: (...a: unknown[]) => updateEq(...a) }),
      delete: () => ({ eq: (...a: unknown[]) => deleteEq(...a) }),
    }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => checkRead() }) }) }) }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: (...a: unknown[]) => requireSectionEdit(...a) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`NEXT_REDIRECT ${to}`) } }))

import { deleteAccessibilityReport, updateAccessibilityReport } from '../actions'

const form = () => { const f = new FormData(); f.set('id', 'r1'); return f }

beforeEach(() => {
  vi.clearAllMocks()
  requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
})

describe('deleteAccessibilityReport and the address check', () => {
  it('maps a foreign-key refusal (a report with an address check) to a plain sentence', async () => {
    deleteEq.mockResolvedValue({ error: { code: '23503', message: 'update or delete on table "accessibility_reports" violates foreign key constraint' } })
    const r = await deleteAccessibilityReport({}, form())
    expect(r).toEqual({ error: "This update is part of a supervisor address check and can't be deleted." })
  })

  it('keeps the database text for any other delete error', async () => {
    deleteEq.mockResolvedValue({ error: { code: '42501', message: 'permission denied' } })
    const r = await deleteAccessibilityReport({}, form())
    expect(r).toEqual({ error: 'permission denied' })
  })
})

const editForm = (street: string) => {
  const f = new FormData()
  for (const [k, v] of Object.entries({
    id: 'r1', contact_number: '0917', civil_status: 'single', address_line_1: street, address_line_2: 'Uno', city: 'Cebu City',
    mode_of_transportation: 'walk', travel_time_to_detachment: '10 mins', travel_time_home: '10 mins',
  })) f.set(k, v)
  return f
}

describe('updateAccessibilityReport and the address check', () => {
  beforeEach(() => { updateEq.mockResolvedValue({ error: null }) })

  it('refuses an address change on an update that has a check, and writes nothing', async () => {
    checkRead.mockResolvedValue({ data: { report_id: 'r1' }, error: null })
    const r = await updateAccessibilityReport({}, editForm('2 New St'))
    expect(r).toEqual({ error: "This update is part of a supervisor address check, so its address can't be changed." })
    expect(updateEq).not.toHaveBeenCalled()
  })

  it('still lets an update without a check change its address', async () => {
    checkRead.mockResolvedValue({ data: null, error: null })
    await expect(updateAccessibilityReport({}, editForm('2 New St'))).rejects.toThrow(/NEXT_REDIRECT/)
    expect(updateEq).toHaveBeenCalledTimes(1)
  })

  it('an edit that leaves the address alone never reads the check table', async () => {
    await expect(updateAccessibilityReport({}, editForm('1 Old St'))).rejects.toThrow(/NEXT_REDIRECT/)
    expect(checkRead).not.toHaveBeenCalled()
    expect(updateEq).toHaveBeenCalledTimes(1)
  })
})
