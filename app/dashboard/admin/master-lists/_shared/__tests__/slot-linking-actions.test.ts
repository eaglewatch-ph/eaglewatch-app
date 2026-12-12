import { beforeEach, describe, expect, it, vi } from 'vitest'

// The link actions re-read "is this slot still unlinked?" and then wrote in a separate transaction: a slot that
// changed in between was blindly overwritten. They now pass the identity they read as `expect` to saveSlot, and a
// `stale` answer is a skipped row (the batch continues). A failed re-read fails that row instead of being ignored.

const m = vi.hoisted(() => ({
  saveSlot: vi.fn(),
  slotReads: new Map<string, { data: unknown; error: unknown }>(),
  slotSelect: vi.fn(),
  rpc: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin: async () => ({ isAdmin: true, userId: 'u1' }) }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
  assertSectionView: async () => undefined,
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ error: 'limited' }) }))
vi.mock('@/lib/slot-linking/load', () => ({ loadUnlinkedWorklist: async () => [] }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: async () => ({ contact_number: '0917' }) }))
vi.mock('../slot-actions', () => ({ saveSlot: (...a: unknown[]) => m.saveSlot(...a) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: (fn: string, args: unknown) => m.rpc(fn, args),
    from: (table: string) => {
      if (table === 'employees') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { full_name: 'Juan Cruz', status: 'active' }, error: null }) }) }) }
      }
      let slot = 0
      const chain = {
        select: (cols: string) => { m.slotSelect(cols); return chain },
        eq: (col: string, v: unknown) => { if (col === 'slot_number') slot = v as number; return chain },
        maybeSingle: async () => m.slotReads.get(String(slot)) ?? { data: null, error: null },
      }
      return chain
    },
  }),
}))

import { linkSlot, linkSlotsBulk, linkTempOut } from '../slot-linking-actions'

const saveResult = (status: string) => ({ status, persisted: { name: 'Juan Cruz', phone: '0917', employeeId: 'e1' } })
const expected = { name: 'Juan', phone: '09' }
const typed = { data: { employee_id: null, guard_name: 'Juan', guard_phone: '09' }, error: null }

beforeEach(() => {
  vi.clearAllMocks()
  m.slotReads = new Map([['1', typed], ['2', typed], ['3', typed]])
  m.saveSlot.mockResolvedValue(saveResult('saved'))
  m.rpc.mockResolvedValue({ data: 'linked', error: null })
})

describe('linkSlotsBulk', () => {
  const pairs = [1, 2, 3].map((n) => ({ detachmentId: 'det-1', slotNumber: n, employeeId: 'e1', expected }))

  it('passes the slot identity it read as the expectation', async () => {
    await expect(linkSlotsBulk(pairs.slice(0, 1))).resolves.toEqual({ ok: true, linked: 1, skipped: 0 })
    expect(m.saveSlot).toHaveBeenCalledWith('det-1', 1, null, null, 'e1', {
      revalidate: false, expect: { name: 'Juan', phone: '09', employeeId: null },
    })
  })

  it('a stale slot is skipped and the batch continues', async () => {
    m.saveSlot.mockResolvedValueOnce(saveResult('stale'))
    await expect(linkSlotsBulk(pairs)).resolves.toEqual({ ok: true, linked: 2, skipped: 1 })
    expect(m.saveSlot).toHaveBeenCalledTimes(3)
  })

  it('a re-read ERROR fails that row (no write attempted), the rest continue', async () => {
    m.slotReads.set('2', { data: null, error: { message: 'connection reset' } })
    await expect(linkSlotsBulk(pairs)).resolves.toEqual({ ok: true, linked: 2, skipped: 1 })
    expect(m.saveSlot).toHaveBeenCalledTimes(2)
    expect(m.saveSlot).not.toHaveBeenCalledWith('det-1', 2, expect.anything(), expect.anything(), expect.anything(), expect.anything())
  })

  it('a rejected write is skipped, not thrown', async () => {
    m.saveSlot.mockRejectedValueOnce(new Error('Could not save the slot — try again.'))
    await expect(linkSlotsBulk(pairs.slice(0, 1))).resolves.toEqual({ ok: true, linked: 0, skipped: 1 })
  })
})

describe('the worklist row\'s identity is the expectation, never a fresh re-read (R2-B1 / R2-F1)', () => {
  const changed = { data: { employee_id: null, guard_name: 'Pedro', guard_phone: '0918' }, error: null }

  it('linkSlot: a slot retyped to another UNLINKED guard since the worklist loaded is expected as the row the user saw', async () => {
    m.slotReads.set('1', changed)
    await linkSlot('det-1', 1, 'e1', expected)
    expect(m.saveSlot).toHaveBeenCalledWith('det-1', 1, null, null, 'e1', {
      revalidate: false, expect: { name: 'Juan', phone: '09', employeeId: null },
    })
  })

  it('linkSlot: a legacy row with a NULL guard_name (worklist shows \'\') is NOT stale — the raw null is the expectation', async () => {
    m.slotReads.set('1', { data: { employee_id: null, guard_name: null, guard_phone: '09' }, error: null })
    await expect(linkSlot('det-1', 1, 'e1', { name: null, phone: '09' })).resolves.toEqual({ ok: true })
    expect(m.saveSlot).toHaveBeenCalledWith('det-1', 1, null, null, 'e1', {
      revalidate: false, expect: { name: null, phone: '09', employeeId: null },
    })
  })

  it('linkSlotsBulk: the pair\'s identity, not the fresh read, is the expectation (a retyped slot comes back stale = skipped)', async () => {
    m.slotReads.set('1', changed)
    m.saveSlot.mockResolvedValueOnce(saveResult('stale'))
    await expect(linkSlotsBulk([{ detachmentId: 'det-1', slotNumber: 1, employeeId: 'e1', expected }]))
      .resolves.toEqual({ ok: true, linked: 0, skipped: 1 })
    expect(m.saveSlot).toHaveBeenCalledWith('det-1', 1, null, null, 'e1', {
      revalidate: false, expect: { name: 'Juan', phone: '09', employeeId: null },
    })
  })

  it('linkSlotsBulk: a legacy NULL-name pair links (expectation carries the raw null)', async () => {
    m.slotReads.set('1', { data: { employee_id: null, guard_name: null, guard_phone: '09' }, error: null })
    await expect(linkSlotsBulk([{ detachmentId: 'det-1', slotNumber: 1, employeeId: 'e1', expected: { name: null, phone: '09' } }]))
      .resolves.toEqual({ ok: true, linked: 1, skipped: 0 })
    expect(m.saveSlot).toHaveBeenCalledWith('det-1', 1, null, null, 'e1', {
      revalidate: false, expect: { name: null, phone: '09', employeeId: null },
    })
  })
})

