import { describe, it, expect, vi, beforeEach } from 'vitest'

// The five DMC hour/roster writers refuse BEFORE any write at a DAR-owned (site, date);
// confirm/unconfirm never consult the guard. The database guard is the backstop and has
// its own sql-arms proof — here darOwnedRefusal is mocked so the wiring is what is tested.
const h = vi.hoisted(() => ({
  refusal: null as string | null,
  guard: vi.fn(),
  writes: [] as string[],
  writeError: null as null | { code?: string; message: string },
  /** What the scoped UPDATE ... .select('id') matched (a cell the DAR moved to another site matches nothing). */
  updatedRows: [{ id: 'e1' }] as Array<{ id: string }>,
  updateFilters: [] as string[],
  /** The stored confirmation the read returns (null = unconfirmed; unconfirming an unconfirmed entry is a no-op, R2-B8). */
  rowConfirmedAt: null as string | null,
}))

vi.mock('@/lib/dmc/dar-site-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/dmc/dar-site-guard')>()
  return { ...actual, darOwnedRefusal: (...a: unknown[]) => { h.guard(...a); return Promise.resolve(h.refusal) } }
})

function client() {
  const row = { id: 'e1', detachment_id: 'd1', store_id: 's1', status: 'present', work_date: '2026-10-08', confirmed_at: h.rowConfirmedAt }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const q: any = {
    select: () => q, eq: () => q, in: () => q, gte: () => q, lte: () => q, is: () => q, not: () => q,
    single: async () => ({ data: row, error: null }),
    maybeSingle: async () => ({ data: row, error: null }),
    update: (patch: Record<string, unknown>) => {
      h.writes.push('update:' + Object.keys(patch).sort().join(','))
      const u: Record<string, unknown> = {}
      u.eq = (col: string, val: unknown) => { h.updateFilters.push(`${col}=${val}`); return u }
      u.is = (col: string, val: unknown) => { h.updateFilters.push(`${col} is ${val}`); return u }
      u.select = async () => ({ data: h.writeError ? null : h.updatedRows, error: h.writeError })
      // deleteDtrEntry-style callers await the builder after .eq(): keep that shape working too
      u.then = (res: (v: unknown) => unknown) => Promise.resolve({ error: h.writeError }).then(res)
      return u
    },
    insert: async () => { h.writes.push('insert'); return { error: h.writeError } },
    // deleteDtrEntry pins the delete to id + site + date and reads the removed row back (.select): the same chainable shape as a real builder
    delete: () => {
      h.writes.push('delete')
      const d: Record<string, unknown> = {}
      d.eq = () => d
      d.is = () => d
      d.select = async () => ({ data: h.writeError ? null : [{ id: 'e1', detachment_id: 'd1', work_date: '2026-10-08' }], error: h.writeError })
      return d
    },
  }
  return { auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) }, from: () => q }
}
vi.mock('@/lib/dtr-scope', () => ({
  requireSAScope: async () => ({ error: null, supabase: client(), user: { id: 'u1' }, isAdmin: true }),
  getAccessibleDetachmentIds: async () => null,
  getSaActionableDetachmentIds: async () => null,
  intersectAllowed: (ids: string[]) => ids,
  periodLockState: async () => 'open',
  periodLockMessage: () => null,
  hasClosedPeriodsInRange: async () => false,
  REASON_CODES: ['other', 'no_soundoff_submitted'],
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { dtr: { entry: { confirm: 'c', unconfirm: 'u', edit: 'e' } } }, logAuditEvent: async () => {} }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: async () => ({ data: null, error: null }), from: () => ({}) }) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { createDtrEntry, editDtrEntry, deleteDtrEntry, confirmDtrEntry, unconfirmDtrEntry } from '@/lib/dtr-actions'

const MSG = 'This site records hours in the DAR. Open the DAR for October 8, 2026 to change them.'
const edit = { entryId: 'e1', hoursRendered: 8, status: 'present' as const, reasonCode: 'other' as const, reasonDetail: 'x' }
const create = { guardId: 'abcdef01-0000-4000-8000-0000000000a1', detachmentId: 'd1', workDate: '2026-10-08', hoursRendered: 8 }

beforeEach(() => { h.refusal = null; h.guard.mockClear(); h.writes = []; h.writeError = null; h.updatedRows = [{ id: 'e1' }]; h.updateFilters = []; h.rowConfirmedAt = null })

