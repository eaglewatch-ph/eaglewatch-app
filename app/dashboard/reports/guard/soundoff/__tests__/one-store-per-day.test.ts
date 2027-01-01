// Owner ruling 2026-10-19: a guard cannot have live sound-offs at two stores on
// the same anchored work date. What each guard-side write path DOES about it
// (lib/soundoff/__tests__/one-store-per-day.test.ts covers the rule itself).
// editGuardSoundoffWithReason is deliberately absent: it writes only
// hours / shift / reason, never the store, type or date, so it cannot create a clash.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fakeSupabase, type TableScript } from '@/lib/soundoff/__tests__/fake-supabase'

let fake = fakeSupabase({ tables: {} })
const requireSAScope = vi.hoisted(() => vi.fn())
const getOwnSiteDetachmentIds = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ error: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b', delete: 'd' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  requireSAScope,
  periodLockState: async () => 'open',
  periodLockMessage: (await importOriginal<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  REASON_CODES: ['forgot', 'other'],
}))
vi.mock('@/lib/soundoff/own-site-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/soundoff/own-site-scope')>()),
  getOwnSiteDetachmentIds,
}))

import { submitGuardSoundoff, updateGuardSoundoff, createGuardSoundoffAsSA } from '../actions'

// Store A has the guard's Start at 18:00 PHT on 2026-10-12 (10:00Z).
const START_A = { id: 'so-a', type: 'start', submitted_at: '2026-10-12T10:00:00.000Z', detachment_id: 'dA', shift: 'NS' }
const NAMES = { data: [{ id: 'dA', name: 'Store A' }, { id: 'dB', name: 'Store B' }] }
const ACTIVE = { data: { status: 'active' } }
const NONE = { data: null }

// The loader's reads, in call order: window start/end rows, latest Start before
// the window, latest End before it, then the day-off rows.
const loader = (window: unknown[] = [START_A]) => [{ data: window }, { data: [] }, { data: [] }, { data: [] }]
const inserts = () => fake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'insert')
const updates = () => fake.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  fake = fakeSupabase({ tables: {} })
  requireSAScope.mockReset()
  getOwnSiteDetachmentIds.mockReset().mockResolvedValue(null)
})
afterEach(() => vi.useRealTimers())

describe('submitGuardSoundoff — one store per day', () => {
  function useSubmit(guardSelects: unknown[], over: Record<string, TableScript> = {}, openStart: unknown[] = []) {
    fake = fakeSupabase({
      tables: {
        employees: { select: { data: [{ id: 'g1', store_id: 's1', detachment_id: 'dA' }] } },
        detachments: { select: [ACTIVE, NAMES] },
        guard_soundoffs: { select: guardSelects as never, insert: { data: { id: 'n1' } } },
        ...over,
      },
      // the open-Start read is the my_open_start rpc (one call, whichever login filed the Start)
      rpc: { my_open_start: { data: openStart, error: null } },
    })
  }
  function form(type: 'start' | 'end', detachmentId: string) {
    const fd = new FormData()
    fd.set('type', type)
    fd.set('shift', 'DS')
    fd.set('detachment_id', detachmentId)
    fd.set('photo_url', 'https://x/p.jpg')
    if (type === 'end') fd.set('expected_start_id', START_A.id) // a live page names the Start it ends
    return fd
  }

  it('refuses a Start at a second store, naming the first store and date, and writes nothing', async () => {
    vi.setSystemTime(new Date('2026-10-12T11:00:00.000Z'))
    // latest Start (none open), duplicate check, loader, photo reuse
    useSubmit([NONE, ...loader(), NONE])
    const res = await submitGuardSoundoff({}, form('start', 'dB'))
    expect(res.error).toContain('You already have a sound-off at Store A on October 12, 2026')
    expect(inserts()).toHaveLength(0)
  })

  it('allows a second Start at the SAME store', async () => {
    vi.setSystemTime(new Date('2026-10-12T11:00:00.000Z'))
    useSubmit([NONE, ...loader(), NONE])
    expect(await submitGuardSoundoff({}, form('start', 'dA'))).toEqual({ ok: true })
    expect(inserts()).toHaveLength(1)
  })

  it('refuses a night-shift End filed on D+1 at another store (anchored to D)', async () => {
    vi.setSystemTime(new Date('2026-10-12T22:00:00.000Z')) // 06:00 PHT 2026-10-13
    // open Start, no later End, duplicate check, loader, photo reuse
    useSubmit([NONE, ...loader(), NONE], {}, [START_A])
    const res = await submitGuardSoundoff({}, form('end', 'dB'))
    expect(res.error).toContain('Store A on October 12, 2026')
    expect(inserts()).toHaveLength(0)
  })
})

