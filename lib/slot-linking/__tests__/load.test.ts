import { afterEach, describe, expect, it, vi } from 'vitest'
import { phoneRpcClient, type PhoneRpcClientOptions } from '@/__tests__/helpers/phone-rpc-client'

vi.mock('@/lib/employees/pii-lookup', () => ({ loadAllEmployeePii: async () => new Map() }))

import { loadUnlinkedWorklist } from '../load'

// Phones are closed to column SELECT (migration F2): the worklist reads names from the tables and phones from the gated RPCs,
// and merges them by (detachment_id, slot_number) / temp-out id. A failed phone read throws: a typed phone is the identity the
// admin links by and passes back as the compare-and-swap expectation, so a blank one would mis-link or answer 'stale'.
const DET = { id: 'd1', name: 'Alpha', client_id: 'c1', store_group: null, clients: { name: 'McDonalds' } }
const PHONE_SLOT_1 = '09000000001'
const PHONE_TEMP = '09000000009'

const fixture = (over: { rpcs?: PhoneRpcClientOptions['rpcs'] } = {}) => phoneRpcClient({
  tables: {
    branch_guard_slots: [
      { id: 's1', detachment_id: 'd1', slot_number: 1, guard_name: null, employee_id: null },
      { id: 's2', detachment_id: 'd1', slot_number: 2, guard_name: 'Juan Typed', employee_id: null },
    ],
    temp_out_guards: [{ id: 't1', detachment_id: 'd1', guard_name: null }],
    employees: [],
    detachments: [DET],
  },
  rpcs: {
    branch_guard_slot_phones: [{ detachment_id: 'd1', slot_number: 1, guard_phone: PHONE_SLOT_1 }],
    temp_out_guard_phones: [{ id: 't1', guard_phone: PHONE_TEMP }],
    client_exam_duty_stores: [],
    ...over.rpcs,
  },
})

afterEach(() => vi.restoreAllMocks())

describe('loadUnlinkedWorklist phone merge', () => {
  it('merges phones by (detachment_id, slot_number) and temp-out id: a name-less slot / temp-out row stays on the list with its number', async () => {
    const c = fixture()
    const rows = await loadUnlinkedWorklist(c as never)
    const slot1 = rows.find((r) => r.rowId === 'd1:1')!
    expect(slot1).toMatchObject({ kind: 'slot', typedName: '', rawGuardName: null, typedPhone: PHONE_SLOT_1, storeName: 'Alpha' })
    // a named slot with no phone entry: phone null, still listed
    expect(rows.find((r) => r.rowId === 'd1:2')).toMatchObject({ typedName: 'Juan Typed', typedPhone: null })
    expect(rows.find((r) => r.rowId === 't1')).toMatchObject({ kind: 'temp_out', rawGuardName: null, typedPhone: PHONE_TEMP })
    // the phone reads go through the RPCs, never a column select of guard_phone
    const fns = c.rpcCalls.map((x) => x.fn)
    expect(fns).toContain('branch_guard_slot_phones')
    expect(fns).toContain('temp_out_guard_phones')
    for (const call of c.fromCalls) for (const [m, a] of call.ops) if (m === 'select') expect(String(a[0])).not.toMatch(/phone/)
  })

  it('a slot with no name AND no phone (not in the RPC answer) is not a worklist row', async () => {
    const c = fixture({ rpcs: { branch_guard_slot_phones: [] } })
    const rows = await loadUnlinkedWorklist(c as never)
    expect(rows.map((r) => r.rowId).sort()).toEqual(['d1:2', 't1'])
  })

  it.each([
    ['slot', { branch_guard_slot_phones: { error: 'boom' } }],
    ['temp-out', { temp_out_guard_phones: { error: 'boom' } }],
  ] as const)('throws when the %s phone read fails (never lists blank identities)', async (_n, rpcs) => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(loadUnlinkedWorklist(fixture({ rpcs }) as never)).rejects.toThrow('guard phone read failed')
  })
})
