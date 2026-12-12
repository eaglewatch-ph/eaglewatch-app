import { describe, it, expect, vi, beforeEach } from 'vitest'

const gate = vi.fn()
const active = vi.fn()
const rpc = vi.fn()
const range = vi.fn()
const audit = vi.fn()
const head = vi.fn()   // the journal row the undo action reads: option_list_changes.select('list_key, action')…maybeSingle()
const rate = vi.fn()   // @/lib/rate-limit/wrap gate()
const authUser = vi.fn()   // @/lib/auth getAuthUser()
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: (...a: unknown[]) => gate(...a) }))
vi.mock('./active', () => ({ isActiveAccount: () => active() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rate(...a),
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `slow down (${name})`, retryAfter: 5 }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({
  // rpc() is awaited directly for ensure/rename/delete/undo/recent-changes and
  // chained with .range() for the paged usage read: make one return value serve both.
  rpc: (...a: unknown[]) => Object.assign(Promise.resolve(rpc(...a)), { range }),
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: () => head() }) }) }),
}) }))
vi.mock('@/lib/auth', () => ({ getAuthUser: () => authUser() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (...a: unknown[]) => audit(...a), AUDIT_ACTIONS: { option_list: { create: 'c', rename: 'r', merge: 'm', delete: 'd', undo: 'u' } } }))

import { addOptionListValue, renameOptionListValue, deleteOptionListValue, fetchOptionList, undoOptionListChange, fetchOptionListChanges } from './actions'

const UNDO_REFUSED = 'That change can’t be undone from here — reload the page.'
const OK = { ok: true, access: {} }
const NO = { ok: false, error: 'Read-only access for your classification' }
// Keyed by the SECTION asked about, never by call order: the actions ask for every section at once (Promise.all).
const allow = (...sections: string[]) => gate.mockImplementation(async (section: string) => (sections.includes(section) ? OK : NO))

beforeEach(() => {
  gate.mockReset(); active.mockReset(); active.mockResolvedValue(true); rpc.mockReset(); range.mockReset(); audit.mockReset(); head.mockReset()
  rate.mockReset(); rate.mockResolvedValue({ allowed: true })
  authUser.mockReset(); authUser.mockResolvedValue({ id: 'u1' })
  vi.restoreAllMocks()
})

