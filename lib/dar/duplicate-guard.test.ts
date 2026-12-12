// lib/dar/duplicate-guard.test.ts
import { describe, it, expect } from 'vitest'
import {
  findDuplicateGuardSlots,
  duplicateWithinReportMessage,
  existingClaimMessage,
  loadExistingGuardClaims,
  loadClaimHolders,
  isDarClaimRefusal,
  type DarGuardSlot,
} from './duplicate-guard'

const slot = (over: Partial<DarGuardSlot> = {}): DarGuardSlot => ({
  postId: 'p1', shift: 'DS', guardId: 'g1', ...over,
})

/** The `propagates_to_dtr = true` set — everything except BORROWED. */
const PAYROLL_CODES = ['present', 'AUGMENT', 'day_off', 'VL', 'SL', 'AWOL']

const NAMES: Record<string, string> = { g1: 'Tizuse Sefose', g2: 'Gurano Puvofo' }
const guardName = (id: string) => NAMES[id] ?? id
const POSTS: Record<string, string> = { p1: 'Main Lobby', p2: 'Basement', p3: 'Roof Deck' }
const postName = (id: string) => POSTS[id] ?? null

describe('findDuplicateGuardSlots', () => {
  it('finds the same guard on DS and NS — the §5.3 double-shift collapse', () => {
    const out = findDuplicateGuardSlots([
      slot({ postId: 'p1', shift: 'DS', guardId: 'g1' }),
      slot({ postId: 'p1', shift: 'NS', guardId: 'g1' }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0].guardId).toBe('g1')
    expect(out[0].slots.map(s => s.shift)).toEqual(['DS', 'NS'])
  })

  it('finds the same guard on two different posts', () => {
    const out = findDuplicateGuardSlots([
      slot({ postId: 'p1', guardId: 'g1' }),
      slot({ postId: 'p2', guardId: 'g1' }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0].slots.map(s => s.postId)).toEqual(['p1', 'p2'])
  })

  it('does NOT flag several unmanned posts', () => {
    const out = findDuplicateGuardSlots([
      slot({ postId: 'p1', guardId: null }),
      slot({ postId: 'p2', guardId: null }),
      slot({ postId: 'p3', guardId: null }),
    ])
    expect(out).toEqual([])
  })

  it('does not flag a clean roster', () => {
    expect(findDuplicateGuardSlots([
      slot({ postId: 'p1', guardId: 'g1' }),
      slot({ postId: 'p2', guardId: 'g2' }),
      slot({ postId: 'p3', guardId: null }),
    ])).toEqual([])
  })

  it('does NOT flag a guard whose second row claims no payroll (BORROWED)', () => {
    // The home site marks them BORROWED and the host site files them present.
    // Only one of the two writes a dtr_entries row, so there is no collision.
    expect(findDuplicateGuardSlots([
      slot({ postId: 'p1', guardId: 'g1', claimsPayroll: true }),
      slot({ postId: 'p2', guardId: 'g1', claimsPayroll: false }),
    ])).toEqual([])
  })

  it('does NOT flag two non-payroll rows for one guard either', () => {
    expect(findDuplicateGuardSlots([
      slot({ postId: 'p1', guardId: 'g1', claimsPayroll: false }),
      slot({ postId: 'p2', guardId: 'g1', claimsPayroll: false }),
    ])).toEqual([])
  })

  it('STILL flags two payroll-claiming rows when a third claims nothing', () => {
    const out = findDuplicateGuardSlots([
      slot({ postId: 'p1', guardId: 'g1', claimsPayroll: true }),
      slot({ postId: 'p2', guardId: 'g1', claimsPayroll: true }),
      slot({ postId: 'p3', guardId: 'g1', claimsPayroll: false }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0].slots.map(s => s.postId)).toEqual(['p1', 'p2'])
  })

  it('treats an unstated claimsPayroll as the strict answer', () => {
    // A caller that has not thought about it must get the safe reading.
    expect(findDuplicateGuardSlots([
      slot({ postId: 'p1', guardId: 'g1' }),
      slot({ postId: 'p2', guardId: 'g1' }),
    ])).toHaveLength(1)
  })

  it('reports each duplicated guard once, with all their slots', () => {
    const out = findDuplicateGuardSlots([
      slot({ postId: 'p1', guardId: 'g1' }),
      slot({ postId: 'p2', guardId: 'g1' }),
      slot({ postId: 'p3', guardId: 'g1' }),
      slot({ postId: 'p1', shift: 'NS', guardId: 'g2' }),
      slot({ postId: 'p2', shift: 'NS', guardId: 'g2' }),
    ])
    expect(out.map(g => g.guardId).sort()).toEqual(['g1', 'g2'])
    expect(out.find(g => g.guardId === 'g1')!.slots).toHaveLength(3)
  })
})

describe('duplicateWithinReportMessage', () => {
  it('names the guard and every post, using post names not ids', () => {
    const groups = findDuplicateGuardSlots([
      slot({ postId: 'p1', shift: 'DS', guardId: 'g1' }),
      slot({ postId: 'p2', shift: 'NS', guardId: 'g1' }),
    ])
    const msg = duplicateWithinReportMessage(groups, guardName, postName)
    expect(msg).toContain('Tizuse Sefose')
    expect(msg).toContain('Main Lobby (DS)')
    expect(msg).toContain('Basement (NS)')
    expect(msg).not.toContain('p1')
  })

  it('falls back to the post id when the name is unknown', () => {
    const groups = findDuplicateGuardSlots([
      slot({ postId: 'zzz', guardId: 'g1' }),
      slot({ postId: 'zzz', shift: 'NS', guardId: 'g1' }),
    ])
    expect(duplicateWithinReportMessage(groups, guardName, postName)).toContain('zzz (DS)')
  })

  it('caps the list at three groups', () => {
    const groups = ['a', 'b', 'c', 'd', 'e'].map(g => ({
      guardId: g, slots: [slot({ guardId: g }), slot({ guardId: g, shift: 'NS' })],
    }))
    expect(duplicateWithinReportMessage(groups, guardName, postName)).toContain('+2 more')
  })
})

describe('existingClaimMessage', () => {
  it('names the other detachment so the clash is identifiable', () => {
    const msg = existingClaimMessage([{
      guardId: 'g1', detachmentId: 'd2', detachmentName: 'Ayala North Exchange',
      postName: 'Gate 2', shift: 'NS',
    }], guardName)
    expect(msg).toContain('Tizuse Sefose')
    expect(msg).toContain('Ayala North Exchange')
    expect(msg).toContain('Gate 2 (NS)')
  })

  it('degrades without a detachment name', () => {
    const msg = existingClaimMessage([{
      guardId: 'g2', detachmentId: 'd2', detachmentName: null, postName: null, shift: 'DS',
    }], guardName)
    expect(msg).toContain('Gurano Puvofo')
    expect(msg).toContain('another signed DAR')
  })
})

describe('loadExistingGuardClaims', () => {
  // A minimal PostgREST-shaped stub: records the filters it was given and
  // resolves as a thenable, the way supabase-js does.
  function stubClient(
    rows: unknown[], calls: Record<string, unknown> = {},
    pending: { data?: unknown; error?: unknown; throws?: boolean } = {},
  ) {
    const builder = {
      select: () => builder,
      eq: (col: string, val: unknown) => { calls[`eq:${col}`] = val; return builder },
      in: (col: string, val: unknown) => { calls[`in:${col}`] = val; return builder },
      neq: (col: string, val: unknown) => { calls[`neq:${col}`] = val; return builder },
      then: (res: (v: { data: unknown[]; error: null }) => unknown) =>
        Promise.resolve({ data: rows, error: null }).then(res),
    }
    return {
      from: (t: string) => { calls.table = t; return builder },
      rpc: async (name: string, a: unknown) => {
        calls.rpc = name; calls.rpcArgs = a
        if (pending.throws) throw new Error('transport')
        return { data: pending.data ?? [], error: pending.error ?? null }
      },
    }
  }

  it('excludes draft rows and keys on the work date', async () => {
    const calls: Record<string, unknown> = {}
    await loadExistingGuardClaims(stubClient([], calls), {
      workDate: '2026-09-09', guardIds: ['g1', 'g1', 'g2'], payrollCodes: PAYROLL_CODES, detachmentId: 'dB', ignore: () => false,
    })
    expect(calls.table).toBe('dar_entries')
    expect(calls['eq:work_date']).toBe('2026-09-09')
    expect(calls['neq:draft_or_submitted']).toBe('draft')
    // de-duplicated
    expect(calls['in:guard_id']).toEqual(['g1', 'g2'])
  })

  it('skips the query entirely when there is no guard to check', async () => {
    const calls: Record<string, unknown> = {}
    const out = await loadExistingGuardClaims(stubClient([{ guard_id: 'g1' }], calls), {
      workDate: '2026-09-09', guardIds: [], payrollCodes: PAYROLL_CODES, detachmentId: 'dB', ignore: () => false,
    })
    expect(out).toEqual([])
    expect(calls.table).toBeUndefined()
  })

  it('drops the rows the caller is itself writing', async () => {
    const rows = [
      { guard_id: 'g1', detachment_id: 'd1', post_id: 'p1', shift: 'DS', post_name_at_submit: 'Lobby', detachments: { name: 'Inoza' } },
      { guard_id: 'g1', detachment_id: 'd2', post_id: 'p9', shift: 'NS', post_name_at_submit: 'Gate', detachments: { name: 'Ayala' } },
    ]
    const out = await loadExistingGuardClaims(stubClient(rows), {
      workDate: '2026-09-09',
      guardIds: ['g1'],
      payrollCodes: PAYROLL_CODES,
      detachmentId: 'dB',
      ignore: k => k.detachmentId === 'd1',
    })
    expect(out).toEqual([{
      guardId: 'g1', detachmentId: 'd2', detachmentName: 'Ayala', postName: 'Gate', shift: 'NS',
    }])
  })

  const HELD = [{ guard_id: 'g1', detachment_id: 'dA', post_id: 'p1', shift: 'DS', post_name_at_submit: 'Gate', detachments: { name: 'Site A' } }]
  const base = { workDate: '2026-12-01', guardIds: ['g1'], payrollCodes: PAYROLL_CODES, detachmentId: 'dB', ignore: () => false }

  // FAILS IF Count at B's own site is still refused by the pre-check: B's supervisor could never file the guard, so the database would never move the hours.
  it('a guard with a pending move TO the writing site is dropped from the holders', async () => {
    const calls: Record<string, unknown> = {}
    const out = await loadExistingGuardClaims(stubClient(HELD, calls, { data: ['g1'] }), base)
    expect(out).toEqual([])
    expect(calls.rpc).toBe('dar_pending_claim_moves')
    expect(calls.rpcArgs).toEqual({ p_detachment: 'dB', p_date: '2026-12-01', p_guards: ['g1'] })
  })

  // FAILS IF a failed pending read waves a real double claim through: the holders are KEPT (a retry works).
  it('keeps the holder when the pending read fails or throws', async () => {
    expect(await loadExistingGuardClaims(stubClient(HELD, {}, { error: { code: '57014' } }), base)).toHaveLength(1)
    expect(await loadExistingGuardClaims(stubClient(HELD, {}, { throws: true }), base)).toHaveLength(1)
  })

  it('narrows the query to payroll-claiming status codes', async () => {
    const calls: Record<string, unknown> = {}
    await loadExistingGuardClaims(stubClient([], calls), {
      workDate: '2026-09-09', guardIds: ['g1'], payrollCodes: PAYROLL_CODES, detachmentId: 'dB', ignore: () => false,
    })
    // A BORROWED row elsewhere is not a clash, so it must never come back.
    expect(calls['in:status_code']).toEqual(PAYROLL_CODES)
    expect(calls['in:status_code']).not.toContain('BORROWED')
  })

  it('falls back to the STRICT reading when the code set is unknown', async () => {
    // An empty set means the lookup failed. Waving the write through would be
    // the exact failure this check exists to prevent, so no status filter is
    // applied and every non-draft row counts.
    const calls: Record<string, unknown> = {}
    const out = await loadExistingGuardClaims(stubClient([
      { guard_id: 'g1', detachment_id: 'd2', post_id: 'p9', shift: 'NS', status_code: 'present',
        post_name_at_submit: 'Gate', detachments: { name: 'Ayala' } },
    ], calls), {
      workDate: '2026-09-09', guardIds: ['g1'], payrollCodes: [], detachmentId: 'dB', ignore: () => false,
    })
    expect(calls['in:status_code']).toBeUndefined()
    expect(out).toHaveLength(1)
  })
})

// PR D — the database's refusal (shapes recorded in Task 0, private stack 2026-12-02).
describe('isDarClaimRefusal', () => {
  const NAME = 'dar_payroll_claims_guard_day_key'
  // FAILS IF the classifier misses the shape PostgREST really returns (409, 23505, constraint name in the message).
  it('is true for the 23505 whose message names the claims constraint', () => {
    expect(isDarClaimRefusal({ code: '23505', message: `duplicate key value violates unique constraint "${NAME}"`, details: null })).toBe(true)
  })
  it('also reads the constraint name from details', () => {
    expect(isDarClaimRefusal({ code: '23505', message: 'duplicate key', details: `Key (guard_id, work_date)=(x, y) violates ${NAME}` })).toBe(true)
  })
  // FAILS IF any unique violation is treated as a guard clash (an unrelated duplicate would be recorded against an innocent guard).
  it('is false for any other 23505, any other code, and no error', () => {
    expect(isDarClaimRefusal({ code: '23505', message: 'duplicate key value violates unique constraint "dar_entries_pkey"', details: null })).toBe(false)
    expect(isDarClaimRefusal({ code: '40P01', message: NAME })).toBe(false)
    expect(isDarClaimRefusal(null)).toBe(false)
    expect(isDarClaimRefusal(undefined)).toBe(false)
  })
})

describe('loadClaimHolders', () => {
  const client = (tables: Record<string, { data?: unknown[]; error?: unknown }>) => ({
    from: (t: string) => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in']) c[m] = () => c
      c.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: tables[t]?.error ? null : (tables[t]?.data ?? []), error: tables[t]?.error ?? null }).then(res)
      return c
    },
  })
  const args = { workDate: '2026-09-09', guardIds: ['g1'], ignore: () => false }

  // FAILS IF a failed read looks like "nobody holds it": the caller would then treat the refusal as released and record nothing silently.
  it('is fail-closed: a read error is { ok: false }, not an empty list', async () => {
    expect(await loadClaimHolders(client({ dar_payroll_claims: { error: { code: '57014' } } }), args)).toEqual({ ok: false })
  })

  it('names the holder site and post from separate reads', async () => {
    const out = await loadClaimHolders(client({
      dar_payroll_claims: { data: [{ guard_id: 'g1', detachment_id: 'd2', post_id: 'p2', shift: 'NS' }] },
      detachments: { data: [{ id: 'd2', name: 'Ayala North Exchange' }] },
      detachment_posts: { data: [{ id: 'p2', post_name: 'Gate 2' }] },
    }), args)
    expect(out).toEqual({ ok: true, claims: [{ guardId: 'g1', detachmentId: 'd2', detachmentName: 'Ayala North Exchange', postName: 'Gate 2', shift: 'NS' }] })
  })

  it('drops the rows the caller itself is writing', async () => {
    const out = await loadClaimHolders(client({
      dar_payroll_claims: { data: [{ guard_id: 'g1', detachment_id: 'd1', post_id: 'p1', shift: 'DS' }] },
    }), { ...args, ignore: k => k.detachmentId === 'd1' && k.postId === 'p1' && k.shift === 'DS' })
    expect(out).toEqual({ ok: true, claims: [] })
  })
})
