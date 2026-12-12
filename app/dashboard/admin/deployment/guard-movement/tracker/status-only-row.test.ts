import { describe, it, expect } from 'vitest'
import { statusOnlyRow } from './status-only-row'
import type { OutGuardEmployee } from './status-only-row'

const BASE_EMP: OutGuardEmployee = {
  id: 'emp-1',
  full_name: 'Juan dela Cruz',
  guard_code: 'G001',
  position: 'SG',
  detachment_id: 'det-1',
  photo_url: 'https://example.com/photo.jpg',
  contact_number: '0900 000 4974',
  status: 'awol_notice_sent',
}

describe('statusOnlyRow', () => {
  it('sets id to empty string so id-gated paths suppress naturally', () => {
    const row = statusOnlyRow(BASE_EMP, 'Det Alpha', null)
    expect(row.id).toBe('')
  })

  it('sets is_status_only to true', () => {
    const row = statusOnlyRow(BASE_EMP, 'Det Alpha', null)
    expect(row.is_status_only).toBe(true)
  })

  it('sets movement_type equal to the employee status', () => {
    const row = statusOnlyRow(BASE_EMP, 'Det Alpha', null)
    expect(row.movement_type).toBe('awol_notice_sent')
  })

  it('maps guard fields from the employee record', () => {
    const row = statusOnlyRow(BASE_EMP, 'Det Alpha', null)
    expect(row.guard_id).toBe('emp-1')
    expect(row.guard_name).toBe('Juan dela Cruz')
    expect(row.guard_code).toBe('G001')
    expect(row.guard_position).toBe('SG')
    expect(row.guard_photo_url).toBe('https://example.com/photo.jpg')
    expect(row.guard_contact_number).toBe('0900 000 4974')
    expect(row.detachment_id).toBe('det-1')
    expect(row.detachment_name).toBe('Det Alpha')
  })

  it('maps guard_contact_number to null when absent', () => {
    const emp: OutGuardEmployee = { ...BASE_EMP, contact_number: null }
    const row = statusOnlyRow(emp, 'Det Alpha', null)
    expect(row.guard_contact_number).toBeNull()
  })

  it('falls back detachment_name to "—" when detachment_id is null', () => {
    const emp: OutGuardEmployee = { ...BASE_EMP, detachment_id: null }
    const row = statusOnlyRow(emp, 'Det Alpha', null)
    expect(row.detachment_name).toBe('—')
    expect(row.detachment_id).toBe('')
  })

  it('passes out_since through when provided', () => {
    const row = statusOnlyRow(BASE_EMP, 'Det Alpha', '2026-06-01')
    expect(row.out_since).toBe('2026-06-01')
  })

  it('passes out_since as null when null', () => {
    const row = statusOnlyRow(BASE_EMP, 'Det Alpha', null)
    expect(row.out_since).toBeNull()
  })

  it('falls back guard_name to "(unnamed)" when full_name is null', () => {
    const emp: OutGuardEmployee = { ...BASE_EMP, full_name: null }
    const row = statusOnlyRow(emp, 'Det Alpha', null)
    expect(row.guard_name).toBe('(unnamed)')
  })

  it('sets review_status to "status_only" (not approved_back_to_duty)', () => {
    const row = statusOnlyRow(BASE_EMP, 'Det Alpha', null)
    expect(row.review_status).toBe('status_only')
  })

  it('sets all date/notes fields to null or empty string', () => {
    const row = statusOnlyRow(BASE_EMP, 'Det Alpha', null)
    expect(row.expected_return).toBeNull()
    expect(row.notes).toBeNull()
    expect(row.reviewer_notes).toBeNull()
    expect(row.reviewed_at).toBeNull()
    expect(row.reviewer_name).toBeNull()
    expect(row.effective_date).toBe('')
    expect(row.created_at).toBe('')
  })
})
