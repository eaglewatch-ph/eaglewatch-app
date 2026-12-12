// F6 PR 2, Task 10: the guard's address notice and the locked address while HR has an open case. Failures caught: the supervisor's private note reaching the guard;
// a stale or locked form changing the address HR is reviewing; a guard blocked, or silently left with a wrong address, when the case closes between page and submit.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { DEFAULT_FORM_SETTINGS } from '@/lib/accessibility/form-settings'

const rpc = vi.fn()
const ownCaseRpc = vi.fn()
const reportRead = vi.fn()
let stored: Record<string, string | null> = {}

vi.mock('server-only', () => ({}))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`NEXT_REDIRECT:${to}`) } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/safe-redirect', () => ({ sanitizeNextPath: () => null, withQueryParam: (p: string) => p }))
vi.mock('@/lib/accessibility/form-settings-server', () => ({ loadAccessibilityFormSettings: async () => ({ settings: DEFAULT_FORM_SETTINGS }) }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: async () => stored }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: (...a: unknown[]) => ownCaseRpc(...a),
    // the filed report read by the id the filing RPC returned: from('accessibility_reports').select(..).eq('id', id).maybeSingle()
    from: (t: string) => ({ select: () => ({ eq: (c: string, v: string) => ({ maybeSingle: () => reportRead(t, c, v) }) }) }),
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'e1', user_id: 'u1', linked_user_ids: [] }, error: null }) }) }) }),
    rpc: (...a: unknown[]) => rpc(...a),
  }),
}))
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(), renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(), undoOptionListChange: vi.fn(), fetchOptionListChanges: vi.fn(), fetchOptionList: vi.fn(),
}))

import { submitAccessibilityReport } from '../actions'
import AccessibilityFormView from '../AccessibilityFormView'
import { CASE_OPEN_RELOAD, SENT_CASE_OPEN_RELOAD, SENT_CHECK_RELOAD } from '@/lib/accessibility/address-check/own-case-text'
import { loadOwnOpenCase, type OwnOpenCase } from '@/lib/accessibility/address-check/guard-case'

afterEach(cleanup)

const ROW = {
  opened_at: '2027-01-22T02:00:00Z', submitted_at: '2027-01-20T15:30:00Z', flag_reason: 'looks_fake', restore_outcome: 'restored',
  street: '12 Old St', barangay: 'Brgy One', city: 'Cebu City',
}
const CASE: OwnOpenCase = {
  flaggedOn: ROW.opened_at, submittedOn: ROW.submitted_at, reasonLabel: 'Looks fake', outcome: 'restored',
  addressOnFile: { street: '12 Old St', barangay: 'Brgy One', city: 'Cebu City' },
}
const employee = {
  id: 'e1', full_name: 'Test Guard', guard_code: 'G-1', contact_number: '09170000000', civil_status: 'single', street: '12 Old St', barangay: 'Brgy One', city: 'Cebu City',
  mode_of_transportation: 'Jeep', travel_time_to_detachment: '30 mins', travel_time_home: '30 mins', children_visit_frequency: null, spouse_visit_frequency: null,
}
const FULL: Record<string, string> = {
  contact_number: '09170000000', civil_status: 'single', address_line_1: '99 Fake St', address_line_2: 'Brgy Fake', city: 'Makati',
  mode_of_transportation: 'Jeep', travel_time_to_detachment: '30 mins', travel_time_home: '30 mins', children_visit_frequency: '', spouse_visit_frequency: '',
}
function post(over: Record<string, string | null> = {}, locked = true) {
  const fd = new FormData()
  fd.set('employee_id', 'e1')
  if (locked) fd.set('address_locked', '1')
  // the hidden rendered_enc_* copies are posted percent-encoded (the form encodes them so line breaks survive the round trip byte for byte); tests write them as rendered_*
  for (const [k, v] of Object.entries({ ...FULL, ...over })) if (v !== null) { if (k.startsWith('rendered_')) fd.set(`rendered_enc_${k.slice(9)}`, encodeURIComponent(v)); else fd.set(k, v) }
  return fd
}
const run = (fd: FormData) => submitAccessibilityReport({}, fd).catch((e: Error) => ({ redirected: e.message }))
function view(ownCase: OwnOpenCase | null) {
  return render(<AccessibilityFormView employee={employee} settings={DEFAULT_FORM_SETTINGS} cityOptions={[]} cityDegraded={false} ownCase={ownCase} formAction={() => {}} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  rpc.mockResolvedValue({ data: 'r1', error: null })
  reportRead.mockResolvedValue({ data: { changed_fields: ['address_line_1'] }, error: null })
  ownCaseRpc.mockResolvedValue({ data: [], error: null })
  stored = {
    contact_number: '09170000000', civil_status: 'single', street: '12 Old St', barangay: 'Brgy One', city: 'Cebu City', mode_of_transportation: 'Jeep',
    travel_time_to_detachment: '30 mins', travel_time_home: '30 mins', children_visit_frequency: '', spouse_visit_frequency: '',
  }
})

