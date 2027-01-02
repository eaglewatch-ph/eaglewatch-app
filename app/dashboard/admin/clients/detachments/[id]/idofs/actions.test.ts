// app/dashboard/admin/clients/detachments/[id]/idofs/actions.test.ts
//
// Task 8 Step 2: every successful exit of createIdof / updateIdof /
// duplicateIdof carries `idofSaved=<detachmentId>` on its redirect
// destination (lib/safe-redirect.ts's withQueryParam, applied AFTER
// sanitizeNextPath — the real sanitizeNextPath runs here, unmocked, so "an
// invalid next still falls back" is proved against the real validator, not a
// stub of it).
// deleteIdof (no redirect) instead reports { deleted: boolean } for
// IdofRowActions to tag the URL client-side.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  requireAdmin, requireSectionEdit, requireAdminSectionEdit, redirect, revalidatePath, createClient,
  snapshotStandards, notifyAfterIDOFWrite, notifyAccountingAfterIdofWrite, idofCountsChanged, logAuditEvent, adminRef,
} = vi.hoisted(() => ({
  logAuditEvent: vi.fn(),
  adminRef: { current: null as unknown },
  requireAdmin: vi.fn(),
  requireSectionEdit: vi.fn(),
  requireAdminSectionEdit: vi.fn(),
  redirect: vi.fn(),
  revalidatePath: vi.fn(),
  createClient: vi.fn(),
  snapshotStandards: vi.fn(),
  notifyAfterIDOFWrite: vi.fn(),
  notifyAccountingAfterIdofWrite: vi.fn(),
  idofCountsChanged: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit, requireAdminSectionEdit }))
vi.mock('next/navigation', () => ({ redirect, RedirectType: { push: 'push', replace: 'replace' } }))
vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('next/server', () => ({ after: (fn: () => void) => fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
// The IDOF writes go through the service-role RPCs (save_idof_entry / delete_idof_entry); the stub below emulates them and records the
// write exactly like the old direct insert/update/delete did, so the redirect / notice assertions keep their meaning.
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => adminRef.current }))
vi.mock('@/lib/allowance/tier-crossing-orchestrator', () => ({ snapshotStandards, notifyAfterIDOFWrite }))
vi.mock('@/lib/idof/accounting-notify', () => ({ notifyAccountingAfterIdofWrite, idofCountsChanged }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent, AUDIT_ACTIONS: { idof: { hours_match: 'hours_match', hours_unmatch: 'hours_unmatch', hours_change: 'hours_change' } } }))
// lib/datetime/pht is real EXCEPT for todayPHT, kept fixed so parse()'s
// start_date fallback and duplicateIdof's request_date are deterministic.
vi.mock('@/lib/datetime/pht', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  todayPHT: () => '2026-09-25',
}))

import { createIdof, updateIdof, deleteIdof, unflagIdof, matchIdofHours, restoreIdofHours, changeIdofHoursFromDate } from './actions'

const DETACHMENT_ID = 'det-1'

type Write = { table: string; op: string; payload?: unknown }

// Minimal chainable stub covering every call shape actions.ts makes against
// `idof_entries` / `detachments` in create/update/duplicate/delete. Each
// `.from(table)` call gets a fresh query object; only `mode` (set by
// insert/update/delete) decides what a terminal `.single()` / `.maybeSingle()`
// / bare `await` resolves to — `.select(cols)` only records columns, so an
// `.insert(p).select('id').single()` chain doesn't lose its insert-ness.
function makeSupabaseStub(opts: {
  idofRow?: Record<string, unknown> | null
  insertId?: string
  insertError?: { message: string } | null
  updateError?: { message: string } | null
  deleteError?: { message: string } | null
  /** Rows the delete actually matched — the exact `{ count: 'exact' }` value
   *  Postgres reports. Defaults to 1 (a real row was deleted). */
  deleteCount?: number
  rpcOutcome?: string
  storeStatus?: string
  storeEndDate?: string | null
} = {}) {
  const writes: Write[] = []
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = []
  function makeQuery(table: string) {
    let mode: 'read' | 'insert' | 'update' | 'delete' = 'read'
    let cols = '*'
    let payload: unknown = null
    function resolve() {
      if (mode === 'insert') {
        writes.push({ table, op: 'insert', payload })
        if (opts.insertError) return { data: null, error: opts.insertError }
        const id = opts.insertId ?? 'new-id'
        return { data: cols === 'id' ? { id } : { ...(payload as object), id }, error: null }
      }
      if (mode === 'update') {
        writes.push({ table, op: 'update', payload })
        return { data: null, error: opts.updateError ?? null }
      }
      if (mode === 'delete') {
        writes.push({ table, op: 'delete' })
        if (opts.deleteError) return { data: null, error: opts.deleteError, count: null }
        return { data: null, error: null, count: opts.deleteCount ?? 1 }
      }
      // No idofRow given = a plain line with no hours or dates (matches idofFormData's loaded_line); null = the line is gone.
      return { data: table === 'detachments' ? { name: 'Test Site' } : opts.idofRow === undefined ? {} : opts.idofRow, error: null }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const query: any = {
      select: (c?: string) => { if (c) cols = c; return query },
      eq: () => query,
      insert: (p: unknown) => { mode = 'insert'; payload = p; return query },
      update: (p: unknown) => { mode = 'update'; payload = p; return query },
      delete: () => { mode = 'delete'; return query },
      maybeSingle: async () => resolve(),
      single: async () => resolve(),
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(resolve()).then(res, rej),
    }
    return query
  }
  adminRef.current = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push({ name, args })
      if (name.startsWith('save_idof_entry')) {
        const op = args.p_op === 'insert' ? 'insert' : 'update'
        if (op === 'insert' && opts.insertError) return { data: null, error: { ...opts.insertError, code: 'XX000' } }
        if (op === 'update' && opts.updateError) return { data: null, error: { ...opts.updateError, code: 'XX000' } }
        const outcome = opts.rpcOutcome ?? 'saved'
        if (outcome === 'saved') writes.push({ table: 'idof_entries', op, payload: { detachment_id: args.p_detachment_id, ...(args.p_row as object) } })
        return { data: [{ outcome, id: op === 'insert' ? (opts.insertId ?? 'new-id') : args.p_id, store_status: opts.storeStatus ?? 'operational', store_end_date: opts.storeEndDate ?? null, ask: false }], error: null }
      }
      if (opts.deleteError) return { data: null, error: opts.deleteError }
      if ((opts.deleteCount ?? 1) === 0) return { data: [{ outcome: 'not_found' }], error: null }
      writes.push({ table: 'idof_entries', op: 'delete' })
      return { data: [{ outcome: 'deleted' }], error: null }
    },
  }
  return {
    writes, rpcCalls,
    client: { from: (table: string) => makeQuery(table), auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) } },
  }
}

