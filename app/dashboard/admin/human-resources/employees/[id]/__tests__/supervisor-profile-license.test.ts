import { describe, it, expect, vi, beforeEach } from 'vitest'

// upsertSupervisorProfile's licence field. The admin client is a stateful fake of doc201_manual_license_write (the
// plan's steps 4-7: current = target is a no-op BEFORE the compare-and-swap; a moved licence raises
// doc201_license_changed), so every case asserts the STORED licence, the returned outcome and the history events -
// not how many calls were made. The SQL itself is the pgTAP / sql-arms proofs.
vi.mock('server-only', () => ({}))

const h = vi.hoisted(() => ({
  licence: { current: null as string | null },
  events: [] as { old: string | null; new: string | null }[],
  rpcCalls: [] as any[],
  /** Next rpc outcome override: 'transport' = the write COMMITS but the response is lost. */
  rpcMode: { next: null as null | 'transport' | 'raise_other' | 'employee_missing' },
  /** The fresh employees.license_expiry_date read on the skip path: error = the read fails. */
  freshRead: { mode: "ok" as "ok" | "error" | "throw" },
  freshReads: 0,
  profileError: { current: null as any },
  deleteError: { current: null as any },
  insertError: { current: null as any },
  gate: { current: { ok: true, access: { userId: 'e17e17e1-0000-4000-8000-0000000000a1' } } as { ok: boolean; error?: string; access?: { userId: string } } },
  audit: vi.fn(async (..._a: unknown[]) => {}),
  revalidate: vi.fn(),
}))

vi.mock('next/cache', () => ({ revalidatePath: h.revalidate }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => h.gate.current }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => h.audit(...a),
  AUDIT_ACTIONS: { employee: { license_expiry_update: 'employee.license_expiry.update' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (table: string) => {
      if (table === 'supervisor_profiles') return { upsert: async () => ({ error: h.profileError.current }) }
      if (table === 'employee_training_entries') {
        return {
          delete: () => ({ eq: async () => ({ error: h.deleteError.current }) }),
          insert: async () => ({ error: h.insertError.current }),
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => { const mod = {
  createAdminClient: () => ({
    from: (table: string) => {
      if (table !== 'employees') throw new Error(`unexpected admin table ${table}`)
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              h.freshReads++
              if (h.freshRead.mode === 'throw') throw new Error('network down')
              if (h.freshRead.mode === 'error') return { data: null, error: { code: '57014', message: 'secret read text' } }
              return { data: { license_expiry_date: h.licence.current }, error: null }
            },
          }),
        }),
      }
    },
    rpc: async function (this: { actedAs?: string }, fn: string, args: { p: any }) {
      h.rpcCalls.push({ fn, p: args.p, actedAs: this?.actedAs })
      const p = args.p
      const mode = h.rpcMode.next
      h.rpcMode.next = null
      if (mode === 'raise_other') return { data: null, error: { code: 'P0001', message: 'secret internal text' }, status: 400 }
      if (mode === 'employee_missing') return { data: null, error: { code: 'P0002', message: 'doc201_employee_missing' }, status: 404 }
      const target: string | null = p.expiry_date
      const prev: string | null = p.prev_license.expiry_date
      let result: any
      if (target === h.licence.current) result = { data: { synced: false, events: 0 }, error: null, status: 200 }
      else if (h.licence.current !== prev) result = { data: null, error: { code: 'P0001', message: 'doc201_license_changed' }, status: 400 }
      else {
        h.events.push({ old: h.licence.current, new: target })
        h.licence.current = target
        result = { data: { synced: true, events: 1 }, error: null, status: 200 }
      }
      if (mode === 'transport') return { data: null, error: { code: '', message: 'fetch failed' }, status: 0 }
      return result
    },
  }),
}; return { ...mod, createAdminClientAs: (id: string) => Object.assign(mod.createAdminClient(), { actedAs: id }) } })

import { upsertSupervisorProfile } from '../supervisor-profile-actions'

const CHANGED = 'The licence expiry changed since you opened this page. Refresh and try again.'

function fd(target: string, original: string | null, extra: Record<string, string> = {}): FormData {
  const f = new FormData()
  f.set('license_expiry_date', target)
  if (original !== null) f.set('license_expiry_date_original', original)
  for (const [k, v] of Object.entries(extra)) f.set(k, v)
  return f
}
const save = (target: string, original: string | null, extra?: Record<string, string>) =>
  upsertSupervisorProfile('emp-1', {}, fd(target, original, extra))

const A = '2026-03-01'
const B = '2031-03-01'
const C = '2032-06-01'