describe('the guard notice', () => {
  it('notice_has_reason_not_note: the loader hands the page the reason label and never a note, even if a row carried one', async () => {
    ownCaseRpc.mockResolvedValue({ data: [{ ...ROW, flag_note: 'NOTE-MARKER-F6', note: 'NOTE-MARKER-F6' }], error: null })
    const c = await loadOwnOpenCase('u1', 'e1')
    expect(ownCaseRpc).toHaveBeenCalledWith('accessibility_address_own_case', { p_user_id: 'u1', p_employee_id: 'e1' })
    expect(c?.reasonLabel).toBe('Looks fake')
    expect(JSON.stringify(c)).not.toContain('NOTE-MARKER-F6')
    const { container } = view(c)
    expect(container.textContent).not.toContain('NOTE-MARKER-F6')
  })

  it.each([
    ['restored', 'Your address on file is back to: 12 Old St, Brgy One, Cebu City'],
    ['changed_since', 'Your address on file was not changed: 12 Old St, Brgy One, Cebu City'],
    ['disputed', 'Your address on file stays: 12 Old St, Brgy One, Cebu City'],
  ] as const)('wording for %s says what really happened to the address on file', (outcome, line) => {
    const { container } = view({ ...CASE, outcome })
    const text = container.textContent ?? ''
    expect(text).toContain('was flagged by your supervisor')
    expect(text).toContain('Reason: Looks fake')
    expect(text).toContain(line)
    expect(text).toContain('Please talk to your supervisor or HR.')
  })
})

