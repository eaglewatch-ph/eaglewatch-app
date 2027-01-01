import { beforeEach, describe, expect, it, vi } from 'vitest'

// Guard phones are closed to column SELECT (migration F2). saveSlot's phone is tri-state (employee override first, else
// keep when undefined), a keep-save reads the phone back through branch_guard_slot_phones before undo can be recorded,
// and getSlotHistory selects non-phone columns (service role, behind the slot gate) and merges guard_slot_history_phones
// by id on the session client.

const m = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  setResult: { data: 'saved', error: null } as { data: unknown; error: unknown },
  slotPhoneRows: [] as Array<Record<string, unknown>>,
  slotPhoneError: null as unknown,
  historyPhoneRows: [] as Array<Record<string, unknown>>,
  historyPhoneError: null as unknown,
  historyRows: [] as Array<Record<string, unknown>>,
  historySelect: vi.fn(),
  historyEq: vi.fn(),
  historyError: null as unknown,
  historyStatus: undefined as number | undefined,
  adminCreated: vi.fn(),
  access: { isAdmin: true, userId: 'u1' },
  sectionView: vi.fn(async () => undefined),
  contact: '0917' as string | null,
  soundoffRows: [] as Array<{ guard_id: string; submitted_at: string }>,
  soundoffError: null as unknown,
  soundoffCalls: [] as unknown[][],
}))

vi.mock('next/cache', () => ({ revalidatePath: m.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => m.access }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  assertSectionView: m.sectionView,
}))
vi.mock('@/lib/dtr-scope', () => ({ getManpowerEditableDetachmentIds: async () => ['det-other'] }))
// The service-role client serves the history table and nothing else: no phone RPC on it.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    m.adminCreated()
    return {
      from: (table: string) => {
        if (table !== 'guard_slot_history') throw new Error(`${table} read on the service-role client`)
        const chain = {
          select: (cols: string) => { m.historySelect(cols); return chain },
          eq: (col: string, v: unknown) => { m.historyEq(col, v); return chain },
          order: () => chain,
          limit: async () => ({ data: m.historyError || m.historyStatus === 0 ? null : m.historyRows, error: m.historyError, status: m.historyStatus }),
        }
        return chain
      },
    }
  },
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: async () => ({ contact_number: m.contact }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: (fn: string, args: Record<string, unknown>) => {
      m.rpcCalls.push({ fn, args })
      if (fn === 'set_guard_slot') return Promise.resolve(m.setResult)
      const rows = fn === 'branch_guard_slot_phones' ? m.slotPhoneRows : m.historyPhoneRows
      const error = fn === 'branch_guard_slot_phones' ? m.slotPhoneError : m.historyPhoneError
      const b: Record<string, unknown> = {
        order: () => b,
        range: () => b,
        then: (res: (v: unknown) => unknown) => Promise.resolve({ data: error ? null : rows, error }).then(res),
      }
      return b
    },
    from: (table: string) => {
      if (table === 'employees') return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { full_name: 'Juan Cruz' }, error: null }) }) }) }
      if (table === 'guard_soundoffs') {
        const chain: Record<string, unknown> = {}
        for (const k of ['select', 'eq', 'is', 'gte', 'order']) chain[k] = (...a: unknown[]) => { m.soundoffCalls.push([k, ...a]); return chain }
        chain.limit = async () => ({ data: m.soundoffError ? null : m.soundoffRows, error: m.soundoffError })
        return chain
      }
      throw new Error(`${table} read on the session client`)
    },
  }),
}))

import { saveSlot, getSlotHistory, getRecentStarters } from '../slot-actions'

const setCall = () => m.rpcCalls.find((c) => c.fn === 'set_guard_slot')!

