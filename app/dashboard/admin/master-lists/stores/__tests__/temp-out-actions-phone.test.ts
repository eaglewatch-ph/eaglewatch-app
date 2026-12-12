import { beforeEach, describe, expect, it, vi } from 'vitest'

// updateTempOut's phone is tri-state: undefined = keep the stored phone (the page could not read it, so it must not be
// overwritten or cleared), null / '' = intentional clear, string = set. A picked employee's contact number wins.

const m = vi.hoisted(() => ({ payload: vi.fn(), insertPayload: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ isAdmin: true, userId: 'u1' }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: async () => ({ contact_number: '0917' }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      if (table === 'employees') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { full_name: 'Juan Cruz', status: 'active' }, error: null }) }) }) }
      }
      return {
        insert: (p: unknown) => { m.insertPayload(p); return Promise.resolve({ error: null }) },
        update: (p: unknown) => {
          m.payload(p)
          return { eq: () => ({ select: async () => ({ data: [{ id: 't1' }], error: null }) }) }
        },
      }
    },
  }),
}))

import { updateTempOut, addTempOut } from '../temp-out-actions'

beforeEach(() => vi.clearAllMocks())

describe('updateTempOut phone tri-state', () => {
  it('undefined omits guard_phone from the UPDATE payload (keep)', async () => {
    await updateTempOut('t1', 'Pedro', undefined, null, null, null)
    expect(m.payload).toHaveBeenCalledTimes(1)
    expect(m.payload.mock.calls[0][0]).not.toHaveProperty('guard_phone')
    expect(m.payload.mock.calls[0][0]).toMatchObject({ guard_name: 'Pedro' })
  })

  it('null and blank are an intentional clear (guard_phone: null)', async () => {
    await updateTempOut('t1', 'Pedro', null, null, null, null)
    expect(m.payload.mock.calls[0][0]).toHaveProperty('guard_phone', null)
    await updateTempOut('t1', 'Pedro', '   ', null, null, null)
    expect(m.payload.mock.calls[1][0]).toHaveProperty('guard_phone', null)
  })

  it('a string is trimmed and set', async () => {
    await updateTempOut('t1', 'Pedro', ' 0918 ', null, null, null)
    expect(m.payload.mock.calls[0][0]).toHaveProperty('guard_phone', '0918')
  })

  it("a picked employee's contact number wins even when the phone is undefined", async () => {
    await updateTempOut('t1', 'typed', undefined, null, null, null, 'e1')
    expect(m.payload.mock.calls[0][0]).toMatchObject({ guard_name: 'Juan Cruz', guard_phone: '0917', employee_id: 'e1' })
  })
})

describe('addTempOut', () => {
  it('still inserts a null phone when none is given', async () => {
    await addTempOut(null, 'Pedro', null, null, null, null)
    expect(m.insertPayload.mock.calls[0][0]).toHaveProperty('guard_phone', null)
  })
})
