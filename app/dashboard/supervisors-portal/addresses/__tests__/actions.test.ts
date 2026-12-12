import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ access: vi.fn(), rpc: vi.fn(), revalidatePath: vi.fn(), notify: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: h.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: h.access }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: h.rpc }) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'slow down' }) }))
vi.mock('@/lib/accessibility/address-check/notify', () => ({ notifyHrFlagOpened: h.notify }))

import { confirmAddress, flagAddress, unflagAddress } from '../actions'
import { MESSAGES, flagEffectText, flagSavedText } from '../messages'

const CHECK = '22222222-2222-4222-8222-222222222222'
const CASE = '33333333-3333-4333-8333-333333333333'

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.access.mockResolvedValue({ userId: 'sup-user', isAdmin: false })
  h.rpc.mockResolvedValue({ data: { ok: true, code: 'ok', case_id: CASE, restore_outcome: 'restored' }, error: null })
  h.notify.mockResolvedValue(true)
})

// The supervisor actions are the ONLY writers of a guard's address from the portal. The database decides who may act (preview, scope, eligibility); these tests
// pin what the action sends it and what the supervisor reads back.
describe('supervisor address actions', () => {
  it('admin_preview_cannot_act: an admin previewing a supervisor acts as THEMSELVES, and the preview refusal reads as a sentence, never the code', async () => {
    // Failure caught: the action passing the previewed supervisor's id as the actor (an admin deciding in a supervisor's name), or showing "preview_only".
    h.access.mockResolvedValue({ userId: 'admin-user', isAdmin: true })
    h.rpc.mockResolvedValue({ data: { ok: false, code: 'preview_only' }, error: null })
    expect(await confirmAddress({ checkId: CHECK, version: 0, how: 'knows_area' })).toEqual({ error: MESSAGES.preview_only })
    expect(h.rpc.mock.calls[0][1].p_actor_user_id).toBe('admin-user')
    expect(MESSAGES.preview_only).toBe('Preview only')
    expect(h.revalidatePath).not.toHaveBeenCalled()
  })

  it('maps_not_in_scope: a guard transferred away since the page loaded reads as the plain sentence, and HR is not told about a flag that never happened', async () => {
    h.rpc.mockResolvedValue({ data: { ok: false, code: 'not_in_scope' }, error: null })
    expect(await flagAddress({ checkId: CHECK, version: 1, reason: 'looks_fake', how: 'interviewed' })).toEqual({ error: 'This guard is no longer in your detachments.' })
    expect(await confirmAddress({ checkId: CHECK, version: 1, how: 'knows_area' })).toEqual({ error: 'This guard is no longer in your detachments.' })
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('flag_requires_reason_and_how: a flag without a reason or without how-checked (or with the HR-only value) never reaches the database', async () => {
    // Failure caught: an unreasoned flag reverting a guard's address (the reason is what HR and the guard are shown).
    const base = { checkId: CHECK, version: 0, reason: 'looks_fake' as const, how: 'knows_area' as const }
    expect(await flagAddress({ ...base, reason: undefined as never })).toHaveProperty('error')
    expect(await flagAddress({ ...base, how: undefined as never })).toHaveProperty('error')
    expect(await flagAddress({ ...base, how: 'hr' as never })).toHaveProperty('error')
    expect(await flagAddress({ ...base, reason: 'because' as never })).toHaveProperty('error')
    expect(await confirmAddress({ checkId: CHECK, version: 0, how: undefined as never })).toHaveProperty('error')
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('unflag_sends_case_id: the withdraw is bound to the case AND the check version it was loaded with', async () => {
    // Failure caught: a stale withdraw closing a LATER case (the SQL refuses it only when the case id is sent).
    expect(await unflagAddress({ caseId: CASE, version: 4, how: 'interviewed' })).toEqual({ ok: true })
    expect(h.rpc.mock.calls[0][0]).toBe('accessibility_address_unflag')
    expect(h.rpc.mock.calls[0][1]).toEqual({ p_case_id: CASE, p_expected_version: 4, p_actor_user_id: 'sup-user', p_how: 'interviewed' })
    expect(h.notify).not.toHaveBeenCalled()
  })

  it('flag_ok_calls_hr_notify_once: a saved flag tells HR once; a refused one tells nobody, and a failed notice never undoes the flag', async () => {
    expect(await flagAddress({ checkId: CHECK, version: 2, reason: 'wrong_address', how: 'knows_area', note: '  seen it  ' })).toEqual({ ok: true, restoreOutcome: 'restored' })
    expect(h.rpc.mock.calls[0][0]).toBe('accessibility_address_flag')
    expect(h.rpc.mock.calls[0][1]).toEqual({ p_check_id: CHECK, p_expected_version: 2, p_actor_user_id: 'sup-user', p_reason: 'wrong_address', p_how: 'knows_area', p_note: 'seen it' })
    expect(h.notify).toHaveBeenCalledTimes(1)
    expect(h.notify).toHaveBeenCalledWith({ caseId: CASE, checkId: CHECK })
    // notifyHrFlagOpened never throws, but even a false answer leaves the saved flag a success
    h.notify.mockResolvedValue(false)
    expect(await flagAddress({ checkId: CHECK, version: 3, reason: 'other', how: 'knows_area' })).toEqual({ ok: true, restoreOutcome: 'restored' })
  })

  it('maps the remaining refusals to sentences, and a busy write to the busy sentence', async () => {
    for (const code of ['not_newest', 'case_open', 'stale_case', 'stale_decision', 'not_live']) {
      h.rpc.mockResolvedValueOnce({ data: { ok: false, code }, error: null })
      const r = await confirmAddress({ checkId: CHECK, version: 0, how: 'knows_area' })
      expect(r).toEqual({ error: MESSAGES[code] })
      expect(MESSAGES[code]).not.toContain(code)
    }
    expect(MESSAGES.stale_case).toBe('This flag was already changed. Refresh.')
    h.rpc.mockResolvedValueOnce({ data: null, error: { code: '55P03', message: 'lock timeout' } })
    expect(await confirmAddress({ checkId: CHECK, version: 0, how: 'knows_area' })).toEqual({ error: 'The guard list is being updated. Please try again in a minute.' })
  })

  it('a caller without the supervisor or admin role gets a sentence and no database call', async () => {
    h.access.mockRejectedValue(new Error('Forbidden: supervisor or admin role required'))
    expect(await confirmAddress({ checkId: CHECK, version: 0, how: 'knows_area' })).toHaveProperty('error')
    expect(h.rpc).not.toHaveBeenCalled()
  })
})

// Failure caught: the flag card promising "the earlier address goes back" when the database restores nothing (a no-change update, or an address that changed since), so a
// supervisor flags believing a different address is now on file than the one that is.
describe('what the flag says it will do, and what it did', () => {
  const A = { street: '1 Old St', barangay: 'Uno', city: 'Cebu City' }
  const B = { street: '9 New St', barangay: 'Dos', city: 'Cebu City' }
  const none = { street: null, barangay: null, city: null }

  it('promises the restore address (not the "changed from" one) only when the flag will really put it back', () => {
    expect(flagEffectText({ restore: A, sent: B, current: B })).toContain('1 Old St, Uno, Cebu City')
    expect(flagEffectText({ restore: A, sent: B, current: B })).toContain('back at once')
  })

  it('says nothing will be put back for a no-change update (disputed) and when the address changed since', () => {
    for (const t of [flagEffectText({ restore: B, sent: B, current: B }), flagEffectText({ restore: none, sent: B, current: B }), flagEffectText({ restore: A, sent: B, current: { ...B, street: '3 Third St' } })]) {
      expect(t).not.toContain('back at once')
      expect(t).toContain('will not change')
    }
  })

  it('the success toast follows the outcome the database returned', () => {
    expect(flagSavedText('restored')).toContain('back on file')
    expect(flagSavedText('disputed')).toContain('no different earlier address')
    expect(flagSavedText('changed_since')).toContain('left as it is')
    expect(flagSavedText(undefined)).toBe('Saved.')
  })

  it('flagAddress hands back the outcome the database decided', async () => {
    h.rpc.mockResolvedValue({ data: { ok: true, code: 'ok', case_id: CASE, restore_outcome: 'disputed' }, error: null })
    expect(await flagAddress({ checkId: CHECK, version: 1, reason: 'other', how: 'knows_area' })).toEqual({ ok: true, restoreOutcome: 'disputed' })
  })
})
