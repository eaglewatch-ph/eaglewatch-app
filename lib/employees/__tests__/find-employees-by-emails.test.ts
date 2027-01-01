import { describe, it, expect, vi, beforeEach } from 'vitest'

// The DEFINER trigger `check_employee_email_uniqueness` enforces the UNION of
// NEW.email and NEW.emails[], normalized `lower(trim(...))`, against every
// other row's `email` OR any element of its `emails[]`. createEmployee's
// pre-check has to ask the same question, or the friendly "possible duplicate"
// dialog is skipped and the operator gets a raw database error instead.

const { createAdminClient } = vi.hoisted(() => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))

import { findEmployeesByEmails } from '../pii-lookup'

/** Records every filter the lookup issues, and answers from a tiny fixture. */
function stubDb(rows: { id: string; email?: string; emails?: string[] }[]) {
  const calls: { kind: 'ilike' | 'contains'; needle: string }[] = []
  createAdminClient.mockReturnValue({
    from: () => ({
      select: () => ({
        ilike: (_col: string, needle: string) => {
          calls.push({ kind: 'ilike', needle })
          return Promise.resolve({
            data: rows.filter((r) => (r.email ?? '').toLowerCase() === needle)
              .map((r) => ({ id: r.id, full_name: r.id, employee_type: 'guard' })),
            error: null,
          })
        },
        contains: (_col: string, needles: string[]) => {
          calls.push({ kind: 'contains', needle: needles[0] })
          return Promise.resolve({
            data: rows.filter((r) => (r.emails ?? []).includes(needles[0]))
              .map((r) => ({ id: r.id, full_name: r.id, employee_type: 'guard' })),
            error: null,
          })
        },
      }),
    }),
  })
  return calls
}

beforeEach(() => vi.clearAllMocks())

describe('findEmployeesByEmails', () => {
  const GATE = 'test'

  it('CONTROL — finds a duplicate on the scalar email column', async () => {
    stubDb([{ id: 'e1', email: 'sample@example.test' }])
    expect((await findEmployeesByEmails(['sample@example.test'], GATE)).map((r) => r.id)).toEqual(['e1'])
  })

  it('finds a duplicate that lives in the other row’s emails ARRAY', async () => {
    // The original bug this whole check exists for: one guard’s address sitting in
    // someone else’s secondary list.
    stubDb([{ id: 'e2', email: 'other@example.test', emails: ['sample@example.test'] }])
    expect((await findEmployeesByEmails(['sample@example.test'], GATE)).map((r) => r.id)).toEqual(['e2'])
  })

  it('checks the NEW row’s secondary addresses, not only its primary', async () => {
    // The gap being closed. Pre-checking `email` alone missed this entirely:
    // the primary is clean, the collision is on the second address.
    stubDb([{ id: 'e3', email: 'taken@example.test' }])
    const found = await findEmployeesByEmails(['fresh@example.test', 'taken@example.test'], GATE)
    expect(found.map((r) => r.id)).toEqual(['e3'])
  })

  // Contract test, not a pin on this function's own normalization: the
  // singular findEmployeesByEmail re-normalizes each needle before querying, so
  // deleting the trim/lowercase HERE leaves matching correct and only breaks
  // de-duplication — which is what the next test catches. Verified by sabotage:
  // removing the outer normalization reds the de-dupe row and not this one.
  it('normalizes case and whitespace the way the trigger does', async () => {
    const calls = stubDb([{ id: 'e4', email: 'sample@example.test' }])
    expect((await findEmployeesByEmails(['  SAMPLE@Example.TEST '], GATE)).map((r) => r.id)).toEqual(['e4'])
    expect(calls.every((c) => c.needle === 'sample@example.test')).toBe(true)
  })

  it('de-duplicates both the addresses asked about and the rows returned', async () => {
    // A row matching on BOTH arms must appear once; the same address given
    // twice (primary also listed in `emails`) must not be queried twice.
    const calls = stubDb([{ id: 'e5', email: 'dup@example.test', emails: ['dup@example.test'] }])
    const found = await findEmployeesByEmails(['dup@example.test', 'DUP@example.test '], GATE)
    expect(found.map((r) => r.id)).toEqual(['e5'])
    expect(calls).toHaveLength(2) // one ilike + one contains, for ONE distinct needle
  })

  it('asks nothing when every address is blank', async () => {
    const calls = stubDb([{ id: 'e6', email: 'x@example.test' }])
    expect(await findEmployeesByEmails([null, undefined, '', '   '], GATE)).toEqual([])
    expect(calls).toEqual([])
    expect(createAdminClient).not.toHaveBeenCalled()
  })
})
