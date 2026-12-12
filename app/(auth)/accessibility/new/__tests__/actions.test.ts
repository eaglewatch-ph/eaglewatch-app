// submitAccessibilityReport. Also caught (from #2501): the submit RPC waits at most 5 s for the guard's employee row
// (a roster import chunk may hold it), and a raw "canceling statement due to lock timeout" reached the guard's screen.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { DEFAULT_FORM_SETTINGS, type AccessibilityFormSettings, type FieldStatus, type FormFieldKey } from '@/lib/accessibility/form-settings'

// Failures caught: a guard blocked or a stored value wiped because of how the admin-editable form rules are applied at submit
// (Rev 4 order: civil status -> locked -> not posted keeps stored -> posted judged by the CURRENT status).

const rpc = vi.fn()
let settings: AccessibilityFormSettings = DEFAULT_FORM_SETTINGS
let stored: Record<string, string | null> = {}

vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`NEXT_REDIRECT:${to}`) } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/safe-redirect', () => ({ sanitizeNextPath: () => null, withQueryParam: (p: string) => p }))
vi.mock('@/lib/accessibility/form-settings-server', () => ({ loadAccessibilityFormSettings: async () => ({ settings }) }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: async () => stored }))
vi.mock('@/lib/accessibility/address-check/guard-case', () => ({ readOwnOpenCase: async () => ({ openCase: null, failed: false }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'e1', user_id: 'u1', linked_user_ids: [] }, error: null }) }) }) }),
    rpc: (...a: unknown[]) => rpc(...a),
  }),
}))

import { submitAccessibilityReport } from '../actions'

function withStatus(over: Partial<Record<FormFieldKey, FieldStatus>>): AccessibilityFormSettings {
  const fields = { ...DEFAULT_FORM_SETTINGS.fields }
  for (const [k, status] of Object.entries(over) as [FormFieldKey, FieldStatus][]) fields[k] = { ...fields[k], status }
  return { ...DEFAULT_FORM_SETTINGS, fields }
}

const FULL: Record<string, string> = {
  contact_number: '09170000000', civil_status: 'single', address_line_1: '1 Test St', address_line_2: '', city: 'Makati',
  mode_of_transportation: 'Jeep', travel_time_to_detachment: '30 mins', travel_time_home: '30 mins',
  children_visit_frequency: '', spouse_visit_frequency: '',
}
function post(over: Record<string, string | null> = {}) {
  const fd = new FormData()
  fd.set('employee_id', 'e1')
  for (const [k, v] of Object.entries({ ...FULL, ...over })) if (v !== null) fd.set(k, v)
  return fd
}
const run = (fd: FormData) => submitAccessibilityReport({}, fd).catch((e: Error) => ({ redirected: e.message }))

beforeEach(() => {
  vi.clearAllMocks()
  rpc.mockResolvedValue({ error: null })
  settings = DEFAULT_FORM_SETTINGS
  stored = {
    contact_number: '09170000000', civil_status: 'single', street: '1 Test St', barangay: '', city: 'Makati', mode_of_transportation: 'Jeep',
    travel_time_to_detachment: '30 mins', travel_time_home: '45 mins', children_visit_frequency: 'Lingguhan', spouse_visit_frequency: 'Buwanan',
  }
})