describe('option-list actions', () => {
  it('add passes when ANY add-section allows it', async () => {
    allow('human-resources')   // one of the three add-sections is enough
    rpc.mockReturnValueOnce({ data: [{ id: 'x', label: 'Cainta', created: true, via_alias: false }], error: null })
    const r = await addOptionListValue('city', '  Cainta ')
    expect(r).toEqual({ ok: true, option: { id: 'x', label: 'Cainta', count: 0 }, created: true, viaAlias: false })
    expect(rpc).toHaveBeenCalledWith('option_list_ensure', { p_list_key: 'city', p_label: 'Cainta', p_actor: 'u1' })
    expect(audit).toHaveBeenCalledOnce()
  })
  it('add of an old spelling returns the entry it was merged into, flagged viaAlias', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: [{ id: 'p', label: 'Parañaque', created: false, via_alias: true }], error: null })
    expect(await addOptionListValue('city', 'paranaque')).toEqual({ ok: true, option: { id: 'p', label: 'Parañaque', count: 0 }, created: false, viaAlias: true })
    expect(audit).not.toHaveBeenCalled()
  })
  it('rename needs ALL manage-sections', async () => {
    allow('clients', 'deployment')   // human-resources is the one that is missing
    const r = await renameOptionListValue('city', 'id1', 'Makati City')
    expect(r).toEqual({ ok: false, error: 'Read-only access for your classification' })
    expect(rpc).not.toHaveBeenCalled()
  })
  // Codex P1-2: an unlinked account keeps its admin roles and classifications
  // while profiles.status = 'pending'; middleware's cached verdict can still let it in.
  it.each([
    ['add', () => addOptionListValue('city', 'Cainta')],
    ['rename', () => renameOptionListValue('city', 'id1', 'Makati City')],
    ['delete', () => deleteOptionListValue('city', 'id1')],
    ['fetch', () => fetchOptionList('offense')],
    ['history', () => fetchOptionListChanges('city')],
  ])('%s refuses a pending account that still has every admin role', async (_name, call) => {
    gate.mockResolvedValue(OK)
    active.mockResolvedValue(false)
    expect(await call()).toEqual({ ok: false, error: 'Your account is not active.' })
    expect(rpc).not.toHaveBeenCalled()
  })
  // A pending account whose sections are ALSO denied: the section check runs first, so the caller sees the
  // section denial (not "account is not active"), and nothing is read, written or charged.
  it.each([
    ['add', () => addOptionListValue('city', 'Cainta')],
    ['rename', () => renameOptionListValue('city', 'id1', 'Makati City')],
    ['delete', () => deleteOptionListValue('city', 'id1')],
    ['fetch', () => fetchOptionList('offense')],
    ['history', () => fetchOptionListChanges('city')],
  ])('%s: a pending account with a denied section gets the section denial, and nothing is read, written or charged', async (_name, call) => {
    gate.mockResolvedValue(NO)
    active.mockResolvedValue(false)
    expect(await call()).toEqual({ ok: false, error: NO.error })
    expect(active).not.toHaveBeenCalled()
    expect(rate).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
    expect(range).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })
  it('rejects an unknown list key before any gate', async () => {
    const r = await deleteOptionListValue('planet' as never, 'id1')
    expect(r).toEqual({ ok: false, error: 'Unknown list.' })
    expect(gate).not.toHaveBeenCalled()
    expect(active).not.toHaveBeenCalled()
  })
  it('maps option_not_found to a refresh hint', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: null, error: { message: 'option_not_found' } })
    const r = await deleteOptionListValue('religion', 'gone')
    expect(r).toEqual({ ok: false, error: 'That entry was already changed or removed — reload the page.' })
  })
  it('rename and delete return the journal change id (null when nothing was journalled)', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: { merged: false, id: 'i', label: 'Makati City', from: 'Makati', counts: {}, affected: 3, change_id: 41 }, error: null })
    expect(await renameOptionListValue('city', 'i', 'Makati City')).toMatchObject({ ok: true, changeId: 41 })
    rpc.mockReturnValueOnce({ data: { merged: false, id: 'i', label: 'Makati', from: 'Makati', counts: {}, affected: 0, change_id: null }, error: null })
    expect(await renameOptionListValue('city', 'i', 'Makati')).toMatchObject({ ok: true, changeId: null })
    rpc.mockReturnValueOnce({ data: { deleted: true, usage: 0, label: 'Cainta', change_id: 42 }, error: null })
    expect(await deleteOptionListValue('city', 'c')).toEqual({ ok: true, deleted: true, changeId: 42 })
  })
  it('delete passes the actor and returns deleted:false with usage when blocked', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: { deleted: false, usage: 4, label: 'Paranaque' }, error: null })
    expect(await deleteOptionListValue('city', 'p')).toEqual({ ok: true, deleted: false, usage: 4 })
    expect(rpc).toHaveBeenCalledWith('option_list_delete', { p_list_key: 'city', p_id: 'p', p_actor: 'u1' })
  })
  it('maps option_label_reserved (another entry\'s old spelling) using the hint', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: null, error: { message: 'option_label_reserved', hint: 'Parañaque' } })
    const r = await renameOptionListValue('city', 'm', 'Paranaque')
    expect(r).toEqual({ ok: false, error: 'That name is an old spelling of “Parañaque”, so saved forms still use it. Merge into “Parañaque” instead, or choose another name.' })
  })
  it('a no-op rename (nothing journalled) writes no audit event; a real rename and a merge do', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: { merged: false, id: 'i', label: 'Makati', from: 'Makati', counts: {}, affected: 0, change_id: null }, error: null })
    await renameOptionListValue('city', 'i', 'Makati')
    expect(audit).not.toHaveBeenCalled()
    rpc.mockReturnValueOnce({ data: { merged: false, id: 'i', label: 'Makati City', from: 'Makati', counts: {}, affected: 3, change_id: 5 }, error: null })
    await renameOptionListValue('city', 'i', 'Makati City')
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit.mock.calls[0][0]).toMatchObject({ action: 'r', resourceId: 'i' })
    rpc.mockReturnValueOnce({ data: { merged: true, id: 'j', label: 'Parañaque', from: 'Paranaque', counts: {}, affected: 2, change_id: 6 }, error: null })
    await renameOptionListValue('city', 'i', 'Parañaque')
    expect(audit.mock.calls[1][0]).toMatchObject({ action: 'm', resourceId: 'j' })
  })
  it('maps a lock timeout (55P03) on any list write to the try-again copy', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: null, error: { message: 'canceling statement due to lock timeout', code: '55P03' } })
    expect(await renameOptionListValue('city', 'i', 'Makati City')).toEqual({ ok: false, error: 'Another change to this list is in progress — try again.' })
  })
  it('rename passes the actor', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: { merged: false, id: 'i', label: 'Makati City', from: 'Makati', counts: {}, affected: 3 }, error: null })
    await renameOptionListValue('city', 'i', 'Makati City')
    expect(rpc).toHaveBeenCalledWith('option_list_rename', { p_list_key: 'city', p_id: 'i', p_new_label: 'Makati City', p_actor: 'u1' })
  })
  // ── undo (rev 3.2) ──
  it('undo authorises on the journal row\'s OWN list: a uniform-type manager cannot undo a religion change', async () => {
    head.mockResolvedValue({ data: { list_key: 'religion', action: 'rename' }, error: null })
    gate.mockImplementation(async (section: string) => (section === 'clients' ? OK : NO))   // may edit clients (uniform_type), not human-resources
    expect(await undoOptionListChange(7)).toEqual({ ok: false, error: UNDO_REFUSED })
    expect(gate).toHaveBeenCalledWith('human-resources', expect.any(String))
    expect(rpc).not.toHaveBeenCalled()
  })
  it('undo of a city change needs ALL three manage-sections', async () => {
    head.mockResolvedValue({ data: { list_key: 'city', action: 'merge' }, error: null })
    allow('clients', 'human-resources')   // deployment is the one that is missing
    expect((await undoOptionListChange(7)).ok).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('undo refuses a pending account before reading anything', async () => {
    active.mockResolvedValue(false)
    expect(await undoOptionListChange(7)).toEqual({ ok: false, error: 'Your account is not active.' })
    expect(head).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('undo: a pending account with a denied section is told its account is not active (checked first), and nothing is read, gated, written or charged', async () => {
    gate.mockResolvedValue(NO)
    active.mockResolvedValue(false)
    expect(await undoOptionListChange(7)).toEqual({ ok: false, error: 'Your account is not active.' })
    expect(head).not.toHaveBeenCalled()
    expect(gate).not.toHaveBeenCalled()
    expect(rate).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })
  it('undo of a tag-label or store-type change is refused here (their pages own those gates)', async () => {
    head.mockResolvedValue({ data: { list_key: 'store_type', action: 'merge' }, error: null })
    expect(await undoOptionListChange(7)).toEqual({ ok: false, error: UNDO_REFUSED })
    expect(gate).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })
  it('undo of a missing change id says so without calling the RPC', async () => {
    head.mockResolvedValue({ data: null, error: null })
    expect(await undoOptionListChange(999)).toEqual({ ok: false, error: UNDO_REFUSED })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('undo answers "no such change", "not an option-list change" and "not allowed" with the SAME error (no id/kind probing)', async () => {
    head.mockResolvedValue({ data: null, error: null })
    const missing = await undoOptionListChange(999)
    head.mockResolvedValue({ data: { list_key: 'nct_label', action: 'rename' }, error: null })
    const wrongKind = await undoOptionListChange(7)
    head.mockResolvedValue({ data: { list_key: 'city', action: 'rename' }, error: null })
    gate.mockResolvedValue(NO)
    const denied = await undoOptionListChange(7)
    expect(missing).toEqual({ ok: false, error: UNDO_REFUSED })
    expect(wrongKind).toEqual(missing)
    expect(denied).toEqual(missing)
    expect(rpc).not.toHaveBeenCalled()
  })
  it('undo maps the outcome: per-table counts summed, skipped counted, ids passed through, audit logged', async () => {
    head.mockResolvedValue({ data: { list_key: 'city', action: 'rename' }, error: null })
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: {
      restored: { detachments: 2, employees: 1 }, restored_ids: { detachments: ['d1', 'd3'], employees: ['e1'] },
      skipped: [{ table: 'detachments', id: 'd2' }], list_key: 'city', action: 'rename',
      option_id: 'o', source_id: null, from_label: 'Makati', to_label: 'Makati City' }, error: null })
    expect(await undoOptionListChange(7)).toEqual({ ok: true, action: 'rename', fromLabel: 'Makati', toLabel: 'Makati City',
      optionId: 'o', sourceId: null, restored: 3, skipped: 1, restoredIds: { detachments: ['d1', 'd3'], employees: ['e1'] } })
    expect(rpc).toHaveBeenCalledWith('option_list_undo', { p_change_id: 7, p_actor: 'u1' })
    expect(audit).toHaveBeenCalledOnce()
  })
  it.each([
    [{ message: 'option_change_already_undone' }, 'That change was already undone.'],
    [{ message: 'option_undo_blocked', hint: '12' }, 'A newer change (#12) to this entry must be undone first.'],
    [{ message: 'option_undo_conflict', hint: 'The old spelling “cainta” now belongs to another entry.' }, 'Can’t undo: The old spelling “cainta” now belongs to another entry.'],
    [{ message: 'option_undo_unsupported' }, 'This kind of change can’t be undone.'],
    [{ message: 'option_change_not_found' }, 'That change no longer exists — reload the page.'],
    [{ message: 'canceling statement due to lock timeout', code: '55P03' }, 'Another change to this list is in progress — try again.'],
  ])('undo maps %j', async (error, message) => {
    head.mockResolvedValue({ data: { list_key: 'city', action: 'rename' }, error: null })
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: null, error })
    expect(await undoOptionListChange(7)).toEqual({ ok: false, error: message })
  })
  it('history needs the manage gate and maps rows', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: [{ id: 9, action: 'merge', option_id: 'o', source_id: 's', from_label: 'Paranaque',
      to_label: 'Parañaque', actor_name: 'Test Admin', total_affected: '4', created_at: '2026-10-05T01:00:00Z',
      undone_at: null, undone_by_name: null, undo_of: null, blocked_by: '11' }], error: null })
    expect(await fetchOptionListChanges('city')).toEqual({ ok: true, changes: [{ id: 9, action: 'merge', fromLabel: 'Paranaque',
      toLabel: 'Parañaque', actorName: 'Test Admin', totalAffected: 4, createdAt: '2026-10-05T01:00:00Z',
      undoneAt: null, undoneByName: null, undoOf: null, blockedBy: 11 }] })
    expect(rpc).toHaveBeenCalledWith('option_list_recent_changes', { p_list_key: 'city', p_limit: 20 })
    gate.mockReset(); allow('clients', 'deployment')   // human-resources is the one that is missing
    expect((await fetchOptionListChanges('city')).ok).toBe(false)
  })
  it('fetch pages past the 1000-row cap', async () => {
    gate.mockResolvedValue(OK)
    const page1 = Array.from({ length: 1000 }, (_, i) => ({ id: `a${i}`, label: `L${i}`, usage: 1 }))
    const page2 = [{ id: 'b', label: 'Last', usage: '2' }]
    range.mockResolvedValueOnce({ data: page1, error: null }).mockResolvedValueOnce({ data: page2, error: null })
    const r = await fetchOptionList('offense')
    expect(r.ok && r.options.length).toBe(1001)
    expect(r.ok && r.options[1000]).toEqual({ id: 'b', label: 'Last', count: 2 })
  })

  // ── audit payloads (T-7): what the trail records, not just that something was logged ──
  it('add logs option_list.create with the new row id, the list and the saved label', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: [{ id: 'new-1', label: 'Cainta', created: true, via_alias: false }], error: null })
    await addOptionListValue('city', ' Cainta ')
    expect(audit).toHaveBeenCalledWith({ action: 'c', resourceType: 'option_list_value', resourceId: 'new-1', metadata: { list: 'city', label: 'Cainta' } })
  })
  it('rename and merge log from/to, the source id, the per-table counts and the affected total', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: { merged: false, id: 'i', label: 'Makati City', from: 'Makati', counts: { detachments: 2, employees: 1 }, affected: '3', change_id: 5 }, error: null })
    await renameOptionListValue('city', 'i', 'Makati City')
    expect(audit).toHaveBeenLastCalledWith({ action: 'r', resourceType: 'option_list_value', resourceId: 'i',
      metadata: { list: 'city', from: 'Makati', to: 'Makati City', source_id: 'i', counts: { detachments: 2, employees: 1 }, affected: 3 } })
    rpc.mockReturnValueOnce({ data: { merged: true, id: 'j', label: 'Parañaque', from: 'Paranaque', counts: { employees: 2 }, affected: 2, change_id: 6 }, error: null })
    await renameOptionListValue('city', 'src', 'Parañaque')
    expect(audit).toHaveBeenLastCalledWith({ action: 'm', resourceType: 'option_list_value', resourceId: 'j',
      metadata: { list: 'city', from: 'Paranaque', to: 'Parañaque', source_id: 'src', counts: { employees: 2 }, affected: 2 } })
  })
  it('delete logs the deleted id and label; a blocked delete (still in use) logs nothing', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: { deleted: true, usage: 0, label: 'Cainta', change_id: 42 }, error: null })
    await deleteOptionListValue('city', 'c1')
    expect(audit).toHaveBeenCalledWith({ action: 'd', resourceType: 'option_list_value', resourceId: 'c1', metadata: { list: 'city', label: 'Cainta' } })
    audit.mockClear()
    rpc.mockReturnValueOnce({ data: { deleted: false, usage: 4, label: 'Paranaque', change_id: null }, error: null })
    await deleteOptionListValue('city', 'p1')
    expect(audit).not.toHaveBeenCalled()
  })
  it('delete of an id that no longer exists answers with the reload hint and writes NO audit row (T-30)', async () => {
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: null, error: { message: 'option_not_found', code: 'P0002' } })
    expect(await deleteOptionListValue('city', 'gone')).toEqual({ ok: false, error: 'That entry was already changed or removed — reload the page.' })
    expect(audit).not.toHaveBeenCalled()
  })
  it('undo logs the journal id, the list and what was restored', async () => {
    head.mockResolvedValue({ data: { list_key: 'city', action: 'merge' }, error: null })
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: { restored: { detachments: 2 }, restored_ids: { detachments: ['d1', 'd2'] }, skipped: [{ id: 'd3' }], action: 'merge',
      option_id: 'o', source_id: 's', from_label: 'Paranaque', to_label: 'Parañaque' }, error: null })
    await undoOptionListChange(7)
    expect(audit).toHaveBeenCalledWith({ action: 'u', resourceType: 'option_list_change', resourceId: '7',
      metadata: { list: 'city', undone: 'merge', from: 'Paranaque', to: 'Parañaque', restored: 2, skipped: 1 } })
  })
  it('a failed undo logs nothing', async () => {
    head.mockResolvedValue({ data: { list_key: 'city', action: 'rename' }, error: null })
    gate.mockResolvedValue(OK)
    rpc.mockReturnValueOnce({ data: null, error: { message: 'option_change_already_undone' } })
    await undoOptionListChange(7)
    expect(audit).not.toHaveBeenCalled()
  })

  // ── T-6: the charge path needs a signed-in user ──
  it('a write with no signed-in user is refused before the rate limit and the RPC', async () => {
    gate.mockResolvedValue(OK)
    authUser.mockResolvedValue(null)
    expect(await renameOptionListValue('city', 'i', 'Makati City')).toEqual({ ok: false, error: 'Not authenticated' })
    expect(await addOptionListValue('city', 'Cainta')).toEqual({ ok: false, error: 'Not authenticated' })
    expect(rate).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
  })

  // ── T-9: raw database text never reaches the user; the raw error is logged ──
  it('an unmapped RPC error on add/rename/delete shows generic retry copy and logs the raw error', async () => {
    gate.mockResolvedValue(OK)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const raw = { message: 'deadlock detected\nDETAIL: Process 123 waits for ShareLock on relation 16385', code: '40P01' }
    const generic = { ok: false, error: 'Couldn’t save the list change — try again.' }
    rpc.mockReturnValueOnce({ data: null, error: raw })
    expect(await addOptionListValue('city', 'Cainta')).toEqual(generic)
    rpc.mockReturnValueOnce({ data: null, error: raw })
    expect(await renameOptionListValue('city', 'i', 'Makati City')).toEqual(generic)
    rpc.mockReturnValueOnce({ data: null, error: raw })
    expect(await deleteOptionListValue('city', 'i')).toEqual(generic)
    expect(spy).toHaveBeenCalledTimes(3)
    expect(spy).toHaveBeenCalledWith(expect.any(String), raw)   // the raw error is kept for the logs
  })
  it('an unmapped RPC error on undo shows generic retry copy and logs the raw error', async () => {
    head.mockResolvedValue({ data: { list_key: 'city', action: 'rename' }, error: null })
    gate.mockResolvedValue(OK)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const raw = { message: 'relation "option_list_changes" does not exist', code: '42P01' }
    rpc.mockReturnValueOnce({ data: null, error: raw })
    expect(await undoOptionListChange(7)).toEqual({ ok: false, error: 'Couldn’t undo — try again.' })
    expect(spy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ changeId: 7, code: expect.any(String), error: raw }))
  })
  it('an undo error with no message at all still maps to the generic retry copy, without throwing', async () => {
    head.mockResolvedValue({ data: { list_key: 'city', action: 'rename' }, error: null })
    gate.mockResolvedValue(OK)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const raw = { code: 'XX000' }
    rpc.mockReturnValueOnce({ data: null, error: raw })
    expect(await undoOptionListChange(7)).toEqual({ ok: false, error: 'Couldn’t undo — try again.' })
    expect(spy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ changeId: 7, code: expect.any(String), error: raw }))
  })
  it('a failed list or history read shows generic copy, not the internal RPC text', async () => {
    gate.mockResolvedValue(OK)
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    range.mockResolvedValueOnce({ data: null, error: { message: 'permission denied for function option_list_usage' } })
    expect(await fetchOptionList('offense')).toEqual({ ok: false, error: 'Couldn’t load the list — try again.' })
    rpc.mockReturnValueOnce({ data: null, error: { message: 'permission denied for function option_list_recent_changes' } })
    expect(await fetchOptionListChanges('city')).toEqual({ ok: false, error: 'Couldn’t load the recent changes — try again.' })
    expect(spy).toHaveBeenCalledWith(
      '[option-lists] fetchOptionList failed',
      expect.objectContaining({ listKey: 'offense', error: expect.objectContaining({ message: expect.stringContaining('option_list_usage') }) }),
    )
  })

  // ── T-10: a transient journal-read failure is not "no such change" ──
  it('undo: a failed journal read says to retry; a genuinely missing change keeps the generic refusal', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    head.mockResolvedValue({ data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })
    expect(await undoOptionListChange(7)).toEqual({ ok: false, error: 'Couldn’t check that change — try again.' })
    expect(spy).toHaveBeenCalled()
    expect(gate).not.toHaveBeenCalled()
    expect(rpc).not.toHaveBeenCalled()
    head.mockResolvedValue({ data: null, error: null })
    expect(await undoOptionListChange(7)).toEqual({ ok: false, error: UNDO_REFUSED })
  })

  // readChangeHead's invalid-id arm: a non-positive or non-integer id is "missing" without touching the database.
  it.each([[NaN], [0], [-3], [1.5], [Infinity], [Number.MAX_SAFE_INTEGER + 1]])(
    'undo of the invalid id %s gets the generic refusal without reading the journal, gating or calling the RPC',
    async (id) => {
      expect(await undoOptionListChange(id)).toEqual({ ok: false, error: UNDO_REFUSED })
      expect(head).not.toHaveBeenCalled()
      expect(gate).not.toHaveBeenCalled()
      expect(rpc).not.toHaveBeenCalled()
    },
  )

  // ── rate limit (ruling R3): WRITE actions are charged after the auth gate ──
  it.each([
    ['add', () => addOptionListValue('city', 'Cainta')],
    ['rename', () => renameOptionListValue('city', 'id1', 'Makati City')],
    ['delete', () => deleteOptionListValue('city', 'id1')],
    ['undo', () => undoOptionListChange(7)],
  ])('%s is charged against the per-user rate limit and stops when it is exceeded', async (_name, call) => {
    head.mockResolvedValue({ data: { list_key: 'city', action: 'rename' }, error: null })
    gate.mockResolvedValue(OK)
    rate.mockResolvedValue({ allowed: false, retryAfter: 5 })
    expect(await call()).toEqual({ ok: false, error: 'slow down (default_server_action)' })
    expect(rate).toHaveBeenCalledWith('default_server_action', 'user:u1', { userId: 'u1' })
    expect(rpc).not.toHaveBeenCalled()
  })
  it('a caller refused by the auth gate is not charged', async () => {
    gate.mockResolvedValue(NO)
    await renameOptionListValue('city', 'id1', 'Makati City')
    expect(rate).not.toHaveBeenCalled()
  })
  it('read actions are not charged', async () => {
    gate.mockResolvedValue(OK)
    range.mockResolvedValueOnce({ data: [], error: null })
    rpc.mockReturnValueOnce({ data: [], error: null })
    await fetchOptionList('offense')
    await fetchOptionListChanges('city')
    expect(rate).not.toHaveBeenCalled()
  })
})