beforeEach(() => {
  vi.clearAllMocks()
  h.licence.current = A
  h.events.length = 0
  h.rpcCalls.length = 0
  h.rpcMode.next = null
  h.freshRead.mode = 'ok'
  h.freshReads = 0
  h.profileError.current = null
  h.deleteError.current = null
  h.insertError.current = null
  h.gate.current = { ok: true, access: { userId: 'e17e17e1-0000-4000-8000-0000000000a1' } }
})

describe('gates and input', () => {
  it('a read-only classification is refused before any write', async () => {
    h.gate.current = { ok: false, error: 'Read-only access for your classification' }
    expect(await save(B, A)).toEqual({ error: 'Read-only access for your classification' })
    expect(h.rpcCalls).toEqual([])
    expect(h.licence.current).toBe(A)
  })

  it('a form without the frozen original is refused, nothing written', async () => {
    expect(await save(B, null)).toEqual({ error: CHANGED })
    expect(h.licence.current).toBe(A)
    expect(h.events).toEqual([])
  })

  it('a malformed date is refused, nothing written', async () => {
    const res = await save('01/03/2031', A)
    expect(res.error).toBeTruthy()
    expect(h.licence.current).toBe(A)
  })
})

describe('the licence write', () => {
  it('a real change: stored, one history event, baseline = the new value, audited with ids only', async () => {
    const res = await save(B, A)
    expect(res).toEqual({ ok: true, licenseBaseline: B })
    expect(h.licence.current).toBe(B)
    expect(h.events).toEqual([{ old: A, new: B }])
    // The licence write must run on the client acting as the gate user (else the edit history loses its editor).
    expect(h.rpcCalls[0]).toMatchObject({ fn: 'doc201_manual_license_write', actedAs: 'e17e17e1-0000-4000-8000-0000000000a1', p: { employee_id: 'emp-1', expiry_date: B, prev_license: { expiry_date: A } } })
    expect('source_record' in h.rpcCalls[0].p).toBe(false)
    expect(h.audit).toHaveBeenCalledWith({
      action: 'employee.license_expiry.update', resourceType: 'employee', resourceId: 'emp-1', metadata: { synced: true },
    })
  })

  it('an unchanged field is a no-op that still succeeds: no event, no audit entry, baseline = the value on file', async () => {
    expect(await save(A, A)).toEqual({ ok: true, licenseBaseline: A })
    expect(h.licence.current).toBe(A)
    expect(h.events).toEqual([])
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('adding a licence where none was on file (NULL baseline) and clearing one are both real, recorded changes', async () => {
    h.licence.current = null
    expect(await save(B, '')).toEqual({ ok: true, licenseBaseline: B })
    expect(await save('', B)).toEqual({ ok: true, licenseBaseline: null })
    expect(h.licence.current).toBeNull()
    expect(h.events).toEqual([{ old: null, new: B }, { old: B, new: null }])
  })

  it('a licence that moved since the page opened is refused with the refresh text and nothing is lost', async () => {
    h.licence.current = '2030-01-01' // an import / renewal landed
    expect(await save(B, A)).toEqual({ error: CHANGED })
    expect(h.licence.current).toBe('2030-01-01')
    expect(h.events).toEqual([])
  })

  it('does not touch the profile or trainings when the licence write is refused', async () => {
    h.licence.current = '2030-01-01'
    h.profileError.current = { message: 'would have failed' }
    expect((await save(B, A)).error).toBe(CHANGED)
  })

  it.each([
    ['an unknown raise', 'raise_other', 'secret internal text'],
    ['a missing employee', 'employee_missing', 'doc201_employee_missing'],
  ] as const)('%s: fixed text, never the database text, no baseline', async (_n, mode, dbText) => {
    h.rpcMode.next = mode
    const res = await save(B, A)
    expect(res).toEqual({ error: 'Could not save the License Expiry — try again.' })
    expect(JSON.stringify(res)).not.toContain(dbText)
    expect(h.licence.current).toBe(A)
  })
})

describe('partial save: the licence committed, a later write failed', () => {
  beforeEach(() => { h.profileError.current = { code: '23514', message: 'check constraint "x" violated' } })

  it('returns fixed text AND the new baseline (never the database message)', async () => {
    const res = await save(B, A)
    expect(res).toEqual({ error: 'Could not save the supervisor profile — try again.', licenseBaseline: B })
    expect(h.licence.current).toBe(B)
    expect(h.events).toEqual([{ old: A, new: B }])
  })

  it('a training failure also reports the baseline, with fixed text', async () => {
    h.profileError.current = null
    h.insertError.current = { message: 'duplicate key' }
    const res = await save(B, A, { training_names: 'Firearms', training_dates: '2026-01-01' })
    expect(res).toEqual({ error: 'Could not save the trainings — try again.', licenseBaseline: B })
    expect(h.licence.current).toBe(B)
  })

  it('a failed training clear reports the baseline too', async () => {
    h.profileError.current = null
    h.deleteError.current = { message: 'boom' }
    expect(await save(B, A)).toEqual({ error: 'Could not save the trainings — try again.', licenseBaseline: B })
  })

  describe('retries after the baseline advanced to B', () => {
    it('retry to B: succeeds as a no-op (still exactly one licence event in total)', async () => {
      await save(B, A)
      h.profileError.current = null
      expect(await save(B, B)).toEqual({ ok: true, licenseBaseline: B })
      expect(h.licence.current).toBe(B)
      expect(h.events).toHaveLength(1)
    })

    it('retry to B with the OLD original (the form did not advance): still a no-op success, never a lost update', async () => {
      await save(B, A)
      h.profileError.current = null
      expect(await save(B, A)).toEqual({ ok: true, licenseBaseline: B })
      expect(h.licence.current).toBe(B)
      expect(h.events).toHaveLength(1)
    })

    it('the user types A back and retries (original now B): a real change from B, recorded', async () => {
      await save(B, A)
      h.profileError.current = null
      expect(await save(A, B)).toEqual({ ok: true, licenseBaseline: A })
      expect(h.licence.current).toBe(A)
      expect(h.events).toEqual([{ old: A, new: B }, { old: B, new: A }])
    })

    it('the user types C and retries (original B): a real change from B', async () => {
      await save(B, A)
      h.profileError.current = null
      expect(await save(C, B)).toEqual({ ok: true, licenseBaseline: C })
      expect(h.licence.current).toBe(C)
      expect(h.events).toEqual([{ old: A, new: B }, { old: B, new: C }])
    })

    it('A typed back but submitted against the stale original A (no advance): refused, B stays on file', async () => {
      await save(B, A)
      h.profileError.current = null
      expect(await save(A, A)).toEqual({ error: CHANGED })
      expect(h.licence.current).toBe(B)
    })

    it('an external change between the attempts still raises refresh', async () => {
      await save(B, A)
      h.profileError.current = null
      h.licence.current = '2033-01-01' // someone else changed it
      expect(await save(C, B)).toEqual({ error: CHANGED })
      expect(h.licence.current).toBe('2033-01-01')
    })
  })
})

describe('an uncertain licence outcome (the write committed, the response was lost)', () => {
  it('returns the may-already-be-saved text with NO baseline change', async () => {
    h.rpcMode.next = 'transport'
    const res = await save(B, A)
    expect(res.error).toMatch(/may already be saved/)
    expect('licenseBaseline' in res).toBe(false)
    expect(h.licence.current).toBe(B) // it did commit
  })

  it('retrying the same target (original still A) no-ops: one event in total', async () => {
    h.rpcMode.next = 'transport'
    await save(B, A)
    expect(await save(B, A)).toEqual({ ok: true, licenseBaseline: B })
    expect(h.events).toEqual([{ old: A, new: B }])
  })

  it('retrying a DIFFERENT target against the old original raises refresh: nothing silently overwritten', async () => {
    h.rpcMode.next = 'transport'
    await save(B, A)
    expect(await save(C, A)).toEqual({ error: CHANGED })
    expect(h.licence.current).toBe(B)
  })
})

describe('no database text reaches the user', () => {
  it('the source has no .message interpolation', async () => {
    const fs = await import('node:fs')
    const src = fs.readFileSync(new URL('../supervisor-profile-actions.ts', import.meta.url), 'utf8')
    expect(src).not.toMatch(/\.message/)
  })
})

// #1693: a trainings-only save must not be refused because the licence moved after the page opened. The SERVER decides
// the skip from `license_touched` (the client only reports it): skip iff the field was sent AND is not '1' AND the typed
// value equals the frozen original. Anything else keeps the compare-and-swap path above.
describe('untouched licence field (license_touched = 0)', () => {
  const TRAININGS = { training_names: 'Firearms', training_dates: '2026-01-01' }

  it('trainings-only save after an external licence move: saved, no licence RPC, no event/audit, fresh value returned', async () => {
    h.licence.current = '2030-01-01' // an import / renewal landed after the page opened
    const res = await save(A, A, { license_touched: '0', ...TRAININGS })
    expect(res).toEqual({ ok: true, licenseBaseline: '2030-01-01', licenseChangedElsewhere: true })
    expect(h.rpcCalls).toEqual([])
    expect(h.events).toEqual([])
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.licence.current).toBe('2030-01-01')
    // only the profile/trainings revalidate, never the licence one: exactly one call in total
    expect(h.revalidate).toHaveBeenCalledTimes(1)
  })

  it('licence unchanged elsewhere: saved, no RPC, baseline = the on-file value, no changed-elsewhere flag', async () => {
    const res = await save(A, A, { license_touched: '0' })
    expect(res).toEqual({ ok: true, licenseBaseline: A })
    expect(h.rpcCalls).toEqual([])
  })

  it('a NULL licence moved to a date elsewhere: baseline is the date; a licence cleared elsewhere: baseline null', async () => {
    h.licence.current = B
    expect(await save('', '', { license_touched: '0' })).toEqual({ ok: true, licenseBaseline: B, licenseChangedElsewhere: true })
    h.licence.current = null
    expect(await save(A, A, { license_touched: '0' })).toEqual({ ok: true, licenseBaseline: null, licenseChangedElsewhere: true })
    expect(h.rpcCalls).toEqual([])
  })

  it('a failed fresh read does not fail the save and returns no licenseBaseline', async () => {
    h.licence.current = '2030-01-01'
    for (const mode of ['error', 'throw'] as const) {
      h.freshRead.mode = mode
      const res = await save(A, A, { license_touched: '0', ...TRAININGS })
      expect(res).toEqual({ ok: true })
      expect('licenseBaseline' in res).toBe(false)
      expect(JSON.stringify(res)).not.toContain('secret read text')
    }
    expect(h.freshReads).toBe(2)
    expect(h.rpcCalls).toEqual([])
  })

  it('a later write failing still reports the fresh baseline with fixed text', async () => {
    h.licence.current = '2030-01-01'
    h.insertError.current = { message: 'duplicate key' }
    expect(await save(A, A, { license_touched: '0', ...TRAININGS })).toEqual({
      error: 'Could not save the trainings — try again.', licenseBaseline: '2030-01-01', licenseChangedElsewhere: true,
    })
    h.insertError.current = null
    h.profileError.current = { message: 'x' }
    expect((await save(A, A, { license_touched: '0' })).error).toBe('Could not save the supervisor profile — try again.')
  })

  it('a typed value that differs from the original is a real edit even if the client says untouched: CAS path', async () => {
    expect(await save(B, A, { license_touched: '0' })).toEqual({ ok: true, licenseBaseline: B })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.events).toEqual([{ old: A, new: B }])
  })
})