function idofFormData(overrides: Record<string, string> = {}): FormData {
  const fd = new FormData()
  fd.set('post_assignment', 'Main Gate')
  fd.set('request_type', 'increase')
  fd.set('post_type', 'permanent')
  fd.set('start_date', '2026-09-01')
  fd.set('mon_ds_count', '1')
  fd.set('loaded_line', '||')
  for (const [k, v] of Object.entries(overrides)) fd.set(k, v)
  return fd
}

beforeEach(() => {
  vi.clearAllMocks()
  requireAdmin.mockResolvedValue(undefined)
  requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
  // create / update / delete write as service_role, so they use the active-admin gate (see actions.gate.test.ts for the real one)
  requireAdminSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true, userId: 'admin-1' } })
  snapshotStandards.mockResolvedValue({})
  notifyAfterIDOFWrite.mockResolvedValue(undefined)
  notifyAccountingAfterIdofWrite.mockResolvedValue(undefined)
  idofCountsChanged.mockReturnValue(false)
})

describe('createIdof — idofSaved on every exit', () => {
  it('falls back to the detachment page, tagged with idofSaved, when no next is given', async () => {
    const { client } = makeSupabaseStub({ insertId: 'new-idof' })
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData())
    expect(redirect).toHaveBeenCalledWith(`/dashboard/admin/clients/detachments/${DETACHMENT_ID}?idofSaved=${DETACHMENT_ID}`)
  })

  it('carries idofSaved onto a valid `next` while keeping its own query string', async () => {
    const { client } = makeSupabaseStub({ insertId: 'new-idof' })
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData({ next: `/dashboard/admin/clients/detachments/${DETACHMENT_ID}/posts?match=idof` }))
    expect(redirect).toHaveBeenCalledWith(
      `/dashboard/admin/clients/detachments/${DETACHMENT_ID}/posts?match=idof&idofSaved=${DETACHMENT_ID}`,
    )
  })

  it('falls back (still tagged) when `next` is invalid — an external/absolute URL is rejected', async () => {
    const { client } = makeSupabaseStub({ insertId: 'new-idof' })
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData({ next: 'https://evil.example/phish' }))
    expect(redirect).toHaveBeenCalledWith(`/dashboard/admin/clients/detachments/${DETACHMENT_ID}?idofSaved=${DETACHMENT_ID}`)
  })

  it('does not redirect (or tag anything) when the section gate denies', async () => {
    requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    const res = await createIdof(DETACHMENT_ID, {}, idofFormData())
    expect(res).toEqual({ error: 'Read-only access for your classification' })
    expect(redirect).not.toHaveBeenCalled()
  })
})

describe('createIdof — Save and add another (intent)', () => {
  const NEW = 'new-idof'
  const base = `/dashboard/admin/clients/detachments/${DETACHMENT_ID}`
  async function save(overrides: Record<string, string>) {
    const { client } = makeSupabaseStub({ insertId: NEW })
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData(overrides))
  }

  it('add_another goes back to a fresh form carrying fromIdof and idofSaved', async () => {
    await save({ intent: 'add_another' })
    expect(redirect).toHaveBeenCalledTimes(1)
    expect(redirect).toHaveBeenCalledWith(`${base}/idofs/new?fromIdof=${NEW}&idofSaved=${DETACHMENT_ID}`)
  })

  it('add_another keeps a valid next (encoded) so the chain still ends where it began', async () => {
    const next = `${base}/posts?match=idof`
    await save({ intent: 'add_another', next })
    expect(redirect).toHaveBeenCalledTimes(1)
    const url = new URL(redirect.mock.calls[0][0] as string, 'http://localhost')
    expect(url.pathname).toBe(`${base}/idofs/new`)
    expect(url.searchParams.get('fromIdof')).toBe(NEW)
    expect(url.searchParams.get('next')).toBe(next)
    expect(url.searchParams.get('idofSaved')).toBe(DETACHMENT_ID)
  })

  it('add_another drops an invalid next instead of echoing it', async () => {
    await save({ intent: 'add_another', next: 'https://evil.example/phish' })
    expect(redirect).toHaveBeenCalledTimes(1)
    expect(redirect).toHaveBeenCalledWith(`${base}/idofs/new?fromIdof=${NEW}&idofSaved=${DETACHMENT_ID}`)
  })

  it.each([['save'], [''], ['ADD_ANOTHER']])('intent %j is the plain Save redirect', async (intent) => {
    await save({ intent })
    expect(redirect).toHaveBeenCalledTimes(1)
    expect(redirect).toHaveBeenCalledWith(`${base}?idofSaved=${DETACHMENT_ID}`)
  })

  it('an absent intent keeps the plain Save redirect with next', async () => {
    await save({ next: `${base}/posts` })
    expect(redirect).toHaveBeenCalledWith(`${base}/posts?idofSaved=${DETACHMENT_ID}`)
  })

  it('a failed insert returns the error and does not redirect, whatever the intent', async () => {
    const { client } = makeSupabaseStub({ insertError: { message: 'boom' } })
    createClient.mockResolvedValue(client)
    const res = await createIdof(DETACHMENT_ID, {}, idofFormData({ intent: 'add_another' }))
    expect(res).toEqual({ error: "Couldn't save this IDOF. Please try again." })
    expect(redirect).not.toHaveBeenCalled()
  })

  it('a validation failure returns the error and does not redirect, whatever the intent', async () => {
    const { client, writes } = makeSupabaseStub({ insertId: NEW })
    createClient.mockResolvedValue(client)
    const res = await createIdof(DETACHMENT_ID, {}, idofFormData({ intent: 'add_another', start_date: '' }))
    expect(res.error).toBeTruthy()
    expect(writes).toEqual([])
    expect(redirect).not.toHaveBeenCalled()
  })
})

