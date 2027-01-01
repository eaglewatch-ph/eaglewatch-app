import { beforeEach, describe, expect, it, vi } from 'vitest'

// addTempOut / updateTempOut used to ignore the DB error (and updateTempOut could not tell 0 rows from success):
// a refused write resolved normally and the form closed as if it had saved.

const m = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  insert: vi.fn(),
  selectRows: vi.fn(),
  emp: { data: { full_name: 'Juan Cruz', status: 'active' }, error: null } as { data: unknown; error: unknown },
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ isAdmin: true, userId: 'u1' }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/employee-statuses', () => ({ isPermanentOutStatus: () => false }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: async () => null }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      if (table === 'employees') return { select: () => ({ eq: () => ({ maybeSingle: async () => m.emp }) }) }
      return {
        insert: (...a: unknown[]) => m.insert(...a),
        update: () => ({ eq: () => ({ select: (...a: unknown[]) => m.selectRows(...a) }) }),
      }
    },
  }),
}))

import { addTempOut, updateTempOut } from '../temp-out-actions'

beforeEach(() => {
  vi.clearAllMocks()
  m.emp = { data: { full_name: 'Juan Cruz', status: 'active' }, error: null }
  m.insert.mockResolvedValue({ error: null })
  m.selectRows.mockResolvedValue({ data: [{ id: 'to-1' }], error: null })
})

describe('addTempOut', () => {
  it('inserts and revalidates when the write lands', async () => {
    await expect(addTempOut('det-1', 'Pedro', null, null, null, null)).resolves.toBeUndefined()
    expect(m.insert).toHaveBeenCalledTimes(1)
    expect(m.revalidatePath).toHaveBeenCalled()
    // Territories lists the same guards, for both clients: without these, Back keeps the old ones.
    expect(m.revalidatePath).toHaveBeenCalledWith('/dashboard/reports/securityassistant/mcdonalds/territories')
    expect(m.revalidatePath).toHaveBeenCalledWith('/dashboard/reports/securityassistant/planet-sports/territories')
  })

  it('REJECTS when the insert is refused, and does not revalidate', async () => {
    m.insert.mockResolvedValue({ error: { message: 'new row violates row-level security policy' } })
    await expect(addTempOut('det-1', 'Pedro', null, null, null, null)).rejects.toThrow('Could not add the temp-out entry — try again.')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS with a retry message (not "terminated or missing") when the employee READ fails', async () => {
    m.emp = { data: null, error: { message: 'connection reset' } }
    await expect(addTempOut('det-1', 'Pedro', null, null, null, null, 'e1')).rejects.toThrow('Could not check the employee record — try again.')
    expect(m.insert).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })
})

describe('updateTempOut', () => {
  it('updates and revalidates when one row changed', async () => {
    await expect(updateTempOut('to-1', 'Pedro', null, null, null, null)).resolves.toBeUndefined()
    expect(m.selectRows).toHaveBeenCalledWith('id')
    expect(m.revalidatePath).toHaveBeenCalled()
  })

  it('REJECTS when the update is refused, and does not revalidate', async () => {
    m.selectRows.mockResolvedValue({ data: null, error: { message: 'permission denied' } })
    await expect(updateTempOut('to-1', 'Pedro', null, null, null, null)).rejects.toThrow('Could not save the temp-out entry — try again.')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS when 0 rows changed (removed, or hidden by RLS), and does not revalidate', async () => {
    m.selectRows.mockResolvedValue({ data: [], error: null })
    await expect(updateTempOut('to-1', 'Pedro', null, null, null, null)).rejects.toThrow('That temp-out entry was removed or you no longer have access — refresh the page.')
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })

  it('REJECTS with a retry message when the employee READ fails', async () => {
    m.emp = { data: null, error: { message: 'connection reset' } }
    await expect(updateTempOut('to-1', 'Pedro', null, null, null, null, 'e1')).rejects.toThrow('Could not check the employee record — try again.')
    expect(m.selectRows).not.toHaveBeenCalled()
    expect(m.revalidatePath).not.toHaveBeenCalled()
  })
})