describe('DTR hour writers at a DAR-owned date', () => {
  it('editDtrEntry refuses with the DAR pointer, checks the entry date and writes nothing', async () => {
    h.refusal = MSG
    expect(await editDtrEntry(edit, '/p')).toEqual({ error: MSG })
    expect(h.guard).toHaveBeenCalledWith('d1', { from: '2026-10-08', to: '2026-10-08' })
    expect(h.writes).toEqual([])
  })

  it('createDtrEntry refuses with the DAR pointer, checks the new date and writes nothing', async () => {
    h.refusal = MSG
    expect(await createDtrEntry(create, '/p')).toEqual({ error: MSG })
    expect(h.guard).toHaveBeenCalledWith('d1', { from: '2026-10-08', to: '2026-10-08' })
    expect(h.writes).toEqual([])
  })

  it('deleteDtrEntry refuses with the DAR pointer, checks the entry date and writes nothing', async () => {
    h.refusal = MSG
    expect(await deleteDtrEntry('e1', '/p')).toEqual({ error: MSG })
    expect(h.guard).toHaveBeenCalledWith('d1', { from: '2026-10-08', to: '2026-10-08' })
    expect(h.writes).toEqual([])
  })

  it('writes proceed when the guard returns null', async () => {
    expect(await editDtrEntry(edit, '/p')).toEqual({ ok: true })
    expect(await createDtrEntry(create, '/p')).toEqual({ ok: true })
    expect(await deleteDtrEntry('e1', '/p')).toEqual({ ok: true })
    expect(h.writes.map((w) => w.split(':')[0])).toEqual(['update', 'insert', 'delete'])
  })

  it('maps the database guard refusal (a race past the app check) to the friendly text, not the raw error', async () => {
    h.writeError = { code: '42501', message: 'This site records hours in the DAR. Change them in the DAR.' }
    expect(await editDtrEntry(edit, '/p')).toEqual({ error: MSG })
    expect(await createDtrEntry(create, '/p')).toEqual({ error: MSG })
    expect(await deleteDtrEntry('e1', '/p')).toEqual({ error: MSG })
  })

  it('does not mistake unrelated database errors for a DAR refusal: they get the fixed save error, never the database text', async () => {
    h.writeError = { code: '42501', message: 'permission denied for table dtr_entries' }
    expect(await editDtrEntry(edit, '/p')).toEqual({ error: 'Could not save. Please try again.' })
  })

  it('confirm and unconfirm never consult the guard and write only the confirmation columns', async () => {
    h.refusal = MSG
    expect(await confirmDtrEntry('e1', '/p', { detachmentId: 'd1', storeId: 's1', status: 'present', timeIn: null, timeOut: null, hours: null, editedAt: null, rev: null })).toEqual({ ok: true })
    h.rowConfirmedAt = '2026-10-08T01:00:00.000Z' // unconfirm acts on a confirmed entry (an unconfirmed one is a no-op)
    expect(await unconfirmDtrEntry('e1', '/p')).toEqual({ ok: true })
    expect(h.guard).not.toHaveBeenCalled()
    expect(h.writes).toEqual(['update:confirmed_at,confirmed_by', 'update:confirmed_at,confirmed_by'])
  })

  // #2651: a typo (99999) reached numeric(5,2) as a raw overflow and 500 was stored and billed; the 0-48 range lived only in the modal.
  it.each([49, 500, 99999, -1, Number.NaN, null])('refuses %s hours with the range error before any write', async (hours) => {
    const msg = 'Hours must be between 0 and 48.'
    expect(await editDtrEntry({ ...edit, hoursRendered: hours }, '/p')).toEqual({ error: msg })
    expect(await createDtrEntry({ ...create, hoursRendered: hours as number }, '/p')).toEqual({ error: msg })
    expect(h.writes).toEqual([])
  })

  it.each([0, 48])('accepts %s hours on both writers', async (hours) => {
    expect(await editDtrEntry({ ...edit, hoursRendered: hours }, '/p')).toEqual({ ok: true })
    expect(await createDtrEntry({ ...create, hoursRendered: hours }, '/p')).toEqual({ ok: true })
    expect(h.writes.map((w) => w.split(':')[0])).toEqual(['update', 'insert'])
  })

  it('a non-working status clears the hours, so a stale out-of-range value does not block it', async () => {
    expect(await editDtrEntry({ ...edit, status: 'day_off', hoursRendered: null }, '/p')).toEqual({ ok: true })
    expect(await editDtrEntry({ ...edit, status: 'absent', hoursRendered: 99999 }, '/p')).toEqual({ ok: true })
  })
})

describe('editDtrEntry — the hand correction is scoped to the site it checked', () => {
  // FAILS IF a correction that waited behind a guard move lands on the cell now at another site (edited with the old site's scope / period / DAR-owned checks) and is reported as saved.
  it('writes only where id AND the read site match, and 0 matched rows is the reload copy, never "saved"', async () => {
    h.updatedRows = []
    expect(await editDtrEntry(edit, '/p')).toEqual({ error: 'This time record changed while you were editing. Reload and try again.' })
    // the site read, plus the revision read (the mock row carries none of these columns, so each is pinned as NULL)
    expect(h.updateFilters).toEqual([
      'id=e1', 'detachment_id=d1', 'status=present', 'hours_rendered is null', 'hours_worked is null',
      'time_in is null', 'time_out is null', 'manually_edited_at is null', 'confirmed_at is null',
    ])
  })
})
