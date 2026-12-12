import { describe, it, expect } from 'vitest'
import {
  parseEmployee, pickPresent, decidePositionWrite,
  POSITION_CROSS_CLASS_MESSAGE, POSITION_OFFICE_FIELD_MESSAGE,
} from './employee-form-parse'

// Reproduce a realistic EDIT submission from EmployeeForm: the admin opens an
// existing guard, tweaks one field, and saves. The form renders Personal /
// Address / Assignment controls — but NOT a `with_atm` or `is_non_confirming`
// checkbox (those live only read-only on the profile / in the list bulk-edit).
// It DOES render the two address checkboxes, each emitting a `<name>_present`
// sentinel.
function editFormData(overrides: Record<string, string> = {}): FormData {
  const fd = new FormData()
  // Personal tab
  fd.set('first_name', 'Juan')
  fd.set('last_name', 'Dela Cruz')
  fd.set('contact_number', '09171234567')
  fd.append('emails[]', 'juan@example.com')
  // Address tab — both checkboxes rendered (sentinels present), left unchecked
  fd.set('address_is_current_present', '1')
  fd.set('address_is_confirmed_present', '1')
  // Assignment tab
  fd.set('position', 'Security Guard')
  for (const [k, val] of Object.entries(overrides)) {
    if (val === '__delete__') fd.delete(k)
    else fd.set(k, val)
  }
  return fd
}

function update(fd: FormData) {
  return pickPresent(fd, parseEmployee(fd) as unknown as Record<string, unknown>)
}

describe('pickPresent — partial-edit safety', () => {
  it('does NOT write with_atm when the form never rendered it (preserve stored value)', () => {
    const out = update(editFormData())
    // The bug: an absent checkbox parses to false and was clobbering DB true.
    expect('with_atm' in out).toBe(false)
  })

  it('does NOT write is_non_confirming when the form never rendered it', () => {
    const out = update(editFormData())
    expect('is_non_confirming' in out).toBe(false)
  })

  it('writes a rendered address checkbox as false when its sentinel is present but unchecked', () => {
    const out = update(editFormData())
    expect('address_is_current' in out).toBe(true)
    expect(out.address_is_current).toBe(false)
    expect(out.address_is_confirmed).toBe(false)
  })

  it('writes a rendered address checkbox as true when checked', () => {
    const out = update(editFormData({ address_is_current: 'on' }))
    expect(out.address_is_current).toBe(true)
  })

  it('preserves a null position posted as empty (no fabricated Security Guard)', () => {
    const out = update(editFormData({ position: '' }))
    // position select posts "" for a record with no stored position → null,
    // which is a no-op write (not the fabricated 'Security Guard').
    expect(out.position).toBeNull()
  })

  it('does NOT carry employee_type when position is empty (preserve stored type)', () => {
    const out = update(editFormData({ position: '' }))
    expect('employee_type' in out).toBe(false)
  })

  it('propagates employee_type when position is changed to a supervisor role', () => {
    const out = update(editFormData({ position: 'Supervisor' }))
    expect(out.position).toBe('Supervisor')
    expect(out.employee_type).toBe('supervisor')
  })

  it('carries a rendered text field and omits an unrendered one', () => {
    const out = update(editFormData({ contact_number: '09180000000' }))
    expect(out.contact_number).toBe('09180000000')
    // sss_number is a profile field this form never renders → must be omitted.
    expect('sss_number' in out).toBe(false)
  })
})

describe('travel_time — capture normalization (PR2)', () => {
  it('stores the canonical "NN mins" form posted by TravelDurationInput', () => {
    const out = update(editFormData({ travel_time: '90 mins' }))
    expect(out.travel_time).toBe('90 mins')
  })

  it('normalises legacy free text the parser can read', () => {
    expect(update(editFormData({ travel_time: '30.0' })).travel_time).toBe('30 mins')
    expect(update(editFormData({ travel_time: '1hr' })).travel_time).toBe('60 mins')
    expect(update(editFormData({ travel_time: '0.6' })).travel_time).toBe('36 mins')
  })

  it('passes through text the parser cannot read rather than dropping it', () => {
    expect(update(editFormData({ travel_time: 'malapit lang' })).travel_time).toBe('malapit lang')
  })

  it('omits travel_time entirely when the form did not render it', () => {
    expect('travel_time' in update(editFormData())).toBe(false)
  })
})

describe('decidePositionWrite', () => {
  const base = { present: true, storedPosition: 'Security Guard', storedType: 'guard' }

  it('omits an unchanged, blank or absent position', () => {
    expect(decidePositionWrite({ ...base, submitted: 'Security Guard' })).toEqual({ kind: 'omit' })
    expect(decidePositionWrite({ ...base, submitted: null })).toEqual({ kind: 'omit' })
    expect(decidePositionWrite({ ...base, present: false, submitted: 'Supervisor' })).toEqual({ kind: 'omit' })
  })

  it('omits an unchanged title even when it disagrees with the stored type', () => {
    expect(decidePositionWrite({ ...base, storedType: 'sa', submitted: 'Security Guard' })).toEqual({ kind: 'omit' })
  })

  it('a same-class change is a compare-and-set on the snapshot', () => {
    expect(decidePositionWrite({ ...base, submitted: 'Safety Marshal' }))
      .toEqual({ kind: 'cas', storedPosition: 'Security Guard', storedType: 'guard' })
    expect(decidePositionWrite({ present: true, submitted: 'Security Guard', storedPosition: null, storedType: 'guard' }))
      .toEqual({ kind: 'cas', storedPosition: null, storedType: 'guard' })
  })

  it('judges the NEW title against the STORED type, so a mismatched sa record can heal its title', () => {
    expect(decidePositionWrite({ ...base, storedType: 'sa', submitted: 'Security Assistant' }))
      .toEqual({ kind: 'cas', storedPosition: 'Security Guard', storedType: 'sa' })
  })

  it('refuses every cross-class move among guard, supervisor and sa', () => {
    for (const [stored, next] of [
      ['guard', 'Supervisor'], ['guard', 'Security Assistant'], ['supervisor', 'Security Guard'],
      ['supervisor', 'Security Assistant'], ['sa', 'Security Guard'], ['sa', 'Supervisor'],
    ] as const) {
      const d = decidePositionWrite({ present: true, submitted: next, storedPosition: 'x', storedType: stored })
      expect(d).toEqual({ kind: 'refuse', error: POSITION_CROSS_CLASS_MESSAGE })
    }
  })

  it('refuses office ↔ field with its own text', () => {
    expect(decidePositionWrite({ ...base, submitted: 'Administrator' }))
      .toEqual({ kind: 'refuse', error: POSITION_OFFICE_FIELD_MESSAGE })
    expect(decidePositionWrite({ present: true, submitted: 'Security Guard', storedPosition: 'Administrator', storedType: 'office' }))
      .toEqual({ kind: 'refuse', error: POSITION_OFFICE_FIELD_MESSAGE })
  })
})
