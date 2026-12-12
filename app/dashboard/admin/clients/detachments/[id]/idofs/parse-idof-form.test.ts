// app/dashboard/admin/clients/detachments/[id]/idofs/parse-idof-form.test.ts
//
// Task 10 Step 1: parseIdofForm was extracted from actions.ts's private
// `parse` unchanged (see actions.test.ts, which stays green against the
// server actions calling through it) — this covers it directly so the
// extraction itself has a test.
import { describe, expect, it } from 'vitest'

// Passed in, never read from the clock: the preview runs this in the browser,
// so a clock fallback would seed start_date off the admin's device clock
// (lint:clock-render R2b).
const TODAY = '2026-09-25'

import { parseIdofForm } from './parse-idof-form'

function baseFormData(overrides: Record<string, string> = {}): FormData {
  const fd = new FormData()
  fd.set('post_assignment', 'Main Gate')
  fd.set('request_type', 'increase')
  fd.set('post_type', 'permanent')
  fd.set('start_date', '2026-09-01')
  fd.set('mon_ds_count', '3')
  fd.set('tue_ns_count', '2')
  for (const [k, v] of Object.entries(overrides)) fd.set(k, v)
  return fd
}

describe('parseIdofForm', () => {
  it('reads day/night per-weekday counts and the trimmed text fields', () => {
    const row = parseIdofForm(baseFormData(), 'det-1', TODAY)
    expect(row.detachment_id).toBe('det-1')
    expect(row.post_assignment).toBe('Main Gate')
    expect(row.mon_ds_count).toBe(3)
    expect(row.tue_ns_count).toBe(2)
    expect(row.wed_ds_count).toBe(0)
  })

  it('falls back start_date to the caller-supplied today when the field is blank', () => {
    const row = parseIdofForm(baseFormData({ start_date: '' }), 'det-1', TODAY)
    expect(row.start_date).toBe(TODAY)
  })

  it('derives the legacy shift column from whichever side has counts (NS-only → night)', () => {
    const row = parseIdofForm(baseFormData({ mon_ds_count: '0', tue_ns_count: '4' }), 'det-1', TODAY)
    expect(row.shift).toBe('night')
    expect(row.mon_count).toBe(0) // day-indexed legacy column, but legacyShift is night here
  })

  describe('accounting_confirmed_by_name', () => {
    const ACK = { accounting_confirmed_at: '2026-09-20' }
    it('is trimmed', () => {
      expect(parseIdofForm(baseFormData({ ...ACK, accounting_confirmed_by_name: '  Ana Reyes  ' }), 'det-1', TODAY).accounting_confirmed_by_name).toBe('Ana Reyes')
    })
    it('blank or whitespace becomes null', () => {
      expect(parseIdofForm(baseFormData({ ...ACK, accounting_confirmed_by_name: '   ' }), 'det-1', TODAY).accounting_confirmed_by_name).toBeNull()
      expect(parseIdofForm(baseFormData(ACK), 'det-1', TODAY).accounting_confirmed_by_name).toBeNull()
    })
    it('is dropped when the acknowledged date is cleared (clearing the date clears the name)', () => {
      expect(parseIdofForm(baseFormData({ accounting_confirmed_at: '', accounting_confirmed_by_name: 'Ana Reyes' }), 'det-1', TODAY).accounting_confirmed_by_name).toBeNull()
      expect(parseIdofForm(baseFormData({ accounting_confirmed_by_name: 'Ana Reyes' }), 'det-1', TODAY).accounting_confirmed_by_name).toBeNull()
    })
    it('passes an over-long value through untouched so validateIdof can refuse it', () => {
      const long = 'x'.repeat(121)
      expect(parseIdofForm(baseFormData({ ...ACK, accounting_confirmed_by_name: long }), 'det-1', TODAY).accounting_confirmed_by_name).toBe(long)
    })
  })

  it('defaults post_assignment to "General" and empty optional fields to null', () => {
    const row = parseIdofForm(baseFormData({ post_assignment: '' }), 'det-1', TODAY)
    expect(row.post_assignment).toBe('General')
    expect(row.remarks).toBeNull()
    expect(row.idof_number).toBeNull()
    expect(row.end_date).toBeNull()
  })
})
