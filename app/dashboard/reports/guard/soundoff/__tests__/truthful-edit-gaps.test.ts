// Reviewer-flagged gaps in the sound-off edit/delete actions:
//   N1  a stale double-delete (row already in Trash) never reports success or audits;
//   N2  the DAR-owned warning asks about the detachment the DTR cell actually carries;
//   S3  a Start/End shift is validated (DS | NS) before it is written.
// (S1, the lock refusal redirect, is pinned in edit-with-reason.test.ts.)
// Admin callers throughout: they skip the period lock, so only the gap under test is scripted.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

type Fake = ReturnType<typeof fakeSupabase>
let session: Fake = fakeSupabase({ tables: {} })
let adminFake: Fake = fakeSupabase({ tables: {} })

const requireSAScope = vi.hoisted(() => vi.fn())
const getOwnSiteDetachmentIds = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => session.client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminFake.client, hasAdminClient: () => true }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ error: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  resolveAuditContext: async () => ({ actor: { role: 'admin' }, ip: null, userAgent: null }),
  logAuditEvent,
  AUDIT_ACTIONS: { soundoff: { create: 'create', edit: 'edit', day_off_blocked: 'b', delete: 'd', soft_delete: 'soft_delete' } },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/dtr-scope', async (importOriginal) => ({
  requireSAScope,
  periodLockState: async () => 'open',
  periodLockMessage: (await importOriginal<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  REASON_CODES: ['schedule_change', 'schedule_change', 'other'],
}))
vi.mock('@/lib/soundoff/own-site-scope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/soundoff/own-site-scope')>()),
  getOwnSiteDetachmentIds,
}))

import {
  editGuardSoundoffWithReason, deleteGuardSoundoffSilent, deleteGuardSoundoff, createGuardSoundoffAsSA,
} from '../actions'

const START = {
  id: 'st1', guard_id: 'g1', type: 'start', detachment_id: 'd1',
  submitted_at: '2026-09-10T10:00:00.000Z', submitted_by: 'guard-1', filed_on_behalf: false,
}
const DAY_OFF = { ...START, id: 'do1', type: 'day_off' }
// The service role reads the target row by id (any other sound-off read finds nothing).
let loadedRow: { shift?: string | null; hours_rendered?: number | null } | null = null
const byId = (row: unknown) => (loadedRow = row as typeof loadedRow, (filters: [string, ...unknown[]][]) =>
  (filters.some((f) => f[0] === 'eq' && f[1] === 'id') ? { data: row, error: null } : { data: [], error: null }))
const trashWrites = (f: Fake) => f.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'update')

beforeEach(() => {
  requireSAScope.mockReset()
  getOwnSiteDetachmentIds.mockReset()
  logAuditEvent.mockReset()
  logAuditEvent.mockResolvedValue(undefined)
  getOwnSiteDetachmentIds.mockResolvedValue(['d1'])
})