// #1609: the form says whether its unsaved-changes guard entry is on top of history (history=replace); the redirect
// then REPLACES that entry instead of pushing on top of it. Only the exact literal 'replace' counts.
describe('createIdof / updateIdof — redirect history mode (#1609)', () => {
  const DET_URL = `/dashboard/admin/clients/detachments/${DETACHMENT_ID}?idofSaved=${DETACHMENT_ID}`

  it('createIdof: history=replace replaces the current entry', async () => {
    const { client } = makeSupabaseStub({ insertId: 'new-idof' })
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData({ history: 'replace' }))
    expect(redirect).toHaveBeenCalledWith(DET_URL, 'replace')
  })

  it('createIdof: Save and add another also replaces', async () => {
    const { client } = makeSupabaseStub({ insertId: 'new-idof' })
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData({ history: 'replace', intent: 'add_another' }))
    expect(redirect).toHaveBeenCalledWith(
      `/dashboard/admin/clients/detachments/${DETACHMENT_ID}/idofs/new?fromIdof=new-idof&idofSaved=${DETACHMENT_ID}`, 'replace',
    )
  })

  it('updateIdof: history=replace replaces the current entry', async () => {
    const { client } = makeSupabaseStub({ idofRow: { id: 'idof-1', augmentation_report_id: null } })
    createClient.mockResolvedValue(client)
    await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData({ history: 'replace' }))
    expect(redirect).toHaveBeenCalledWith(DET_URL, 'replace')
  })

  it.each(['push', 'REPLACE', 'replace ', '', 'true'])('anything but the exact literal replace pushes (history=%j)', async (history) => {
    const { client } = makeSupabaseStub({ insertId: 'new-idof', idofRow: { id: 'idof-1', augmentation_report_id: null } })
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData({ history }))
    expect(redirect).toHaveBeenLastCalledWith(DET_URL)
    await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData({ history }))
    expect(redirect).toHaveBeenLastCalledWith(DET_URL)
  })

  it('an absent history field pushes (the unguarded and clean-form paths)', async () => {
    const { client } = makeSupabaseStub({ insertId: 'new-idof' })
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData())
    expect(redirect).toHaveBeenCalledWith(DET_URL)
  })
})

describe('updateIdof — idofSaved on the redirect', () => {
  it('tags the detachment page redirect with idofSaved', async () => {
    const { client } = makeSupabaseStub({ idofRow: { augmentation_report_id: null } })
    createClient.mockResolvedValue(client)
    await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData())
    expect(redirect).toHaveBeenCalledWith(`/dashboard/admin/clients/detachments/${DETACHMENT_ID}?idofSaved=${DETACHMENT_ID}`)
  })

  it('does not redirect for a report-owned row', async () => {
    const { client } = makeSupabaseStub({ idofRow: { augmentation_report_id: 'report-1' } })
    createClient.mockResolvedValue(client)
    const res = await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData())
    expect(res?.error).toBeTruthy()
    expect(redirect).not.toHaveBeenCalled()
  })
})