describe('submitAccessibilityReport rules', () => {
  // R1-B3 (#2595): the action must never hand the database a stored value it read earlier for a field the form did not ask for (an admin may have
  // corrected it since); NULL tells submit_accessibility_report to keep the locked row's value.
  it('a field the form did not render (hidden then) is sent as NULL (keep), never as the stored value, and is not listed as changed', async () => {
    settings = withStatus({ travel_time_home: 'hidden' })
    await run(post({ travel_time_home: null }))
    const args = rpc.mock.calls[0][1]
    expect(args.p_travel_time_home).toBeNull()
    expect(args.p_changed_fields).not.toContain('travel_time_home')
  })

  it('a field that was not posted while Required now is sent as NULL (keep) for City instead of blocking the guard', async () => {
    await run(post({ city: null }))
    expect(rpc.mock.calls[0][1].p_city).toBeNull()
  })

  it('a not-posted Required field with nothing stored is refused with a refresh message and nothing is filed', async () => {
    stored.city = ''
    const r = await run(post({ city: null }))
    expect(r).toEqual({ error: 'The form changed. Refresh the page and fill in City.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  // R3-B1 (#2595, owner decision 2026-11-24): anything posted for a question that is hidden now came from a form that still showed it; the submit is
  // refused with the stale-form sentence and nothing is written, so the admin's value stands (an untouched prefilled stale value cannot overwrite it).
  it('a posted City is refused when the admin has hidden it since the form rendered, and nothing is filed', async () => {
    settings = withStatus({ city: 'hidden' })
    const r = await run(post({ city: 'Taguig' }))
    expect(r).toEqual({ error: 'The form changed. Refresh the page and try again.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  // R2-B1 / R3-B1 (#2595): a blank posted for a question hidden now is refused too (it would erase what the admin filled in), and a stale non-blank one likewise.
  it('a blank or an untouched stale value posted for a field that is hidden now is refused, nothing is filed', async () => {
    settings = withStatus({ address_line_2: 'hidden' })
    stored.barangay = 'South'
    for (const posted of ['', 'North']) {
      const r = await run(post({ address_line_2: posted }))
      expect(r).toEqual({ error: 'The form changed. Refresh the page and try again.' })
    }
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a locked field (contact number) that is not posted is refused and nothing is filed', async () => {
    const r = await run(post({ contact_number: null }))
    expect(r).toEqual({ error: 'Please fill in Contact Number.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('civil status beats an admin-hidden children question: a single guard gets "" even though a value is stored', async () => {
    settings = withStatus({ children_visit_frequency: 'hidden' })
    await run(post({ civil_status: 'single', children_visit_frequency: null }))
    expect(rpc.mock.calls[0][1].p_children_visit_frequency).toBe('')
  })

  it('a separated guard is not asked about a spouse; a married guard with a blank spouse answer is refused', async () => {
    await run(post({ civil_status: 'separated', children_visit_frequency: 'Daily', spouse_visit_frequency: 'x' }))
    expect(rpc.mock.calls[0][1].p_spouse_visit_frequency).toBe('')
    rpc.mockClear()
    const r = await run(post({ civil_status: 'married', children_visit_frequency: 'Daily', spouse_visit_frequency: '' }))
    expect(r).toEqual({ error: 'Please fill in Gaano kadalas nakikita ang asawa?.' })
    expect(rpc).not.toHaveBeenCalled()
  })

  it('an Optional address line 1 posted blank files an empty value', async () => {
    settings = withStatus({ address_line_1: 'optional' })
    await run(post({ address_line_1: '', rendered_enc_address_line_1: encodeURIComponent('1 Test St') })) // the baseline the form rendered (the stored street)
    expect(rpc.mock.calls[0][1].p_address_line_1).toBe('')
  })

  it('unreadable settings use the built-in rules: a blank posted travel_time_home is refused, no filing', async () => {
    settings = DEFAULT_FORM_SETTINGS
    const r = await run(post({ travel_time_home: '' }))
    expect(r).toEqual({ error: 'Please fill in Going back Home.' })
    expect(rpc).not.toHaveBeenCalled()
  })
})

function form(): FormData {
  const f = new FormData()
  const v: Record<string, string> = {
    employee_id: 'e1', contact_number: '09000000001', civil_status: 'single', address_line_1: '1 Test Street', city: 'Testville', rendered_enc_address_line_1: encodeURIComponent('1 Test St'), rendered_enc_city: encodeURIComponent('Makati'),
    mode_of_transportation: 'walk', travel_time_to_detachment: '10 mins', travel_time_home: '10 mins',
  }
  for (const [k, val] of Object.entries(v)) f.set(k, val)
  return f
}

describe('submitAccessibilityReport: a busy employee row', () => {
  it('maps a lock timeout (55P03) to the fixed busy sentence, never the database text', async () => {
    rpc.mockResolvedValue({ error: { code: '55P03', message: 'canceling statement due to lock timeout' } })
    const res = await submitAccessibilityReport({}, form())
    expect(res).toEqual({ error: 'The guard list is being updated. Please try again in a minute.' })
  })

  it('maps a statement timeout (57014) the same way', async () => {
    rpc.mockResolvedValue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    expect((await submitAccessibilityReport({}, form())).error).toBe('The guard list is being updated. Please try again in a minute.')
  })

  it('any other RPC error keeps today\'s behaviour (its message is returned)', async () => {
    rpc.mockResolvedValue({ error: { code: 'P0001', message: 'Not authorized for this employee' } })
    expect((await submitAccessibilityReport({}, form())).error).toBe('Not authorized for this employee')
  })
})
