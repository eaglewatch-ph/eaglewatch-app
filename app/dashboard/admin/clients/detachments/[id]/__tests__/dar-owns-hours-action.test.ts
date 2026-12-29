// setDarOwnsHoursFrom — the admin start / change / stop control for the date from which only
// the DAR fills payroll hours (Decision 1). The DB guard refuses this column to user sessions,
// so the write goes through the admin client; these tests pin every refusal the UI could
// provoke to a sentence, and that no raw DB text ever reaches the screen.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getAdminContext, requireSectionEdit, createClient, createAdminClient, logAuditEvent, revalidatePath } = vi.hoisted(() => ({
  createClient: vi.fn(),
  getAdminContext: vi.fn(),
  requireSectionEdit: vi.fn(),
  createAdminClient: vi.fn(),
  logAuditEvent: vi.fn(),
  revalidatePath: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ getAdminContext }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient }))
vi.mock('@/lib/datetime/pht', () => ({ todayPHT: () => '2026-10-08' }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent, AUDIT_ACTIONS: { dar: { enrollment_changed: 'dar.enrollment_changed' } } }))
vi.mock('next/cache', () => ({ revalidatePath }))

import { setDarOwnsHoursFrom } from '../dar-enrollment-action'

type DbError = { code?: string; message: string } | null
type Row = { is_dar_enabled: boolean; dar_owns_hours_from: string | null } | null

let row: Row
let visibleRow: { id: string } | null
let visibleError: DbError
let readError: DbError
let writeError: DbError
let ownedRows: { detachment_id: string; work_date: string }[]
let ownedError: DbError
let activePosts: number
let updates: { patch: Record<string, unknown>; eq: [string, unknown][] }[]
let rpcCalls: { name: string; args: Record<string, unknown> }[]

// The caller's own RLS-scoped session: can they see the row at all?
function fakeSession() {
  return {
    from: (table: string) => {
      expect(table).toBe('detachments')
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq = () => q
      q.maybeSingle = () => Promise.resolve(visibleError ? { data: null, error: visibleError } : { data: visibleRow, error: null })
      return q
    },
  }
}

function fakeAdmin() {
  return {
    from: (table: string) => {
      if (table === 'detachment_posts') {
        const posts: Record<string, unknown> = {}
        posts.select = () => posts
        posts.eq = () => posts
        posts.then = (resolve: (v: unknown) => void) => resolve({ count: activePosts, error: null })
        return posts
      }
      expect(table).toBe('detachments')
      let mode: 'select' | 'update' = 'select'
      let patch: Record<string, unknown> = {}
      const eqs: [string, unknown][] = []
      const q: Record<string, unknown> = {}
      q.select = () => { mode = 'select'; return q }
      q.update = (p: Record<string, unknown>) => { mode = 'update'; patch = p; return q }
      q.eq = (c: string, v: unknown) => { eqs.push([c, v]); return q }
      q.maybeSingle = () => Promise.resolve(readError ? { data: null, error: readError } : { data: row, error: null })
      q.then = (resolve: (v: unknown) => void) => {
        expect(mode).toBe('update')
        updates.push({ patch, eq: [...eqs] })
        resolve({ error: writeError })
      }
      return q
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args })
      return Promise.resolve(ownedError ? { data: null, error: ownedError } : { data: ownedRows, error: null })
    },
  }
}

const ID = 'det-1'
const ENABLED_NULL: Row = { is_dar_enabled: true, dar_owns_hours_from: null }