describe('updateIdof — imported rows with a synthesized end date', () => {
  const synthRow = { augmentation_report_id: null, post_type: 'temporary', end_date: '2023-12-31', synthetic_end_date: true, import_source: 'sheet' }
  const form = (o: Record<string, string> = {}) => idofFormData({ loaded_line: '||2023-12-31', ...o })
  const updatePayload = (writes: Write[]) => writes.find((w) => w.table === 'idof_entries' && w.op === 'update')?.payload as Record<string, unknown>

  it('blank End Date keeps the stored capped date: end_date is not written and synthetic_end_date is untouched', async () => {
    const { client, writes } = makeSupabaseStub({ idofRow: synthRow })
    createClient.mockResolvedValue(client)
    await updateIdof(DETACHMENT_ID, 'idof-1', {}, form({ post_type: 'temporary', start_date: '2023-05-01', remarks: 'only a remark' }))
    const p = updatePayload(writes)
    expect(p.remarks).toBe('only a remark')
    expect('end_date' in p).toBe(false)
    expect('synthetic_end_date' in p).toBe(false)
  })

  it('blank End Date with a Start Date moved past the capped date is refused with an End Date field error, nothing written', async () => {
    const { client, writes } = makeSupabaseStub({ idofRow: synthRow })
    createClient.mockResolvedValue(client)
    const res = await updateIdof(DETACHMENT_ID, 'idof-1', {}, form({ post_type: 'temporary', start_date: '2026-09-01' }))
    expect(res).toEqual({
      error: 'This imported line has an auto-filled end date of 31 Dec 2023. Enter its real end date to move the start date past it.',
      field: 'end_date',
    })
    expect(updatePayload(writes)).toBeUndefined()
    expect(redirect).not.toHaveBeenCalled()
  })

  it('a Start Date past the cap with a typed real End Date saves and clears synthetic_end_date', async () => {
    const { client, writes } = makeSupabaseStub({ idofRow: synthRow })
    createClient.mockResolvedValue(client)
    await updateIdof(DETACHMENT_ID, 'idof-1', {}, form({ post_type: 'temporary', start_date: '2026-09-01', end_date: '2026-12-01' }))
    const p = updatePayload(writes)
    expect(p.end_date).toBe('2026-12-01')
    expect(p.synthetic_end_date).toBe(false)
  })

  it('a typed real End Date is written and clears synthetic_end_date', async () => {
    const { client, writes } = makeSupabaseStub({ idofRow: synthRow })
    createClient.mockResolvedValue(client)
    await updateIdof(DETACHMENT_ID, 'idof-1', {}, form({ post_type: 'temporary', end_date: '2026-10-15' }))
    const p = updatePayload(writes)
    expect(p.end_date).toBe('2026-10-15')
    expect(p.synthetic_end_date).toBe(false)
  })

  it('a non-synthetic row is untouched: blank End Date still writes null, no synthetic_end_date key', async () => {
    const { client, writes } = makeSupabaseStub({ idofRow: { augmentation_report_id: null, post_type: 'permanent', end_date: null, synthetic_end_date: false } })
    createClient.mockResolvedValue(client)
    await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData())
    const p = updatePayload(writes)
    expect(p.end_date).toBeNull()
    expect('synthetic_end_date' in p).toBe(false)
  })
})

describe('updateIdof — a line changed since the form was opened', () => {
  const STALE = 'This line was changed by someone else while you were editing. Reload the page and try again.'
  // Opened open-ended at 12 h; "Hours changed on a date" has since ended it.
  const now = { augmentation_report_id: null, hours_per_day: 12, start_date: '2026-01-01', end_date: '2026-02-28' }

  it.each([
    ['the row was shortened since', now, '12|2026-01-01|'],
    ['the form sends no loaded_line', now, null],
    ['the row cannot be read', null, '||'],
  ])('%s -> the stale sentence, nothing written', async (_name, idofRow, loaded) => {
    const { client, rpcCalls, writes } = makeSupabaseStub({ idofRow })
    createClient.mockResolvedValue(client)
    const fd = idofFormData()
    if (loaded === null) fd.delete('loaded_line')
    else fd.set('loaded_line', loaded)
    expect(await updateIdof(DETACHMENT_ID, 'idof-1', {}, fd)).toEqual({ error: STALE })
    expect(rpcCalls).toEqual([])
    expect(writes).toEqual([])
    expect(redirect).not.toHaveBeenCalled()
  })
})

describe('updateIdof — the View window has no photo or paper-trail inputs', () => {
  const UNSHOWN = ['photo_urls', 'reported_by', 'reported_by_employee_id', 'reported_date', 'received_by', 'received_date',
    'accounting_informed_at', 'accounting_confirmed_at', 'accounting_confirmed_by_name']

  it('its save (quick_edit) sends none of them, so the stored ones stay; the same save without the marker still sends them', async () => {
    const sent = async (overrides: Record<string, string>) => {
      const { client, rpcCalls } = makeSupabaseStub({ idofRow: { augmentation_report_id: null } })
      createClient.mockResolvedValue(client)
      await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData({ remarks: 'only a remark', ...overrides }))
      return Object.keys(rpcCalls[0].args.p_row as object)
    }
    const quick = await sent({ quick_edit: '1' })
    expect(quick).toContain('remarks')
    expect(quick.filter((k) => UNSHOWN.includes(k))).toEqual([])
    expect(await sent({})).toEqual(expect.arrayContaining(UNSHOWN))
  })
})

// A redirect from the View window would drop ?tab and remount the store form, losing what was typed there and not saved.
describe('updateIdof — a save from the View window stays on the page', () => {
  const PAGE = `/dashboard/admin/clients/detachments/${DETACHMENT_ID}`
  const save = async (overrides: Record<string, string>, store: { storeStatus?: string; storeEndDate?: string } = {}) => {
    const { client } = makeSupabaseStub({ idofRow: { augmentation_report_id: null }, ...store })
    createClient.mockResolvedValue(client)
    return updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData(overrides))
  }

  it('revalidates the store page and answers saved instead of redirecting; the same save without the marker redirects', async () => {
    expect(await save({ quick_edit: '1' })).toEqual({ saved: {} })
    expect(revalidatePath).toHaveBeenCalledWith(PAGE)
    expect(redirect).not.toHaveBeenCalled()
    await save({})
    expect(redirect).toHaveBeenCalledWith(`${PAGE}?idofSaved=${DETACHMENT_ID}`)
  })

  it('a store that had already closed: the answer carries its end date', async () => {
    expect(await save({ quick_edit: '1' }, { storeStatus: 'terminated', storeEndDate: '2026-11-01' }))
      .toEqual({ saved: { storeClosedOn: '2026-11-01' } })
  })
})

describe('updateIdof — the line is compared again under the save lock', () => {
  it('saves through the checked RPC, expecting the values of the row it compared with loaded_line', async () => {
    const row = { augmentation_report_id: null, hours_per_day: 12, start_date: '2026-01-01', end_date: null }
    const { client, rpcCalls } = makeSupabaseStub({ idofRow: row })
    createClient.mockResolvedValue(client)
    await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData({ loaded_line: '12|2026-01-01|' }))
    expect(rpcCalls.map((c) => c.name)).toEqual(['save_idof_entry_if_unchanged'])
    expect(rpcCalls[0].args.p_expect).toEqual({ hours_per_day: 12, start_date: '2026-01-01', end_date: null })
    expect(redirect).toHaveBeenCalled()
  })
})