describe('updateGuardSoundoff — one store per day', () => {
  const RECORD = { id: 'so-a', submitted_by: 'u1', filed_on_behalf: false, type: 'start', guard_id: 'g1', submitted_at: START_A.submitted_at }
  function useEdit(guardSelects: unknown[]) {
    fake = fakeSupabase({
      tables: {
        guard_soundoffs: { select: guardSelects as never, update: { data: [{ id: 'r1' }], error: null } },
        profiles: { select: { data: { roles: [], status: 'active' } } },
        detachments: { select: [ACTIVE, NAMES] },
      },
    })
  }
  function form(detachmentId: string) {
    const fd = new FormData()
    fd.set('id', 'so-a')
    fd.set('type', 'start')
    fd.set('shift', 'NS')
    fd.set('detachment_id', detachmentId)
    fd.set('expected_shift', ''); fd.set('expected_hours', ''); fd.set('expected_detachment_id', ''); fd.set('expected_type', 'start')
    return fd
  }

  it('refuses moving a Start to another store when the guard has a different store that day', async () => {
    const otherToday = { id: 'so-c', type: 'start', submitted_at: '2026-10-12T02:00:00.000Z', detachment_id: 'dC' }
    useEdit([{ data: RECORD }, ...loader([otherToday, START_A])])
    const res = await updateGuardSoundoff({}, form('dB'))
    expect(res.error).toContain('already')
    expect(updates()).toHaveLength(0)
  })

  it('lets an edit move the guard\'s ONLY sound-off of the day to another store (the row is not its own conflict)', async () => {
    useEdit([{ data: RECORD }, ...loader([START_A])])
    await expect(updateGuardSoundoff({}, form('dB'))).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') })
    expect(updates()).toHaveLength(1)
  })

  it('does not name a store outside a non-admin editor\'s scope', async () => {
    const otherToday = { id: 'so-c', type: 'start', submitted_at: '2026-10-12T02:00:00.000Z', detachment_id: 'dC' }
    useEdit([{ data: RECORD }, ...loader([otherToday, START_A])])
    // the editor is not the guard (no employees row for them) and only covers dB
    fake = fakeSupabase({
      tables: {
        guard_soundoffs: { select: [{ data: RECORD }, ...loader([otherToday, START_A])] as never, update: { data: [{ id: 'r1' }], error: null } },
        profiles: { select: { data: { roles: [], status: 'active' } } },
        detachments: { select: [ACTIVE, { data: [{ id: 'dA', name: 'Store A' }, { id: 'dC', name: 'Store C' }] }] },
        employees: { select: [NONE, { data: [{ id: 'g1', full_name: 'Juan Dela Cruz' }] }] },
      },
    })
    getOwnSiteDetachmentIds.mockResolvedValue(['dB'])
    const res = await updateGuardSoundoff({}, form('dB'))
    expect(res.error).toContain('already has a sound-off at another store')
    expect(res.error).not.toMatch(/Store [AC]/)
  })

  it('lets an edit that keeps the store save', async () => {
    useEdit([{ data: RECORD }, ...loader([START_A])])
    await expect(updateGuardSoundoff({}, form('dA'))).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') })
    expect(updates()).toHaveLength(1)
  })
})