describe('N1 — a stale double-delete is not a success', () => {
  const NOT_THERE = 'This sound-off is already in Trash or no longer exists.'

  function setupSilent(o: { updated: unknown[] }) {
    session = fakeSupabase({ tables: {} })
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: byId(START), update: { data: o.updated, error: null } } } })
    requireSAScope.mockResolvedValue({ error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'] })
  }

  it('silent: the existing-row read only sees live rows', async () => {
    setupSilent({ updated: [{ id: 'st1' }] })
    await deleteGuardSoundoffSilent('st1', '/p')
    const read = adminFake.calls.find((c) => c.table === 'guard_soundoffs' && c.op === 'select')
    expect(read?.filters).toEqual([['eq', 'id', 'st1'], ['is', 'deleted_at', null]])
  })

  it('silent: a soft-delete that matched 0 rows (trashed meanwhile) errors and writes no audit', async () => {
    setupSilent({ updated: [] })
    expect(await deleteGuardSoundoffSilent('st1', '/p')).toEqual({ error: NOT_THERE })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('silent: a live row still soft-deletes, selecting the id back; the RPC audits it (R1-B9), the app writes no second row', async () => {
    setupSilent({ updated: [{ id: 'st1' }] })
    expect(await deleteGuardSoundoffSilent('st1', '/p')).toEqual({ ok: true })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  function setupSelf(o: { updated: unknown[] }) {
    session = fakeSupabase({
      user: { id: 'admin-1' },
      tables: {
        profiles: { select: { data: { roles: ['admin'], status: 'active' } } },
      },
    })
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: byId(START), update: { data: o.updated, error: null } } } })
  }
  const urlOf = (e: unknown) => String((e as { digest?: string }).digest)

  it('self-delete: the existing-row read only sees live rows', async () => {
    setupSelf({ updated: [{ id: 'st1' }] })
    await expect(deleteGuardSoundoff('st1')).rejects.toThrow('NEXT_REDIRECT')
    const read = adminFake.calls.find((c) => c.table === 'guard_soundoffs' && c.op === 'select')
    expect(read?.filters).toEqual([['eq', 'id', 'st1'], ['is', 'deleted_at', null]])
  })

  it('self-delete: a 0-row soft-delete redirects to the list WITHOUT the deleted flash and writes no audit', async () => {
    setupSelf({ updated: [] })
    const err = await deleteGuardSoundoff('st1').catch((e) => e)
    expect(urlOf(err)).toBe('NEXT_REDIRECT;/dashboard/reports/guard/soundoff')
    expect(trashWrites(adminFake)).toHaveLength(1)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('self-delete: a live row redirects with ?flash=deleted; the RPC audits it (R1-B9), the app writes no second row', async () => {
    setupSelf({ updated: [{ id: 'st1' }] })
    const err = await deleteGuardSoundoff('st1').catch((e) => e)
    expect(urlOf(err)).toBe('NEXT_REDIRECT;/dashboard/reports/guard/soundoff?flash=deleted')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('N2 — the DAR-owned warning uses the detachment the DTR cell carries', () => {
  function setup(cell: Record<string, unknown>) {
    session = fakeSupabase({
      tables: {},
      rpc: { dar_owns_hours: { data: true, error: null } },
    })
    adminFake = fakeSupabase({ tables: {
      guard_soundoffs: { select: byId(START), update: { data: [{ id: 'st1' }], error: null } },
      dtr_entries: { select: { data: cell, error: null }, update: { data: null, error: null } },
    } })
    requireSAScope.mockResolvedValue({ error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'] })
  }
  const edit = () => editLoaded({
    soundoffId: 'st1', hoursRendered: null, shift: 'DS', reasonCode: 'schedule_change', reasonDetail: null,
  }, '/p')

  it("asks dar_owns_hours about the cell's own detachment when it differs from the row's", async () => {
    setup({ manually_edited_at: null, status: 'present', detachment_id: 'dCell' })
    const res = await edit()
    expect(res.warning).toMatch(/DAR/)
    expect(session.rpcCalls).toEqual([{ fn: 'dar_owns_hours', args: { p_detachment_id: 'dCell', p_work_date: '2026-09-10' } }])
  })

  it("falls back to the sound-off's detachment when the cell carries none", async () => {
    setup({ manually_edited_at: null, status: 'present', detachment_id: null })
    await edit()
    expect(session.rpcCalls).toEqual([{ fn: 'dar_owns_hours', args: { p_detachment_id: 'd1', p_work_date: '2026-09-10' } }])
  })
})

describe('S3 — a shift is validated before it is written', () => {
  const BAD = 'Shift must be DS or NS.'

  function setupEdit(row: Record<string, unknown>) {
    session = fakeSupabase({ tables: {} })
    adminFake = fakeSupabase({ tables: {
      guard_soundoffs: { select: byId(row), update: { data: [{ id: 'x' }], error: null } },
      dtr_entries: { select: { data: null, error: null }, update: { data: null, error: null } },
    } })
    requireSAScope.mockResolvedValue({ error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'] })
  }
  const edit = (shift: unknown) => editLoaded({
    soundoffId: 'x', hoursRendered: null, shift: shift as 'DS', reasonCode: 'schedule_change', reasonDetail: null,
  }, '/p')

  it.each(['XX', '', null, 'ds'])('edit refuses shift %j on a Start, writing nothing', async (shift) => {
    setupEdit(START)
    expect(await edit(shift)).toEqual({ error: BAD })
    expect(trashWrites(adminFake)).toHaveLength(0)
  })

  it.each(['DS', 'NS'])('edit accepts %s', async (shift) => {
    setupEdit(START)
    expect(await edit(shift)).toEqual({ ok: true })
    expect(trashWrites(adminFake)[0].payload).toMatchObject({ shift })
  })

  it('edit of a day-off ignores the shift input (no validation, stored null)', async () => {
    setupEdit(DAY_OFF)
    expect(await edit(null)).toEqual({ ok: true })
    expect(trashWrites(adminFake)[0].payload).toMatchObject({ shift: null })
  })

  function setupCreate() {
    session = fakeSupabase({ tables: {
      detachments: { select: { data: { status: 'active' } } },
      guard_soundoffs: { insert: { data: { id: 'new1' } } },
    } })
    // The one-store-per-day reads (start/end window, latest Start, latest End before it, day-offs) go through the service role.
    adminFake = fakeSupabase({ tables: { guard_soundoffs: { select: [{ data: [] }, { data: [] }, { data: [] }, { data: [] }] } } })
    requireSAScope.mockResolvedValue({ error: null, supabase: session.client, user: { id: 'admin-1' }, isAdmin: true, roles: ['admin'] })
  }
  const create = (shift: unknown) => createGuardSoundoffAsSA({
    guardId: 'g1', detachmentId: 'd1', workDate: '2026-09-10', type: 'start', shift: shift as 'DS',
    hoursRendered: null, reasonCode: 'schedule_change', reasonDetail: null,
  }, '/p')

  it.each(['XX', '', null, undefined])('backfill refuses shift %j, inserting nothing', async (shift) => {
    setupCreate()
    expect(await create(shift)).toEqual({ error: BAD })
    expect(session.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'insert')).toHaveLength(0)
  })

  it('backfill accepts NS', async () => {
    setupCreate()
    expect(await create('NS')).toEqual({ ok: true })
    const [ins] = session.calls.filter((c) => c.table === 'guard_soundoffs' && c.op === 'insert')
    expect(ins.payload).toMatchObject({ shift: 'NS' })
  })
})

// R7-B2: a form-facing edit needs the baseline the form loaded; these fixtures send the shift / hours the target row holds.
function editLoaded(input: Parameters<typeof editGuardSoundoffWithReason>[0], path: string) {
  return editGuardSoundoffWithReason({ expected: { shift: loadedRow?.shift ?? null, hours: loadedRow?.hours_rendered ?? null }, ...input }, path)
}