describe('createIdof / updateIdof — field-level validation and fixed failure text', () => {
  const FIXED = "Couldn't save this IDOF. Please try again."

  it('returns { error, field } for a missing start date without writing', async () => {
    const { client, writes } = makeSupabaseStub()
    createClient.mockResolvedValue(client)
    const res = await createIdof(DETACHMENT_ID, {}, idofFormData({ start_date: '' }))
    expect(res).toEqual({ error: 'Pick a start date.', field: 'start_date' })
    expect(writes).toEqual([])
    expect(redirect).not.toHaveBeenCalled()
  })

  it('requires an end date for a NEW temporary IDOF', async () => {
    const { client, writes } = makeSupabaseStub()
    createClient.mockResolvedValue(client)
    const res = await createIdof(DETACHMENT_ID, {}, idofFormData({ post_type: 'temporary' }))
    expect(res).toEqual({ error: 'A temporary IDOF needs an end date.', field: 'end_date' })
    expect(writes).toEqual([])
  })

  it('still lets an UPDATE of a temporary row without an end date save', async () => {
    const { client } = makeSupabaseStub({ idofRow: { augmentation_report_id: null, synthetic_end_date: true } })
    createClient.mockResolvedValue(client)
    await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData({ post_type: 'temporary' }))
    expect(redirect).toHaveBeenCalled()
  })

  it('rejects an UPDATE that turns a permanent row into a temporary one without an end date', async () => {
    const { client, writes } = makeSupabaseStub({ idofRow: { augmentation_report_id: null, post_type: 'permanent', end_date: null } })
    createClient.mockResolvedValue(client)
    const res = await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData({ post_type: 'temporary' }))
    expect(res).toEqual({ error: 'A temporary IDOF needs an end date.', field: 'end_date' })
    expect(writes).toEqual([])
  })

  it('rejects an end date before the start date on update', async () => {
    const { client, writes } = makeSupabaseStub({ idofRow: { augmentation_report_id: null } })
    createClient.mockResolvedValue(client)
    const res = await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData({ end_date: '2026-08-01' }))
    expect(res).toEqual({ error: "End date can't be before the start date.", field: 'end_date' })
    expect(writes).toEqual([])
  })

  it('rejects out-of-range hours_per_day', async () => {
    const { client } = makeSupabaseStub()
    createClient.mockResolvedValue(client)
    const res = await createIdof(DETACHMENT_ID, {}, idofFormData({ hours_per_day: '25' }))
    expect(res?.field).toBe('hours_per_day')
  })

  it('does not leak the raw DB error on a failed insert; logs a constant message', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = makeSupabaseStub({ insertError: { message: 'duplicate key value violates "secret_constraint"' } })
    createClient.mockResolvedValue(client)
    const res = await createIdof(DETACHMENT_ID, {}, idofFormData())
    expect(res).toEqual({ error: FIXED })
    expect(res?.error).not.toContain('secret_constraint')
    expect(redirect).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledWith('[idof-save] rpc failed', expect.objectContaining({ detachmentId: DETACHMENT_ID, op: 'insert' }))
    errSpy.mockRestore()
  })

  it('does not leak the raw DB error on a failed update; logs a constant message', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { client } = makeSupabaseStub({ idofRow: { augmentation_report_id: null }, updateError: { message: 'permission denied for table idof_entries' } })
    createClient.mockResolvedValue(client)
    const res = await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData())
    expect(res).toEqual({ error: FIXED })
    expect(redirect).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledWith('[idof-save] rpc failed', expect.objectContaining({ detachmentId: DETACHMENT_ID, op: 'update' }))
    errSpy.mockRestore()
  })
})