describe('createGuardSoundoffAsSA — one store per day', () => {
  const input = {
    guardId: 'g1', detachmentId: 'dB', workDate: '2026-10-12', type: 'start' as 'start' | 'end',
    shift: 'DS' as const, hoursRendered: null, reasonCode: 'forgot' as never, reasonDetail: null,
  }
  function useBackfill(window: unknown[], type: 'start' | 'end' = 'start') {
    fake = fakeSupabase({
      tables: {
        detachments: { select: [ACTIVE, NAMES] },
        // an End first reads the window, the two rows before it and the first rows after it to pick its time
        guard_soundoffs: { select: [...(type === 'end' ? [...loader(window).slice(0, 3), { data: [] }] : []), ...loader(window)] as never, insert: { data: { id: 'n1' } } },
        // the caller's own-record read (#170: asked of an admin too) is an .or(user_id / linked_user_ids) filter: the caller owns no record here; the name lookup is the other read
        employees: { select: (filters) => (filters.some((f) => f[0] === 'or') ? { data: [], error: null } : { data: [{ id: 'g1', full_name: 'Juan Dela Cruz' }] }) },
      },
    })
    requireSAScope.mockResolvedValue({ error: null, supabase: fake.client, user: { id: 'u1' }, isAdmin: true })
  }

  it('refuses a backfill at a second store, naming the guard, the first store and the date', async () => {
    useBackfill([START_A])
    const res = await createGuardSoundoffAsSA(input, '/x')
    expect(res.error).toContain('Juan Dela Cruz already has a sound-off at Store A on October 12, 2026')
    expect(inserts()).toHaveLength(0)
  })

  it('refuses a night-shift End backfilled on D+1 at another store (anchored to D)', async () => {
    useBackfill([START_A], 'end')
    const res = await createGuardSoundoffAsSA(
      { ...input, type: 'end', shift: 'NS', workDate: '2026-10-13', hoursRendered: 12 }, '/x',
    )
    expect(res.error).toContain('Store A on October 12, 2026')
    expect(inserts()).toHaveLength(0)
  })

  it('an End still in the future does not show the time of a Start at a store outside the SA\'s scope', async () => {
    vi.setSystemTime(new Date('2026-10-12T12:00:00.000Z')) // two hours after the Start at Store A
    useBackfill([START_A], 'end')
    getOwnSiteDetachmentIds.mockResolvedValue(['dB'])
    const res = await createGuardSoundoffAsSA({ ...input, type: 'end', shift: 'NS', hoursRendered: 12 as never }, '/x')
    expect(res.error).toContain('already has a sound-off at another store on October 12, 2026')
    expect(res.error).not.toMatch(/\d:\d\d/)
    expect(inserts()).toHaveLength(0)
  })

  it('does not name a store outside the SA\'s scope', async () => {
    useBackfill([START_A])
    getOwnSiteDetachmentIds.mockResolvedValue(['dB']) // scope: Store B only
    const res = await createGuardSoundoffAsSA(input, '/x')
    expect(res.error).toContain('Juan Dela Cruz already has a sound-off at another store on October 12, 2026')
    expect(res.error).not.toContain('Store A')
    expect(inserts()).toHaveLength(0)
  })

  it('allows a backfill at the SAME store', async () => {
    useBackfill([START_A])
    expect(await createGuardSoundoffAsSA({ ...input, detachmentId: 'dA' }, '/x')).toEqual({ ok: true })
    expect(inserts()).toHaveLength(1)
  })
})

