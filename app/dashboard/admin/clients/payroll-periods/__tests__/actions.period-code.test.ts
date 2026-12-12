import { describe, it, expect, vi, beforeEach } from 'vitest'

// Failure caught (#3183, PR #3294 R2-B2): a period code such as "2026.09B" saved fine here but the DMC signing step refuses any code outside
// ^[A-Za-z0-9_-]{1,40}$, so the editor was told "Nothing left to sign" for a period that has an unsigned sheet. The code is refused where it is created.
const h = vi.hoisted(() => ({ insert: vi.fn(), update: vi.fn(), eqs: [] as [string, unknown][], rows: [{ id: 'p1' }] as { id: string }[] }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      insert: (...a: unknown[]) => { h.insert(...a); return Promise.resolve({ error: null }) },
      update: (...a: unknown[]) => {
        h.update(...a)
        const q: { eq: (c: string, v: unknown) => typeof q; select: () => Promise<unknown> } = {
          eq: (c, v) => { h.eqs.push([c, v]); return q },
          select: async () => ({ data: h.rows, error: null }),
        }
        return q
      },
    }),
  }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { payroll: { period: { close: 'c', open: 'o' } } }, logAuditEvent: async () => {} }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { addPayrollPeriod, updatePayrollPeriod } from '../actions'

// the edit form sends the code it was opened with (PayrollPeriodsTable): `original` defaults to the submitted code (an untouched code)
const form = (code: string, original: string = code) => {
  const fd = new FormData()
  fd.set('period_code', code)
  fd.set('original_period_code', original)
  fd.set('start_date', '2026-09-01')
  fd.set('end_date', '2026-09-15')
  fd.set('batch_id', 'b1')
  return fd
}
const MSG = 'Period code may only use letters, digits, - and _ (max 40).'

beforeEach(() => {
  vi.clearAllMocks()
  h.eqs = []
  h.rows = [{ id: 'p1' }]
})

describe('payroll period code shape', () => {
  it.each(['2026.09B', 'a b', '<b>', 'a'.repeat(41)])('refuses %j on add and on update, and writes nothing', async (code) => {
    await expect(addPayrollPeriod(form(code))).rejects.toThrow(MSG)
    await expect(updatePayrollPeriod('p1', form(code, '2026-09B'))).rejects.toThrow(MSG)
    expect(h.insert).not.toHaveBeenCalled()
    expect(h.update).not.toHaveBeenCalled()
  })

  // Failure caught (PR #3294 R3-B5): an existing period named 2026.09B could not take an edit of only its release date, because the form resubmits the
  // unchanged code and the new shape check rejected the whole update.
  it('saves an edit that leaves a legacy non-conforming code unchanged, but refuses changing it to another non-conforming one', async () => {
    await updatePayrollPeriod('p1', form('2026.09B'))
    expect(h.update).toHaveBeenCalledTimes(1)
    // Failure caught (PR #3294 R4-B4): writing the unchanged code back overwrote a rename saved by someone else since the form loaded.
    expect(h.update.mock.calls[0][0]).not.toHaveProperty('period_code')
    expect(h.update.mock.calls[0][0]).toHaveProperty('start_date', '2026-09-01')
    await expect(updatePayrollPeriod('p1', form('2026.09C', '2026.09B'))).rejects.toThrow(MSG)
    expect(h.update).toHaveBeenCalledTimes(1)
  })

  // Failure caught (PR #3294 R5-B3): two editors open SEP_A; one renames it SEP_B; the other changes only a date and saves the still-open form, which
  // resubmits SEP_A. Judged against the stored code that looked like a valid rename and was written back, orphaning DMCs created under SEP_B.
  it('a real rename only applies over the code the form was opened with; a lost race is refused, not written', async () => {
    await updatePayrollPeriod('p1', form('SEP_B', 'SEP_A'))
    expect(h.update.mock.calls[0][0]).toHaveProperty('period_code', 'SEP_B')
    expect(h.eqs).toContainEqual(['period_code', 'SEP_A'])
    // someone else already renamed it: the guarded update matches no row
    h.rows = []
    await expect(updatePayrollPeriod('p1', form('SEP_B', 'SEP_A'))).rejects.toThrow('changed by someone else')
  })

  // Failure caught (PR #3294 R6-B3): the stored code ' SEP_A ' (padded) was trimmed to 'SEP_A' before the guard, so a rename matched no row (false
  // "changed by someone else") and correcting it to 'SEP_A' counted as untouched: nothing written while "saved" showed.
  it('compares and guards on the exact stored code, so a padded stored code can be renamed or trimmed', async () => {
    await updatePayrollPeriod('p1', form('SEP_A', ' SEP_A '))
    expect(h.update.mock.calls[0][0]).toHaveProperty('period_code', 'SEP_A')
    expect(h.eqs).toContainEqual(['period_code', ' SEP_A '])
  })

  // Failure caught (PR #3294 R7-B1): a date-only edit of the padded stored code ' SEP_A ' submits it unchanged, but it was compared after trimming, so it
  // counted as a rename and 'SEP_A' was written over it, orphaning the DMCs saved under ' SEP_A '.
  it('a padded stored code left alone is not renamed by a date-only edit', async () => {
    await updatePayrollPeriod('p1', form(' SEP_A ', ' SEP_A '))
    expect(h.update.mock.calls[0][0]).not.toHaveProperty('period_code')
    expect(h.eqs.map(([c]) => c)).toEqual(['id'])
  })

  // Failure caught (PR #3294 R8-B1): a legacy code (2026.09B) submitted with a stray trailing space differs from the stored one raw, so it counted as a
  // rename; the trimmed code then failed the shape check and a date-only edit of that period was refused.
  it('a legacy code submitted with only stray padding is still a date-only edit', async () => {
    await updatePayrollPeriod('p1', form('2026.09B ', '2026.09B'))
    expect(h.update).toHaveBeenCalledTimes(1)
    expect(h.update.mock.calls[0][0]).not.toHaveProperty('period_code')
    expect(h.eqs.map(([c]) => c)).toEqual(['id'])
  })

  it('an untouched code is omitted from the update and the update is not conditioned on it', async () => {
    await updatePayrollPeriod('p1', form('SEP_A'))
    expect(h.update.mock.calls[0][0]).not.toHaveProperty('period_code')
    expect(h.eqs.map(([c]) => c)).toEqual(['id'])
  })

  it('still saves a well-formed code', async () => {
    await addPayrollPeriod(form('2026-09B'))
    await updatePayrollPeriod('p1', form('2026-09B'))
    expect(h.insert).toHaveBeenCalledTimes(1)
    expect(h.update).toHaveBeenCalledTimes(1)
  })
})