describe('linkSlot', () => {
  it('passes the slot identity it read and reports ok when saved', async () => {
    await expect(linkSlot('det-1', 1, 'e1', expected)).resolves.toEqual({ ok: true })
    expect(m.saveSlot).toHaveBeenCalledWith('det-1', 1, null, null, 'e1', {
      revalidate: false, expect: { name: 'Juan', phone: '09', employeeId: null },
    })
  })

  it('a stale slot returns a refresh message instead of ok', async () => {
    m.saveSlot.mockResolvedValue(saveResult('stale'))
    await expect(linkSlot('det-1', 1, 'e1', expected)).resolves.toEqual({ error: 'This slot changed since it was loaded — refresh and try again.' })
  })

  it('a slot that is ALREADY LINKED since the worklist loaded is reported, never overwritten (no write)', async () => {
    m.slotReads.set('1', { data: { employee_id: 'e2', guard_name: 'Pedro', guard_phone: '0918' }, error: null })
    await expect(linkSlot('det-1', 1, 'e1', expected)).resolves.toEqual({ error: 'This slot changed since it was loaded — refresh and try again.' })
    expect(m.saveSlot).not.toHaveBeenCalled()
  })

  it('a slot that is ABSENT (emptied since the worklist loaded) is reported, nothing is inserted (no write)', async () => {
    m.slotReads.set('1', { data: null, error: null })
    await expect(linkSlot('det-1', 1, 'e1', expected)).resolves.toEqual({ error: 'This slot changed since it was loaded — refresh and try again.' })
    expect(m.saveSlot).not.toHaveBeenCalled()
  })

  it('a slot read error returns a retry message and writes nothing', async () => {
    m.slotReads.set('1', { data: null, error: { message: 'connection reset' } })
    await expect(linkSlot('det-1', 1, 'e1', expected)).resolves.toEqual({ error: 'Could not check the slot — try again.' })
    expect(m.saveSlot).not.toHaveBeenCalled()
  })
})

describe('linkTempOut', () => {
  const typedOut = { name: 'Juan', phone: '09' }

  it('is ONE link_temp_out_guard call: the typed identity the user saw is the expectation, the employee canonical values are written', async () => {
    await expect(linkTempOut('t1', 'e1', typedOut)).resolves.toEqual({ ok: true })
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.rpc).toHaveBeenCalledWith('link_temp_out_guard', {
      p_id: 't1', p_employee_id: 'e1', p_name: 'Juan Cruz', p_phone: '0917', p_exp_name: 'Juan', p_exp_phone: '09',
    })
  })

  it('a NULL typed phone is sent as a null expectation (the row has none)', async () => {
    await linkTempOut('t1', 'e1', { name: 'Juan', phone: null })
    expect(m.rpc).toHaveBeenCalledWith('link_temp_out_guard', expect.objectContaining({ p_exp_name: 'Juan', p_exp_phone: null }))
  })

  it("'stale' (changed, already linked or hidden) returns a refresh message", async () => {
    m.rpc.mockResolvedValue({ data: 'stale', error: null })
    await expect(linkTempOut('t1', 'e1', typedOut)).resolves.toEqual({ error: 'This temp-out entry changed or is no longer yours to edit — refresh and try again.' })
  })

  it('42501 (not allowed to edit this row) is a refusal, not a retry', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'raw db text' } })
    await expect(linkTempOut('t1', 'e1', typedOut)).resolves.toEqual({ error: 'This temp-out entry is no longer yours to edit — refresh and try again.' })
  })

  it('any other RPC error returns the constant retry message (no raw text)', async () => {
    m.rpc.mockResolvedValue({ data: null, error: { code: '57014', message: 'connection reset' } })
    await expect(linkTempOut('t1', 'e1', typedOut)).resolves.toEqual({ error: 'Could not link the guard to the temp-out entry — try again.' })
  })

  it('an unexpected RPC answer is not ok', async () => {
    m.rpc.mockResolvedValue({ data: null, error: null })
    await expect(linkTempOut('t1', 'e1', typedOut)).resolves.toHaveProperty('error')
  })
})

describe('readSlotIdentity (via linkSlot)', () => {
  it('never selects a phone column from the session client (closed by migration F2)', async () => {
    await linkSlot('det-1', 1, 'e1', expected)
    expect(m.slotSelect).toHaveBeenCalledWith('employee_id, guard_name')
    expect(String(m.slotSelect.mock.calls[0][0])).not.toContain('guard_phone')
  })
})