// Item 8: the store a row carries is set by the DATABASE from the post it is filed at (guard_soundoffs_store_from_post_trg, pgTAP
// supabase/tests/guard_soundoff_locked_writes.test.sql). The app never sends one: a store looked up here and sent along was stale when a
// store was relinked in between, and a guard's own employees.store_id (one guard's stale home-store link) disagreed with the post.
describe('guard sound-off store is left to the database', () => {
  const HOME = { data: [{ id: 'g1', store_id: 'sHome', detachment_id: 'dA' }] }

  function submitWith(type: 'start' | 'end', inserted: unknown, extra: Record<string, TableScript> = {}, insertError?: { code: string; message: string }) {
    vi.setSystemTime(new Date('2026-10-12T11:00:00.000Z'))
    fake = fakeSupabase({
      tables: {
        employees: { select: HOME },
        detachments: { select: [ACTIVE, NAMES] },
        guard_soundoffs: { select: (type === 'end' ? [NONE, ...loader([START_A]), NONE] : [NONE, ...loader([]), NONE]) as never, insert: insertError ? { data: null, error: insertError } : { data: inserted } },
        ...extra,
      },
      rpc: { prescribed_hours_for_shift: { data: 8, error: null }, my_open_start: { data: type === 'end' ? [START_A] : [], error: null } },
    })
    const fd = new FormData()
    fd.set('type', type); fd.set('shift', 'DS'); fd.set('detachment_id', type === 'end' ? 'dA' : 'dB'); fd.set('photo_url', 'https://x/p.jpg')
    if (type === 'end') { fd.set('hours_rendered', '10'); fd.set('extension_reason', 'relief was late'); fd.set('expected_start_id', START_A.id) }
    return submitGuardSoundoff({}, fd)
  }

  it('sends no store_id on the insert (neither the guard\'s home store nor a looked-up one)', async () => {
    expect(await submitWith('start', { id: 'n1', store_id: 'sT' })).toEqual({ ok: true })
    expect(inserts()[0].payload).not.toHaveProperty('store_id')
    expect(fake.calls.some((c) => c.table === 'stores')).toBe(false)
  })

  it('files the extension report with the post and the sound-off link but no store (the database copies the sound-off\'s store)', async () => {
    expect(await submitWith('end', { id: 'n1' })).toEqual({ ok: true })
    const ext = fake.calls.find((c) => c.table === 'duty_extensions' && c.op === 'insert')
    expect(ext?.payload).toMatchObject({ soundoff_id: 'n1', detachment_id: 'dA' })
    expect(ext?.payload).not.toHaveProperty('store_id')
    expect(fake.calls.some((c) => c.table === 'stores')).toBe(false)
  })

  it('tells the guard when the sound-off was saved but its extension claim was not (a claim at a post the End left is refused)', async () => {
    const res = await submitWith('end', { id: 'n1' }, { duty_extensions: { insert: { data: null, error: { code: 'EWR01', message: 'report_post_mismatch' } } } })
    expect(res.error).toContain('sound-off was saved, but the extension or undertime claim was not')
    expect(res.ok).toBeUndefined()
    expect(res.retryAfter).toBeUndefined()
  })

  it.each(['57014', '55P03', '40P01'])('a sound-off insert cancelled by a lock wait or deadlock (%s) is retryable, never a permanent failure for the offline replay', async (code) => {
    const res = await submitWith('start', null, {}, { code, message: 'canceling statement' })
    expect(res.error).toContain('busy')
    expect(res.retryAfter).toBeGreaterThan(0)
  })

  it('a terminated-post read that fails stays retryable (the offline replay keeps the sound-off queued)', async () => {
    fake = fakeSupabase({
      tables: { employees: { select: HOME }, detachments: { select: { data: null, error: { message: 'boom' } } } },
    })
    const fd = new FormData()
    fd.set('type', 'start'); fd.set('shift', 'DS'); fd.set('detachment_id', 'dB')
    const res = await submitGuardSoundoff({}, fd)
    expect(res.error).toContain("Couldn't check the store")
    expect(res.retryAfter).toBeGreaterThan(0)
    expect(inserts()).toHaveLength(0)
  })

  describe('edit', () => {
    const RECORD = { id: 'so-a', submitted_by: 'u1', filed_on_behalf: false, type: 'start', guard_id: 'g1', submitted_at: START_A.submitted_at, detachment_id: 'dA', shift: 'NS', hours_rendered: null }
    function editWith(detachmentId: string, rpcStatus?: string, roles: string[] = []) {
      fake = fakeSupabase({
        tables: {
          guard_soundoffs: { select: [{ data: RECORD }, ...loader([START_A])] as never, update: { data: [{ id: 'r1' }], error: null } },
          profiles: { select: { data: { roles, status: 'active' } } },
          detachments: { select: [ACTIVE, NAMES] },
        },
        ...(rpcStatus ? { rpc: { edit_guard_soundoff_locked: { data: { status: rpcStatus }, error: null } } } : {}),
      })
      const fd = new FormData()
      fd.set('id', 'so-a'); fd.set('type', 'start'); fd.set('shift', 'NS'); fd.set('detachment_id', detachmentId)
      fd.set('expected_shift', 'NS'); fd.set('expected_hours', ''); fd.set('expected_detachment_id', 'dA'); fd.set('expected_type', 'start')
      return updateGuardSoundoff({}, fd)
    }

    it('sends the new post but no store_id (the database re-stamps it)', async () => {
      await expect(editWith('dB')).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') })
      expect(updates()[0].payload).toMatchObject({ detachment_id: 'dB' })
      expect(updates()[0].payload).not.toHaveProperty('store_id')
      expect(fake.calls.some((c) => c.table === 'stores')).toBe(false)
    })

    it('words a move refused because an extension or undertime claim is linked, and redirects nowhere', async () => {
      const res = await editWith('dB', 'report_linked')
      expect(res.error).toContain("its post can't be changed")
      expect(res.error).toContain('Tell your admin')
      expect(res.error).not.toContain('Deny or settle')
    })

    it('does not tell an admin to ask an admin when a linked claim blocks the move (#2717)', async () => {
      const res = await editWith('dB', 'report_linked', ['admin'])
      expect(res.error).toBe("This sound-off has a linked extension or undertime claim, so its post can't be changed.")
      expect(res.error).not.toContain('Tell your admin')
    })
  })
})
