import { afterEach, describe, expect, it, vi } from 'vitest'
import { phoneRpcClient, type PhoneRpcClientOptions } from '@/__tests__/helpers/phone-rpc-client'

const { adminFrom } = vi.hoisted(() => ({ adminFrom: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: adminFrom }) }))

import { unlinkedManpowerNamesRule } from '../unlinked-manpower-names'
import { slotTerminalGuardsRule } from '../slot-terminal-guards'

// Guard phones are closed to column SELECT (migration F2): both rules read names from the tables and merge phones from the gated
// RPCs by (detachment_id, slot_number) / temp-out id. A failed phone read must show as `partial`, never as a clean card.
const PHONE = '09000000001'
const DET_EMBED = { id: 'd1', name: 'Alpha', clients: { name: 'McDonalds' } }
const CTX = { today: '2026-11-17' }

const okRpcs: PhoneRpcClientOptions['rpcs'] = {
  branch_guard_slot_phones: [{ detachment_id: 'd1', slot_number: 1, guard_phone: PHONE }],
  temp_out_guard_phones: [],
}
const failedRpcs: PhoneRpcClientOptions['rpcs'] = { branch_guard_slot_phones: { error: 'boom' }, temp_out_guard_phones: [] }

afterEach(() => { vi.restoreAllMocks(); adminFrom.mockReset() })

describe('unlinked-manpower-names rule', () => {
  const client = (rpcs = okRpcs) => phoneRpcClient({
    tables: {
      branch_guard_slots: [
        { detachment_id: 'd1', slot_number: 1, guard_name: null },
        { detachment_id: 'd1', slot_number: 2, guard_name: 'Typed Name' },
        { detachment_id: 'd1', slot_number: 3, guard_name: null },
      ],
      temp_out_guards: [],
      detachments: [{ id: 'd1', name: 'Alpha' }],
    },
    rpcs,
  })

  it('counts a name-less slot through its merged phone, and not a slot with neither name nor phone', async () => {
    const r = await unlinkedManpowerNamesRule.compute({ supabase: client() as never, ...CTX })
    expect(r.count).toBe(2) // slot 1 (phone only) + slot 2 (name only); slot 3 has nothing
    expect(r.items.map((i) => [i.id, i.name]).sort()).toEqual([['d1:1', PHONE], ['d1:2', 'Typed Name']])
    expect(r.partial).toBeUndefined()
  })

  it('a failed phone read keeps the named rows and marks the result partial (a 0 is not a clear)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await unlinkedManpowerNamesRule.compute({ supabase: client(failedRpcs) as never, ...CTX })
    expect(r.count).toBe(1)
    expect(r.items.map((i) => i.id)).toEqual(['d1:2'])
    expect(r.partial).toBe(true)
    expect(r.subtitle).toMatch(/phone numbers could not be read/)
    expect(r.unavailable).toBeUndefined()
  })
})

describe('slot-terminal-guards rule', () => {
  const GONE = { id: 'e1', full_name: 'Gone Guard', status: 'resigned', guard_code: 'G1', contact_number: PHONE }
  const client = (rpcs = okRpcs) => phoneRpcClient({
    tables: {
      // the two LINKED reads filter on the embedded employee status; the two UNLINKED reads filter on employee_id IS NULL
      branch_guard_slots: (ops) => ops.some(([m, a]) => m === 'in' && a[0] === 'employees.status')
        ? []
        : [{ detachment_id: 'd1', slot_number: 1, guard_name: null, detachments: DET_EMBED }],
      temp_out_guards: [],
    },
    rpcs,
  })
  const adminEmployees = () => adminFrom.mockImplementation(() => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'or', 'limit']) b[m] = () => b
    b.then = (resolve: (v: unknown) => unknown) => resolve({ data: [GONE], error: null })
    return b
  })

  it('a name-less typed row is matched through its merged phone to the departed guard who owns it', async () => {
    adminEmployees()
    const r = await slotTerminalGuardsRule.compute({ supabase: client() as never, ...CTX })
    expect(r.count).toBe(1)
    expect(r.items[0]).toMatchObject({ id: 'slot:d1:1', name: 'Gone Guard' })
    expect(r.items[0].subText).toContain('via typed phone')
    expect(r.partial).toBeUndefined()
  })

  it('a failed phone read leaves the name-less row unflagged and marks the result partial', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    adminEmployees()
    const r = await slotTerminalGuardsRule.compute({ supabase: client(failedRpcs) as never, ...CTX })
    expect(r.count).toBe(0)
    expect(r.partial).toBe(true)
    expect(r.subtitle).toMatch(/phone numbers could not be read/)
    expect(adminFrom).not.toHaveBeenCalled() // no phone, nothing to look up
  })
})