describe('save_idof_entry contract (T5: the close-automatically answer, enforced server-side)', () => {
  it('create: sends the radio answer as p_answer, the actor, and a row WITHOUT detachment_id or any answer column', async () => {
    const { client, rpcCalls } = makeSupabaseStub({ insertId: 'new-idof' })
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData({ post_type: 'temporary', end_date: '2026-12-01', auto_close_when_ended: 'no' }))
    const call = rpcCalls.find((c) => c.name === 'save_idof_entry')!
    expect(call.args).toMatchObject({ p_op: 'insert', p_detachment_id: DETACHMENT_ID, p_id: null, p_answer: 'no', p_actor: 'admin-1', p_expect_synthetic: null })
    const row = call.args.p_row as Record<string, unknown>
    expect(row).not.toHaveProperty('detachment_id')
    for (const k of ['auto_close_when_ended', 'auto_close_answered_by', 'auto_close_answered_at', 'id', 'created_at']) expect(row).not.toHaveProperty(k)
    expect(row).toMatchObject({ post_type: 'temporary', end_date: '2026-12-01', photo_urls: [] })
  })

  it('a missing or odd radio value is null (leave the stored answer alone)', async () => {
    const { client, rpcCalls } = makeSupabaseStub()
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData({ auto_close_when_ended: 'maybe' }))
    expect(rpcCalls[0].args.p_answer).toBeNull()
  })

  it('update: passes the row id and the locked-read synthetic expectation', async () => {
    const { client, rpcCalls } = makeSupabaseStub({ idofRow: { augmentation_report_id: null, synthetic_end_date: false } })
    createClient.mockResolvedValue(client)
    await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData({ auto_close_when_ended: 'yes' }))
    // The RPC's name says "update" (the checked wrapper takes no p_op).
    expect(rpcCalls[0]).toMatchObject({ name: 'save_idof_entry_if_unchanged', args: { p_id: 'idof-1', p_answer: 'yes', p_expect_synthetic: false } })
  })

  it.each([
    ['answer_required', { error: 'This is the store’s last line. Choose whether to close the store automatically when it ends, then save again.', field: 'auto_close_when_ended', ask: true }],
    ['stale', { error: 'This line was changed by someone else while you were editing. Reload the page and try again.' }],
    ['report_owned', { error: 'This entry is owned by an approved augmentation report. Edit it from the report queue instead.' }],
    ['not_found', { error: 'This IDOF line no longer exists. Go back to the store and check its lines.' }],
  ])('maps the %s outcome to its message and never redirects or notifies', async (rpcOutcome, expected) => {
    const { client, writes } = makeSupabaseStub({ rpcOutcome })
    createClient.mockResolvedValue(client)
    expect(await createIdof(DETACHMENT_ID, {}, idofFormData())).toEqual(expected)
    expect(redirect).not.toHaveBeenCalled()
    expect(writes).toHaveLength(0)
    expect(notifyAfterIDOFWrite).not.toHaveBeenCalled()
  })

  it('auto-close won first: the line is saved and the redirect carries the closed-store notice', async () => {
    const { client } = makeSupabaseStub({ insertId: 'x1', storeStatus: 'terminated', storeEndDate: '2026-11-01' })
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData())
    expect(redirect).toHaveBeenCalledWith(`/dashboard/admin/clients/detachments/${DETACHMENT_ID}?idofSaved=${DETACHMENT_ID}&idofStoreClosed=2026-11-01`)
  })

  it('denied callers never reach the RPC', async () => {
    const { client, rpcCalls } = makeSupabaseStub()
    createClient.mockResolvedValue(client)
    requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'No access' })
    expect(await createIdof(DETACHMENT_ID, {}, idofFormData())).toEqual({ error: 'No access' })
    expect(await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData())).toEqual({ error: 'No access' })
    await expect(deleteIdof(DETACHMENT_ID, 'idof-1')).rejects.toThrow('No access')
    requireAdmin.mockRejectedValueOnce(new Error('NEXT_REDIRECT'))
    await expect(createIdof(DETACHMENT_ID, {}, idofFormData())).rejects.toThrow()
    expect(rpcCalls).toHaveLength(0)
  })

  it('the actor comes from the gate (no auth round trip), and a save with no actor is refused before the RPC', async () => {
    const { client, rpcCalls } = makeSupabaseStub({ idofRow: { augmentation_report_id: null, synthetic_end_date: false } })
    // an auth-server outage must not matter: the stub's getUser would return nobody
    client.auth.getUser = (async () => ({ data: { user: null } })) as never
    createClient.mockResolvedValue(client)
    await createIdof(DETACHMENT_ID, {}, idofFormData())
    expect(rpcCalls.find((c) => c.name === 'save_idof_entry')?.args.p_actor).toBe('admin-1')
    rpcCalls.length = 0
    requireAdminSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
    expect(await createIdof(DETACHMENT_ID, {}, idofFormData())).toEqual({ error: 'Not signed in' })
    expect(await updateIdof(DETACHMENT_ID, 'idof-1', {}, idofFormData())).toEqual({ error: 'Not signed in' })
    expect(rpcCalls).toHaveLength(0)
  })

  it('delete goes through delete_idof_entry with the store id and line id', async () => {
    const { client, rpcCalls } = makeSupabaseStub({ idofRow: { augmentation_report_id: null } })
    createClient.mockResolvedValue(client)
    expect(await deleteIdof(DETACHMENT_ID, 'idof-1')).toEqual({ deleted: true })
    expect(rpcCalls.find((c) => c.name === 'delete_idof_entry')!.args).toEqual({ p_detachment_id: DETACHMENT_ID, p_id: 'idof-1' })
  })
})