describe('touched or missing license_touched keeps the compare-and-swap path', () => {
  it('touched + licence moved elsewhere refuses the whole save (by design), nothing written', async () => {
    h.licence.current = '2030-01-01'
    h.profileError.current = { message: 'would have failed' }
    expect(await save(B, A, { license_touched: '1' })).toEqual({ error: CHANGED })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.freshReads).toBe(0)
  })

  it('R1-B1: after a skip-path result reports the external B, the typed C against the frozen A is refused and B survives', async () => {
    h.licence.current = B // another user changed A to B
    const first = await save(A, A, { license_touched: '0' })
    expect(first).toMatchObject({ ok: true, licenseBaseline: B, licenseChangedElsewhere: true })
    // The client keeps the original frozen at A (typed C in flight): the next save is refused, nothing overwritten.
    expect(await save(C, A, { license_touched: '1' })).toEqual({ error: CHANGED })
    expect(h.licence.current).toBe(B)
    expect(h.events).toEqual([])
  })

  it('touched with a value equal to the original still calls the RPC (no fresh read, no skip)', async () => {
    expect(await save(A, A, { license_touched: '1' })).toEqual({ ok: true, licenseBaseline: A })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.freshReads).toBe(0)
  })

  it('lost response A to B, user types A back: touched stays 1 (no baseline arrived), so the RPC runs and never reports a false success', async () => {
    h.rpcMode.next = 'transport'
    expect((await save(B, A, { license_touched: '1' })).error).toMatch(/may already be saved/)
    expect(h.licence.current).toBe(B)
    expect(await save(A, A, { license_touched: '1' })).toEqual({ error: CHANGED })
    expect(h.licence.current).toBe(B)
  })

  it('a form without license_touched (an old client during a deploy) takes the RPC path even when value = original', async () => {
    h.licence.current = '2030-01-01'
    expect(await save(A, A)).toEqual({ error: CHANGED })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.freshReads).toBe(0)
  })

  it.each(['', 'true', 'yes'])('a present license_touched other than "1" with value = original skips the RPC: %j', async (v) => {
    const res = await save(A, A, { license_touched: v })
    expect(h.rpcCalls).toEqual([])
    expect(res).toMatchObject({ ok: true })
  })
})