beforeEach(() => {
  vi.clearAllMocks()
  getAdminContext.mockResolvedValue({ userId: 'u-1' })
  requireSectionEdit.mockResolvedValue({ ok: true })
  logAuditEvent.mockResolvedValue(undefined)
  createClient.mockImplementation(async () => fakeSession())
  createAdminClient.mockImplementation(() => fakeAdmin())
  visibleRow = { id: 'det-1' }
  visibleError = null
  row = ENABLED_NULL
  readError = null
  writeError = null
  ownedRows = []
  ownedError = null
  activePosts = 1
  updates = []
  rpcCalls = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('setDarOwnsHoursFrom', () => {
  // Catches: the DAR made the only writer of hours at a site with nothing to file it against; Stop must still work there.
  it('refuses a start date at a site with no active post, but still stops', async () => {
    activePosts = 0
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ error: 'This site has no active posts yet. Add its posts first, then turn DAR on.' })
    expect(updates).toHaveLength(0)
    row = { is_dar_enabled: true, dar_owns_hours_from: '2026-10-01' }
    expect(await setDarOwnsHoursFrom(ID, null)).toEqual({ ok: true })
  })

  it('1. a denied gate returns its error and touches nothing', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'You do not have edit access to Clients.' })
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ error: 'You do not have edit access to Clients.' })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(updates).toEqual([])
  })

  it('1b. a non-admin (gate throws Forbidden) gets that message, not a stack', async () => {
    getAdminContext.mockRejectedValue(new Error('Forbidden: admin role required'))
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ error: 'Forbidden: admin role required' })
    expect(updates).toEqual([])
  })

  it.each(['10/09/2026', '2026-10-9', '', '2026-02-31', 'tomorrow'])('2. a malformed date (%j) is refused', async (bad) => {
    expect(await setDarOwnsHoursFrom(ID, bad)).toEqual({ error: 'Invalid date — use YYYY-MM-DD.' })
    expect(updates).toEqual([])
  })

  it('3b. a row the caller cannot see through their own session is "not found" and the admin client is never touched', async () => {
    visibleRow = null
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ error: 'Detachment not found.' })
    expect(await setDarOwnsHoursFrom(ID, null)).toEqual({ error: 'Detachment not found.' })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(updates).toEqual([])
    expect(rpcCalls).toEqual([])
  })

  it('3c. a failed visibility check asks to retry and never reaches the admin client', async () => {
    visibleError = { message: 'permission denied for table detachments' }
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ error: 'Could not load this detachment. Try again.' })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(updates).toEqual([])
  })

  it('3. a past date is refused', async () => {
    expect(await setDarOwnsHoursFrom(ID, '2026-10-07'))
      .toEqual({ error: 'Pick today or a later date — past days already have their hours.' })
    expect(updates).toEqual([])
  })

  it('4. a site that is not enrolled is refused', async () => {
    row = { is_dar_enabled: false, dar_owns_hours_from: null }
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ error: 'Turn DAR on for this site first.' })
    expect(updates).toEqual([])
  })

  it('4b. a missing site is refused; an unreadable one asks to retry', async () => {
    row = null
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ error: 'Detachment not found.' })
    readError = { message: 'boom: relation x' }
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ error: 'Could not read the DAR settings. Try again.' })
  })

  it('5. a start already in effect cannot be replaced by a new date — stop it first', async () => {
    row = { is_dar_enabled: true, dar_owns_hours_from: '2026-10-01' }
    expect(await setDarOwnsHoursFrom(ID, '2026-10-12')).toEqual({ error: 'Stop the current DAR hours period first.' })
    // a start dated exactly today is already in effect too
    row = { is_dar_enabled: true, dar_owns_hours_from: '2026-10-08' }
    expect(await setDarOwnsHoursFrom(ID, '2026-10-12')).toEqual({ error: 'Stop the current DAR hours period first.' })
    expect(updates).toEqual([])
  })

  it('6. a date saves via the admin client, audited with the previous value (current NULL)', async () => {
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ ok: true })
    expect(updates).toEqual([{ patch: { dar_owns_hours_from: '2026-10-09' }, eq: [['id', ID], ['is_dar_enabled', true]] }])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'dar.enrollment_changed',
      actor: { id: 'u-1' },
      resourceType: 'detachments',
      resourceId: ID,
      metadata: { dar_owns_hours_from: '2026-10-09', previous: null },
    }))
    expect(revalidatePath).toHaveBeenCalledWith(`/dashboard/admin/clients/detachments/${ID}`)
    // tomorrow is not today, so no ownership read is needed
    expect(rpcCalls).toEqual([])
  })

  it('6b. a future start can be moved freely', async () => {
    row = { is_dar_enabled: true, dar_owns_hours_from: '2026-10-20' }
    expect(await setDarOwnsHoursFrom(ID, '2026-10-12')).toEqual({ ok: true })
    expect(updates[0].patch).toEqual({ dar_owns_hours_from: '2026-10-12' })
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { dar_owns_hours_from: '2026-10-12', previous: '2026-10-20' },
    }))
  })

  it('7. null stops an in-effect start: update with null, audited as stopped', async () => {
    row = { is_dar_enabled: true, dar_owns_hours_from: '2026-10-01' }
    expect(await setDarOwnsHoursFrom(ID, null)).toEqual({ ok: true })
    expect(updates).toEqual([{ patch: { dar_owns_hours_from: null }, eq: [['id', ID], ['is_dar_enabled', true]] }])
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { dar_owns_hours_from: null, previous: '2026-10-01', stopped: true },
    }))
    expect(revalidatePath).toHaveBeenCalled()
  })

  it('7a. null cancels a future start the same way', async () => {
    row = { is_dar_enabled: true, dar_owns_hours_from: '2026-10-20' }
    expect(await setDarOwnsHoursFrom(ID, null)).toEqual({ ok: true })
    expect(updates[0].patch).toEqual({ dar_owns_hours_from: null })
  })

  it('7a2. stopping a site that has nothing to stop changes and audits nothing', async () => {
    expect(await setDarOwnsHoursFrom(ID, null)).toEqual({ ok: true })
    expect(updates).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it("7b. stopped earlier today (today still DAR-owned): a start of today is refused, tomorrow saves", async () => {
    ownedRows = [{ detachment_id: ID, work_date: '2026-10-08' }]
    expect(await setDarOwnsHoursFrom(ID, '2026-10-08'))
      .toEqual({ error: "Today's hours already come from the DAR — pick tomorrow or later." })
    expect(updates).toEqual([])
    // the ownership fact is read from SQL for [today, today] with a POST body
    expect(rpcCalls).toEqual([{ name: 'dar_owned_dates', args: { p_detachment_ids: [ID], p_from: '2026-10-08', p_to: '2026-10-08' } }])

    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ ok: true })
    expect(updates).toEqual([{ patch: { dar_owns_hours_from: '2026-10-09' }, eq: [['id', ID], ['is_dar_enabled', true]] }])
  })

  it('7c. a start of today is fine when today is NOT owned', async () => {
    ownedRows = []
    expect(await setDarOwnsHoursFrom(ID, '2026-10-08')).toEqual({ ok: true })
    expect(updates[0].patch).toEqual({ dar_owns_hours_from: '2026-10-08' })
  })

  it('7d. an ownership read that fails refuses (fail closed) instead of guessing', async () => {
    ownedError = { message: 'permission denied for function dar_owned_dates' }
    expect(await setDarOwnsHoursFrom(ID, '2026-10-08')).toEqual({ error: "Could not check today's DAR hours. Try again." })
    expect(updates).toEqual([])
  })

  it('8. the guard\'s P0001 "Stop it first" (a race) is passed through as written', async () => {
    const msg = 'The DAR already owns payroll hours here. Stop it first, then set a new date.'
    writeError = { code: 'P0001', message: msg }
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ error: msg })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it.each([
    [{ code: '42501', message: 'Only the DAR settings on the detachment page can change when the DAR owns payroll hours.' }],
    [{ code: 'P0001', message: 'some other raise' }],
    [{ message: 'connection reset by peer' }],
  ])('8b. any other DB error (%j) is a generic retry line with no raw DB text', async (dbError) => {
    writeError = dbError
    expect(await setDarOwnsHoursFrom(ID, '2026-10-09')).toEqual({ error: 'Could not save the DAR hours date. Try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('re-throws NEXT_REDIRECT', async () => {
    getAdminContext.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    await expect(setDarOwnsHoursFrom(ID, '2026-10-09')).rejects.toThrow('NEXT_REDIRECT')
  })
})