describe('deleteIdof — reports { deleted } instead of redirecting', () => {
  it('returns { deleted: true } on an actual delete and notifies + revalidates', async () => {
    const { client } = makeSupabaseStub({ idofRow: { augmentation_report_id: null }, deleteCount: 1 })
    createClient.mockResolvedValue(client)
    await expect(deleteIdof(DETACHMENT_ID, 'idof-1')).resolves.toEqual({ deleted: true })
    expect(redirect).not.toHaveBeenCalled()
    expect(notifyAfterIDOFWrite).toHaveBeenCalledTimes(1)
    expect(revalidatePath).toHaveBeenCalledWith(`/dashboard/admin/clients/detachments/${DETACHMENT_ID}`)
  })

  it('returns { deleted: false } on the augmentation-owned early return', async () => {
    const { client } = makeSupabaseStub({ idofRow: { augmentation_report_id: 'report-1' } })
    createClient.mockResolvedValue(client)
    await expect(deleteIdof(DETACHMENT_ID, 'idof-1')).resolves.toEqual({ deleted: false })
    expect(notifyAfterIDOFWrite).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('still throws the gate error as-is when denied', async () => {
    requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await expect(deleteIdof(DETACHMENT_ID, 'idof-1')).rejects.toThrow('Read-only access for your classification')
  })

  // A resolved (not thrown) supabase-js delete error — the old code never
  // read `.error` at all, so a failed delete still returned { deleted: true }
  // and fired the "IDOF deleted" side effects for a row that was never touched.
  it('rejects on a resolved DB delete error and runs no notify/revalidate side effects', async () => {
    const { client } = makeSupabaseStub({ idofRow: { augmentation_report_id: null }, deleteError: { message: 'delete failed' } })
    createClient.mockResolvedValue(client)
    await expect(deleteIdof(DETACHMENT_ID, 'idof-1')).rejects.toThrow('delete failed')
    expect(notifyAfterIDOFWrite).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  // count 0 = the DELETE matched nothing (already gone, or RLS silently
  // filtered it) — the old code always reported { deleted: true } here too.
  it('returns { deleted: false } when the delete matches zero rows, and runs no side effects', async () => {
    const { client } = makeSupabaseStub({ idofRow: { augmentation_report_id: null }, deleteCount: 0 })
    createClient.mockResolvedValue(client)
    await expect(deleteIdof(DETACHMENT_ID, 'idof-1')).resolves.toEqual({ deleted: false })
    expect(notifyAfterIDOFWrite).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

// unflagIdof is a Promise<void> thrower and its client toasts "flag cleared" when it resolves, so a
// resolved (not thrown) supabase-js update error must REJECT — it used to be ignored, leaving the flag set.
describe('unflagIdof — surfaces a failed update instead of resolving', () => {
  it('resolves, writes a null flag reason, and revalidates the detachment page on success', async () => {
    const { client, writes } = makeSupabaseStub()
    createClient.mockResolvedValue(client)
    await expect(unflagIdof(DETACHMENT_ID, 'idof-1')).resolves.toBeUndefined()
    expect(writes).toEqual([{ table: 'idof_entries', op: 'update', payload: { flag_missing_data_reason: null } }])
    expect(revalidatePath).toHaveBeenCalledWith(`/dashboard/admin/clients/detachments/${DETACHMENT_ID}`)
  })

  it('REJECTS with a short actionable message on a resolved DB error, and does not revalidate', async () => {
    const { client } = makeSupabaseStub({ updateError: { message: 'permission denied for table idof_entries' } })
    createClient.mockResolvedValue(client)
    await expect(unflagIdof(DETACHMENT_ID, 'idof-1')).rejects.toThrow(/Could not clear the missing-data flag/)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('logs the real database error server-side before throwing the short message', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { client } = makeSupabaseStub({ updateError: { message: 'permission denied for table idof_entries' } })
      createClient.mockResolvedValue(client)
      await expect(unflagIdof(DETACHMENT_ID, 'idof-1')).rejects.toThrow(/Could not clear the missing-data flag/)
      expect(consoleError).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(consoleError.mock.calls[0])).toContain('permission denied for table idof_entries')
    } finally {
      consoleError.mockRestore()
    }
  })

  it('does not leak the raw database error text to the user', async () => {
    const { client } = makeSupabaseStub({ updateError: { message: 'permission denied for table idof_entries' } })
    createClient.mockResolvedValue(client)
    const err = await unflagIdof(DETACHMENT_ID, 'idof-1').then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).not.toMatch(/permission denied/)
  })

  it('a gate denial throws before touching the table', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    const { client, writes } = makeSupabaseStub()
    createClient.mockResolvedValue(client)
    await expect(unflagIdof(DETACHMENT_ID, 'idof-1')).rejects.toThrow('Read-only access for your classification')
    expect(writes).toEqual([])
  })
})

// The dated hours change (Set IDOF button, its Undo, and the row menu) writes only through two service-role RPCs.
const LINE = { id: 'idof-1', hours: 8, start_date: '2026-01-01', end_date: null }
// Microseconds on purpose: a Date round trip would drop them and every Undo would be refused as stale.
const CHANGED_AT = '2026-09-25 03:04:05.123456+00'

function hoursStub(result: Record<string, unknown>) {
  const rpc = vi.fn(async (_name: string, _args: Record<string, unknown>) => ({ data: result, error: null }))
  const writes: { table: string; payload: unknown }[] = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const chain = (table: string): any => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const q: any = {
      select: () => q, in: () => q, eq: () => q,
      maybeSingle: async () => ({ data: { name: 'Test Site' }, error: null }),
      update: (payload: unknown) => { writes.push({ table, payload }); return q },
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
        Promise.resolve({ data: [{ id: 'idof-1', hours_per_day: 12, idof_number: 'N1' }], error: null }).then(res, rej),
    }
    return q
  }
  createClient.mockResolvedValue({ from: chain })
  adminRef.current = { rpc }
  return { rpc, writes }
}
const CHANGED = { outcome: 'changed', changed_at: CHANGED_AT, lines: [
  { id: 'idof-1', new_id: 'idof-2', old_hours: 8, changed: true },
  { id: 'idof-3', new_id: null, old_hours: 12, changed: false },
] }

describe('matchIdofHours — the new hours start on a date', () => {
  const input = { detachmentId: DETACHMENT_ID, shift: 'ds' as const, lines: [LINE], fromDate: '2026-09-01', newHours: 12 }

  it('sends the shown lines and the date, keeps the old hours before it, and audits each changed line with both ids', async () => {
    const { rpc, writes } = hoursStub(CHANGED)
    await expect(matchIdofHours({ ...input, reason: 'why' })).resolves.toEqual({
      ok: true, undo: { changedAt: CHANGED_AT, lines: [{ id: 'idof-1', new_id: 'idof-2', old_hours: 8 }] },
    })
    expect(rpc).toHaveBeenCalledWith('change_idof_hours_from', {
      p_detachment_id: DETACHMENT_ID, p_lines: [LINE], p_from: '2026-09-01', p_before: null, p_after: 12, p_actor: 'admin-1',
    })
    // The only direct table write left is the reconciliation stamp: never the IDOF line itself.
    expect(writes).toEqual([{ table: 'detachments', payload: expect.objectContaining({ drift_reconciled_by: 'admin-1' }) }])
    await vi.waitFor(() => expect(logAuditEvent).toHaveBeenCalledTimes(1))
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'hours_match', resourceId: 'idof-1',
      metadata: expect.objectContaining({ from_date: '2026-09-01', idof_id: 'idof-1', new_idof_id: 'idof-2', from: 8, to: 12, reason: 'why' }),
    }))
    expect(notifyAccountingAfterIdofWrite).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/reports/securityassistant/mcdonalds/manpower')
    expect(revalidatePath).toHaveBeenCalledWith(`/dashboard/admin/clients/detachments/${DETACHMENT_ID}`)
  })

  it('{ revalidate: false }: still changes and notifies, revalidates nothing', async () => {
    const { rpc } = hoursStub(CHANGED)
    await matchIdofHours({ ...input, revalidate: false })
    expect(rpc).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(notifyAfterIDOFWrite).toHaveBeenCalledTimes(1))
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('refuses a date after today on the server: the button settles a difference that exists today', async () => {
    const { rpc } = hoursStub(CHANGED)
    await expect(matchIdofHours({ ...input, fromDate: '2999-01-01' })).resolves.toEqual({ error: 'The new hours cannot start after today.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a refusal says what to do, and writes no stamp and no audit entry', async () => {
    const { writes } = hoursStub({ outcome: 'decrease_line', line_id: 'idof-1' })
    await expect(matchIdofHours(input)).resolves.toEqual({ error: expect.stringContaining('paired with a decrease line') })
    expect(writes).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('restoreIdofHours — undo of a dated change', () => {
  const undo = { changedAt: CHANGED_AT, lines: [{ id: 'idof-1', new_id: 'idof-2', old_hours: 8 }] }
  const input = { detachmentId: DETACHMENT_ID, shift: 'ds' as const, undo }

  it('hands the changed lines and the exact changed_at to the undo, then clears the stamp', async () => {
    const { rpc, writes } = hoursStub({ outcome: 'undone' })
    await expect(restoreIdofHours(input)).resolves.toEqual({ ok: true })
    expect(rpc).toHaveBeenCalledWith('undo_idof_hours_change', {
      p_detachment_id: DETACHMENT_ID, p_lines: undo.lines, p_changed_at: CHANGED_AT,
    })
    expect(writes).toEqual([{ table: 'detachments', payload: { drift_reconciled_at: null, drift_reconciled_by: null } }])
    expect(revalidatePath).toHaveBeenCalledWith(`/dashboard/admin/clients/detachments/${DETACHMENT_ID}`)
  })

  it('hours outside 0 to 24 in the returned undo data never reach the database', async () => {
    const { rpc } = hoursStub({ outcome: 'undone' })
    const bad = { ...undo, lines: [{ id: 'idof-1', new_id: 'idof-2', old_hours: 0 }] }
    await expect(restoreIdofHours({ ...input, undo: bad })).resolves.toEqual({ error: 'Invalid prior hours value.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a refused undo reports it and keeps the stamp, with no audit entry', async () => {
    const { writes } = hoursStub({ outcome: 'stale', line_id: 'idof-1' })
    await expect(restoreIdofHours({ ...input, revalidate: false })).resolves.toEqual({ error: expect.stringContaining('Nothing was undone') })
    expect(writes).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('changeIdofHoursFromDate — the row menu', () => {
  const input = { detachmentId: DETACHMENT_ID, line: LINE, fromDate: '2999-01-01', hoursBefore: 10, hoursAfter: 12, tellAccounting: true }

  it('sends both hours (a future date is allowed), stamps no drift reconciliation, and tells Accounting only when ticked', async () => {
    const { rpc, writes } = hoursStub({ ...CHANGED, lines: [{ ...CHANGED.lines[0], old_hours: 10 }, CHANGED.lines[1]] })
    await expect(changeIdofHoursFromDate(input)).resolves.toEqual({ ok: true })
    expect(rpc).toHaveBeenCalledWith('change_idof_hours_from', expect.objectContaining({ p_from: '2999-01-01', p_before: 10, p_after: 12 }))
    expect(writes).toEqual([])
    await vi.waitFor(() => expect(notifyAccountingAfterIdofWrite).toHaveBeenCalledTimes(1))
    expect(notifyAccountingAfterIdofWrite).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ idofId: 'idof-2', op: 'update' }))

    notifyAccountingAfterIdofWrite.mockClear()
    logAuditEvent.mockClear()
    await changeIdofHoursFromDate({ ...input, tellAccounting: false })
    await vi.waitFor(() => expect(logAuditEvent).toHaveBeenCalledTimes(1))
    expect(notifyAccountingAfterIdofWrite).not.toHaveBeenCalled()
  })

  it('tells Accounting about the part whose hours changed: the old line, the copy, or each of the two', async () => {
    const told = async (hoursBefore: number, hoursAfter: number) => {
      vi.clearAllMocks()
      hoursStub(CHANGED) // the line had 8 h
      await changeIdofHoursFromDate({ ...input, hoursBefore, hoursAfter })
      await vi.waitFor(() => expect(notifyAccountingAfterIdofWrite).toHaveBeenCalled())
      return notifyAccountingAfterIdofWrite.mock.calls.map(([, args]) => (args as { idofId: string }).idofId)
    }
    expect(await told(10, 8)).toEqual(['idof-1'])
    expect(await told(8, 10)).toEqual(['idof-2'])
    expect(await told(10, 12)).toEqual(['idof-1', 'idof-2'])
  })

  it('a refusal returns its sentence, with no audit entry and no notice', async () => {
    hoursStub({ outcome: 'after_end', line_id: 'idof-1' })
    await expect(changeIdofHoursFromDate(input)).resolves.toEqual({ error: expect.stringContaining('on or before its end date') })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(notifyAccountingAfterIdofWrite).not.toHaveBeenCalled()
  })
})