describe('the locked address', () => {
  it('locked_form_posts_no_address_fields: with an open case the three address controls are gone and the form says it is locked', () => {
    const { container } = view(CASE)
    for (const n of ['address_line_1', 'address_line_2', 'city']) expect(container.querySelector(`[name="${n}"]`)).toBeNull()
    expect(container.querySelector('input[name="address_locked"]')?.getAttribute('value')).toBe('1')
    expect(container.textContent).toContain('12 Old St, Brgy One, Cebu City')
    // the other fields stay editable
    expect(container.querySelector('[name="contact_number"]')).not.toBeNull()
  })

  it('without a case the form is the ordinary one (no lock, address controls present)', () => {
    const { container } = view(null)
    expect(container.querySelector('[name="address_line_1"]')).not.toBeNull()
    expect(container.querySelector('input[name="address_locked"]')).toBeNull()
  })

  it('action_refuses_edited_address_under_open_case: an open case, no lock flag, a posted address that differs from the one on file: the guard is told to reload and nothing is filed', async () => {
    // Failure caught: a form rendered before the flag (or with a failed case lookup) showing "saved" while the typed address was silently dropped.
    ownCaseRpc.mockResolvedValue({ data: [ROW], error: null })
    expect(await run(post({ address_line_1: '99 Fake St' }, false))).toEqual({ error: CASE_OPEN_RELOAD })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('action_passes_null_address_when_locked: an open case and a post that carries the on-file address sends NULL for all three and lists no address change', async () => {
    ownCaseRpc.mockResolvedValue({ data: [ROW], error: null })
    await run(post({ address_line_1: '12 Old St', address_line_2: 'Brgy One', city: 'Cebu City' }, false))
    const args = rpc.mock.calls[0][1]
    expect([args.p_address_line_1, args.p_address_line_2, args.p_city]).toEqual([null, null, null])
    expect(args.p_changed_fields).not.toEqual(expect.arrayContaining(['address_line_1']))
  })

  it('case_closed_between_render_and_submit: posted locked, no open case now: the on-file address is kept and the report is filed', async () => {
    const r = await run(post())
    const args = rpc.mock.calls[0][1]
    expect([args.p_address_line_1, args.p_address_line_2, args.p_city]).toEqual([null, null, null])
    expect(r).toEqual({ redirected: 'NEXT_REDIRECT:/dashboard' })
  })

  it('case_closed_between_render_and_submit (city-only): an on-file address that now fails Required reads as the reload sentence, not the raw refusal', async () => {
    stored.city = ''
    rpc.mockResolvedValue({ error: { message: 'The form changed. Refresh the page and fill in City.', code: 'P0001' } })
    expect(await run(post())).toEqual({ error: 'HR has just finished reviewing your address. Reload the page to update it.' })
    // a refusal about some OTHER field is not rewritten
    rpc.mockResolvedValue({ error: { message: 'The form changed. Refresh the page and fill in Contact Number.', code: 'P0001' } })
    expect(await run(post())).toEqual({ error: 'The form changed. Refresh the page and fill in Contact Number.' })
  })
})

describe('a form the guard did not edit', () => {
  const RENDERED = { rendered_address_line_1: '99 Fake St', rendered_address_line_2: 'Brgy Fake', rendered_city: 'Makati' }

  it('the ordinary form posts the address as rendered next to the editable fields', () => {
    const { container } = view(null)
    expect(container.querySelector('input[name="rendered_enc_address_line_1"]')?.getAttribute('value')).toBe(encodeURIComponent('12 Old St'))
    expect(container.querySelector('input[name="rendered_enc_address_line_2"]')?.getAttribute('value')).toBe(encodeURIComponent('Brgy One'))
    expect(container.querySelector('input[name="rendered_enc_city"]')?.getAttribute('value')).toBe(encodeURIComponent('Cebu City'))
  })

  it('stale_unedited_address_is_not_written_back: a form rendered with a flagged address B, filed after HR restored A, leaves A and lists no address change', async () => {
    // Failure caught: a guard changing only a phone number on a form opened before the case closed, and HR's ruling (A) being overwritten by B.
    await run(post(RENDERED, false)) // posted address = rendered address (B); on file now = A (12 Old St ...)
    const args = rpc.mock.calls[0][1]
    expect([args.p_address_line_1, args.p_address_line_2, args.p_city]).toEqual([null, null, null])
    expect(args.p_changed_fields).toEqual([])
    expect([args.p_expected_line_1, args.p_expected_line_2, args.p_expected_city]).toEqual([null, null, null]) // no typed address: nothing to compare
    expect(ownCaseRpc).toHaveBeenCalledTimes(1)
    expect(reportRead).not.toHaveBeenCalled() // no address sent: the filed report is not read back
  })

  it('flag_commits_after_the_read: the filed report does not list the typed address (a flag opened before the lock): reload sentence, not the success redirect', async () => {
    // Failure caught: the RPC keeping the on-file address (a flag opened in between) while the guard is told the report with their typed address was saved.
    stored = { ...stored, street: '99 Fake St', barangay: 'Brgy Fake', city: 'Makati' }
    reportRead.mockResolvedValue({ data: { changed_fields: ['contact_number'] }, error: null })
    expect(await run(post({ ...RENDERED, address_line_1: '5 New St' }, false))).toEqual({ error: SENT_CASE_OPEN_RELOAD })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(reportRead).toHaveBeenCalledWith('accessibility_reports', 'id', 'r1') // the report the RPC returned, never a fresh case lookup
    expect(ownCaseRpc).toHaveBeenCalledTimes(1)
  })

  it('flag_withdrawn_after_the_filing: the filed report lists the typed address: the success redirect, whatever the case state is now', async () => {
    // Failure caught: a flag opened before the filing and withdrawn before a later case lookup, or one opened on the just-filed report, flipping the outcome the transaction decided.
    stored = { ...stored, street: '99 Fake St', barangay: 'Brgy Fake', city: 'Makati' }
    ownCaseRpc.mockResolvedValue({ data: [ROW], error: null }) // an open case now: irrelevant, the report says what was applied
    ownCaseRpc.mockResolvedValueOnce({ data: [], error: null })
    expect(await run(post({ ...RENDERED, address_line_1: '5 New St' }, false))).toEqual({ redirected: 'NEXT_REDIRECT:/dashboard' })
    expect(ownCaseRpc).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the read fails', { data: null, error: { code: 'XX000' } }],
    ['the report is not found', { data: null, error: null }],
  ])('reread_fails_after_filing (%s): the report was sent, its outcome unknown: a neutral "report was sent" sentence, not the HR-is-reviewing one', async (_n, res) => {
    // Failure caught: telling the guard HR blocked the change when the report was filed, and no word that it was sent, so they file it again.
    stored = { ...stored, street: '99 Fake St', barangay: 'Brgy Fake', city: 'Makati' }
    reportRead.mockResolvedValue(res)
    expect(await run(post({ ...RENDERED, address_line_1: '5 New St' }, false))).toEqual({ error: SENT_CHECK_RELOAD })
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('own_case_read_fails: a typed address with the case unreadable is refused as busy and nothing is filed', async () => {
    // Failure caught: a failed case read looking like "no case", so the RPC silently drops the typed address and the guard sees success.
    stored = { ...stored, street: '99 Fake St', barangay: 'Brgy Fake', city: 'Makati' }
    ownCaseRpc.mockResolvedValue({ data: null, error: { code: 'XX000' } })
    expect(await run(post({ ...RENDERED, address_line_1: '5 New St' }, false))).toEqual({ error: 'The guard list is being updated. Please try again in a minute.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an address the guard really typed still changes', async () => {
    stored = { ...stored, street: '99 Fake St', barangay: 'Brgy Fake', city: 'Makati' } // the address on file is still the one the form showed
    await run(post({ ...RENDERED, address_line_1: '5 New St' }, false))
    const args = rpc.mock.calls[0][1]
    expect(args.p_address_line_1).toBe('5 New St')
    expect(args.p_changed_fields).toEqual(expect.arrayContaining(['address_line_1']))
  })

  it('typed_address_sends_the_rendered_address_as_expected: the RPC is told which address the form showed, so it can refuse when the row moved', async () => {
    // Failure caught: an admin edit committed between the action's read and the RPC's row lock being overwritten by the guard's street edit.
    stored = { ...stored, street: '99 Fake St', barangay: 'Brgy Fake', city: 'Makati' }
    await run(post({ ...RENDERED, address_line_1: '5 New St' }, false))
    const args = rpc.mock.calls[0][1]
    expect([args.p_expected_line_1, args.p_expected_line_2, args.p_expected_city]).toEqual(['99 Fake St', 'Brgy Fake', 'Makati'])
    // only the typed key is sent as a value and listed; the unedited ones stay NULL (a hidden or unedited key is never sent non-NULL)
    expect([args.p_address_line_1, args.p_address_line_2, args.p_city]).toEqual(['5 New St', null, null])
    expect(args.p_changed_fields).toEqual(['address_line_1'])
  })

  it('address_posted_without_a_baseline_is_refused: a typed address key with no rendered_ copy that differs from the stored one is not trusted', async () => {
    // Failure caught: an older form (no rendered_ copy) showing the original street while an admin corrected it: the action cannot know what the guard saw, so it must not claim the
    // stored street was shown and let the RPC write the obsolete one over the correction.
    expect(await run(post({ address_line_1: '5 New St' }, false))).toEqual({ error: 'The form changed. Refresh the page and try again.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a key that was not posted falls back to the address the action read as the expected one', async () => {
    await run(post({ rendered_address_line_1: '12 Old St', address_line_1: '5 New St', address_line_2: null, city: null }, false))
    const args = rpc.mock.calls[0][1]
    expect([args.p_expected_line_1, args.p_expected_line_2, args.p_expected_city]).toEqual(['12 Old St', 'Brgy One', 'Cebu City'])
    expect(args.p_address_line_1).toBe('5 New St')
  })

  it('stored_address_with_a_line_break_still_files: stored "A<LF>B", the visible input posts "AB", the hidden copy is the percent-encoded "A<LF>B": a city-only edit is filed and the RPC gets the stored value', async () => {
    // Failure caught: a guard whose stored street holds a line break being refused "The form changed" on every submit, reload after reload, and the byte comparison in the RPC refusing the round-tripped copy.
    stored = { ...stored, street: 'A\nB' }
    await run(post({ address_line_1: 'AB', rendered_address_line_1: 'A\nB', rendered_address_line_2: 'Brgy One', address_line_2: 'Brgy One', rendered_city: 'Cebu City', city: 'Makati' }, false))
    expect(rpc).toHaveBeenCalledTimes(1)
    const args = rpc.mock.calls[0][1]
    expect(args.p_expected_line_1).toBe('A\nB')
    expect([args.p_address_line_1, args.p_address_line_2, args.p_city]).toEqual([null, null, 'Makati'])
    expect(args.p_changed_fields).toEqual(['city'])
  })

  it('line_break_dropped_without_a_baseline_is_refused: an old form posts "12B" for a stored "12<LF>B" while the travel time is edited: nothing is filed', async () => {
    // Failure caught: the line break made the posted and stored street look equal, so the old form was accepted and the RPC wrote "12B" over the stored "12<LF>B".
    stored = { ...stored, street: '12\nB' }
    expect(await run(post({ address_line_1: '12B', address_line_2: 'Brgy One', city: 'Cebu City', travel_time_home: '45 mins' }, false))).toEqual({ error: 'The form changed. Refresh the page and try again.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('line_break_moved_in_the_rendered_copy_is_refused: the form showed "1<LF>23", an admin corrected it to "12<LF>3", the guard edits the street: nothing is filed', async () => {
    // Failure caught: the two addresses differ only in where the line break sits, so they compared equal and the guard's edit overwrote the admin's correction.
    stored = { ...stored, street: '12\n3' }
    expect(await run(post({ rendered_address_line_1: '1\r\n23', rendered_address_line_2: 'Brgy One', rendered_city: 'Cebu City', address_line_1: '5 New St', address_line_2: 'Brgy One', city: 'Cebu City' }, false))).toEqual({ error: 'The form changed. Refresh the page and try again.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('old_format_raw_baseline_is_refused: a form from before the encoded baseline posts the raw street "12%20Main" under the old name; the stored street is "12 Main"', async () => {
    // Failure caught: the raw baseline decoded to "12 Main", matched the corrected stored row, the untouched visible "12%20Main" counted as an edit and the RPC wrote "12%20Main" over the correction.
    stored = { ...stored, street: '12 Main' }
    const fd = post({ address_line_1: '12%20Main', address_line_2: 'Brgy One', city: 'Cebu City', travel_time_home: '45 mins' }, false)
    fd.set('rendered_address_line_1', '12%20Main')
    expect(await run(fd)).toEqual({ error: 'The form changed. Refresh the page and try again.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a rendered copy that is not valid percent-encoding is refused with the stale-form sentence', async () => {
    // Failure caught: a mangled hidden field throwing from the action instead of telling the guard to reload.
    const fd = post({ address_line_1: '5 New St' }, false)
    fd.set('rendered_enc_address_line_1', '%E0%A4%A')
    expect(await run(fd)).toEqual({ error: 'The form changed. Refresh the page and try again.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('partial_edit_after_address_changed_is_refused: the form showed B, HR restored A, the guard edits only line 1: reload, nothing filed', async () => {
    // Failure caught: the edited B street saved next to A's barangay and city, an address that never existed.
    expect(await run(post({ ...RENDERED, address_line_1: '5 New St' }, false))).toEqual({ error: 'The form changed. Refresh the page and try again.' })
    expect(rpc).not.toHaveBeenCalled()
  })
})