beforeEach(() => {
  vi.clearAllMocks()
  m.rpcCalls.length = 0
  m.setResult = { data: 'saved', error: null }
  m.slotPhoneRows = []
  m.slotPhoneError = null
  m.historyPhoneRows = []
  m.historyPhoneError = null
  m.historyRows = []
  m.historyError = null
  m.historyStatus = undefined
  m.access = { isAdmin: true, userId: 'u1' }
  m.contact = '0917'
  m.soundoffRows = []
  m.soundoffError = null
  m.soundoffCalls.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('saveSlot phone tri-state', () => {
  it('a string sends the trimmed phone and no keep flag', async () => {
    await saveSlot('det-1', 2, 'Pedro', ' 0918 ', null)
    expect(setCall().args).toEqual({ p_detachment_id: 'det-1', p_slot: 2, p_name: 'Pedro', p_phone: '0918', p_employee_id: null })
  })

  it('null is an intentional clear: p_phone null and NO keep flag', async () => {
    await saveSlot('det-1', 2, 'Pedro', null, null)
    expect(setCall().args).toMatchObject({ p_phone: null })
    expect(setCall().args).not.toHaveProperty('p_keep_phone')
  })

  it('undefined keeps the stored phone: p_keep_phone true, p_phone ignored (null)', async () => {
    await saveSlot('det-1', 2, 'Pedro', undefined, null)
    expect(setCall().args).toMatchObject({ p_phone: null, p_keep_phone: true })
  })

  it('the employee override comes FIRST: a picked employee with an undefined phone writes the contact number, keep is false', async () => {
    await saveSlot('det-1', 2, null, undefined, 'e1')
    expect(setCall().args).toEqual({ p_detachment_id: 'det-1', p_slot: 2, p_name: 'Juan Cruz', p_phone: '0917', p_employee_id: 'e1' })
    expect(setCall().args).not.toHaveProperty('p_keep_phone')
    // no read-back: the phone is the employee's
    expect(m.rpcCalls.map((c) => c.fn)).toEqual(['set_guard_slot'])
  })

  it('linkSlot-style save (name and phone null, employee set) keeps the employee contact number', async () => {
    await saveSlot('det-1', 5, null, null, 'e1', { revalidate: false })
    expect(setCall().args).toMatchObject({ p_name: 'Juan Cruz', p_phone: '0917', p_employee_id: 'e1' })
  })
})

describe('keep-save undo read-back', () => {
  it('reads the slot phone back through branch_guard_slot_phones for that detachment and reports it as persisted', async () => {
    m.slotPhoneRows = [{ detachment_id: 'det-1', slot_number: 2, guard_phone: '0555' }, { detachment_id: 'det-1', slot_number: 3, guard_phone: '0999' }]
    const r = await saveSlot('det-1', 2, 'Pedro', undefined, null)
    expect(r).toEqual({ status: 'saved', persisted: { name: 'Pedro', phone: '0555', employeeId: null } })
    expect(m.rpcCalls[1]).toEqual({ fn: 'branch_guard_slot_phones', args: { p_detachment_ids: ['det-1'] } })
  })

  it('no phone row for the slot reads back as null', async () => {
    m.slotPhoneRows = []
    await expect(saveSlot('det-1', 2, 'Pedro', undefined, null)).resolves.toMatchObject({ persisted: { phone: null } })
  })

  it('a FAILED read-back rejects (so no undo is registered) but the write landed and the page was revalidated', async () => {
    m.slotPhoneError = { message: 'boom' }
    await expect(saveSlot('det-1', 2, 'Pedro', undefined, null)).rejects.toThrow('phone could not be read back')
    expect(m.revalidatePath).toHaveBeenCalled()
  })

  it('stale and cleared never read back', async () => {
    m.setResult = { data: 'stale', error: null }
    await saveSlot('det-1', 2, 'Pedro', undefined, null)
    m.setResult = { data: 'cleared', error: null }
    await saveSlot('det-1', 2, null, undefined, null)
    expect(m.rpcCalls.filter((c) => c.fn !== 'set_guard_slot')).toEqual([])
  })

  // 55P03 = set_guard_slot's own "locked slot phone could not be read" refusal (non-retryable code, so PostgREST does not loop).
  it.each(['40001', '55P03'])('a database refusal (%s) is the constant retry message', async (code) => {
    m.setResult = { data: null, error: { code, message: 'refused' } }
    await expect(saveSlot('det-1', 2, 'Pedro', undefined, null)).rejects.toThrow('Could not save the slot — try again.')
  })
})

describe('getSlotHistory', () => {
  const lines = [
    { id: 'h1', slot_number: 5, action: 'assign', old_guard_name: null, new_guard_name: null, changed_at: '2026-11-01T00:00:00Z' },
    { id: 'h2', slot_number: 1, action: 'remove', old_guard_name: 'Juan', new_guard_name: null, changed_at: '2026-10-01T00:00:00Z' },
  ]

  it('selects NO phone column, then merges guard_slot_history_phones by id (a missing row is null)', async () => {
    m.historyRows = lines
    m.historyPhoneRows = [{ id: 'h1', old_guard_phone: null, new_guard_phone: '0917' }]
    const out = await getSlotHistory('det-1')
    expect(String(m.historySelect.mock.calls[0][0])).not.toMatch(/phone/)
    expect(m.rpcCalls).toEqual([{ fn: 'guard_slot_history_phones', args: { p_ids: ['h1', 'h2'] } }])
    expect(out[0]).toMatchObject({ id: 'h1', new_guard_name: null, new_guard_phone: '0917', old_guard_phone: null })
    expect(out[1]).toMatchObject({ id: 'h2', old_guard_phone: null, new_guard_phone: null })
    expect(out.some((r) => r.phones_unavailable)).toBe(false)
  })

  it('a failed phone read keeps the list and flags phones_unavailable', async () => {
    m.historyRows = lines
    m.historyPhoneError = { message: 'boom' }
    const out = await getSlotHistory('det-1')
    expect(out).toHaveLength(2)
    expect(out.every((r) => r.phones_unavailable === true && r.old_guard_phone === null)).toBe(true)
  })

  it('an empty history makes no phone call', async () => {
    await expect(getSlotHistory('det-1')).resolves.toEqual([])
    expect(m.rpcCalls).toEqual([])
  })

  // Catches: the list going back to the session client, or a service-role read that is not limited to the asked store.
  it('reads the history with the service role for that detachment only', async () => {
    m.historyRows = lines
    await expect(getSlotHistory('det-1')).resolves.toHaveLength(2)
    expect(m.adminCreated).toHaveBeenCalledTimes(1)
    expect(m.historyEq.mock.calls).toEqual([['detachment_id', 'det-1']])
  })

  // Catches: a failed read showing as "no history".
  it('a failed history read rejects with the fixed message', async () => {
    m.historyError = { code: 'XX000', message: 'db text' }
    await expect(getSlotHistory('det-1')).rejects.toThrow('Could not load the history — try again.')
    // a request that never reached the server resolves with no error and status 0
    m.historyError = null
    m.historyStatus = 0
    await expect(getSlotHistory('det-1')).rejects.toThrow('Could not load the history — try again.')
  })

  // Catches: the service-role read running for a caller either gate turns away.
  it('a refused gate reads nothing', async () => {
    m.historyRows = lines
    m.access = { isAdmin: false, userId: 'u1' }
    await expect(getSlotHistory('det-1')).rejects.toThrow(/not in your scope/)
    m.access = { isAdmin: true, userId: 'u1' }
    m.sectionView.mockRejectedValueOnce(new Error('Forbidden: section'))
    await expect(getSlotHistory('det-1')).rejects.toThrow('Forbidden: section')
    expect(m.adminCreated).not.toHaveBeenCalled()
    expect(m.historySelect).not.toHaveBeenCalled()
  })
})

describe('getRecentStarters', () => {
  // Catches: an SA reading who reported at a store outside their scope.
  it('an SA whose scope lacks the store is refused before any read', async () => {
    m.access = { isAdmin: false, userId: 'u1' }
    await expect(getRecentStarters('det-1')).rejects.toThrow(/not in your scope/)
    expect(m.soundoffCalls).toEqual([])
  })

  // Catches: a guard listed twice or with an older Start; End, deleted, other-store or older reports counted.
  it('returns each guard once with the newest Start, from this store\'s live Starts of the last 14 days', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-31T04:00:00Z'))
    m.soundoffRows = [
      { guard_id: 'g2', submitted_at: '2026-12-30T22:00:00+00:00' },
      { guard_id: 'g1', submitted_at: '2026-12-29T22:00:00+00:00' },
      { guard_id: 'g2', submitted_at: '2026-12-28T22:00:00+00:00' },
    ]
    await expect(getRecentStarters('det-1')).resolves.toEqual([
      { guardId: 'g2', lastStartAt: '2026-12-30T22:00:00+00:00' },
      { guardId: 'g1', lastStartAt: '2026-12-29T22:00:00+00:00' },
    ])
    expect(m.soundoffCalls).toEqual([
      ['select', 'guard_id, submitted_at'],
      ['eq', 'detachment_id', 'det-1'],
      ['eq', 'type', 'start'],
      ['is', 'deleted_at', null],
      ['gte', 'submitted_at', '2026-12-17T04:00:00.000Z'],
      ['order', 'submitted_at', { ascending: false }],
      ['order', 'id', { ascending: false }],
    ])
  })

  // Catches: a failed read passing as "nobody reported here", with nothing logged.
  it('a failed read rejects with the fixed message', async () => {
    m.soundoffError = { code: 'XX000', message: 'db text' }
    await expect(getRecentStarters('det-1')).rejects.toThrow('Could not load the recent guards — try again.')
  })
})

