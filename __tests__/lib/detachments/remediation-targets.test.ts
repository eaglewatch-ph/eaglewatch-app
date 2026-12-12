import { describe, it, expect } from 'vitest'
import { REMEDIATION_FIELDS, type RemediationRow } from '@/lib/detachments/remediation'
import { REMEDIATION_FIELD_TAB, missingFieldItems } from '@/lib/detachments/remediation-targets'

const emptyRow = {
  id: 'det-1', name: 'Alpha', status: 'operational', client_id: 'c1',
  client_email_recipients: [], contact_number: null, email: null, primary_contact: null,
  start_date: null, end_date: null, address_1: null, latitude: null, longitude: null,
  dtr_filing_start_date: null, dtr_filing_start_source: null,
  hasIdof: false, incidentCount: 0,
} as unknown as RemediationRow

describe('REMEDIATION_FIELD_TAB', () => {
  it('has an entry for every tracked field, and link-out fields are exactly the null ones', () => {
    for (const f of REMEDIATION_FIELDS) {
      expect(Object.prototype.hasOwnProperty.call(REMEDIATION_FIELD_TAB, f.key), f.key).toBe(true)
      expect(REMEDIATION_FIELD_TAB[f.key] === null, f.key).toBe(f.editor === 'link-out')
    }
  })
  it('puts the moved contact fields on the Basic Info tab', () => {
    for (const k of ['client_email_recipients', 'contact_number', 'email', 'primary_contact', 'start_date', 'address_1'] as const) {
      expect(REMEDIATION_FIELD_TAB[k]).toBe('basic')
    }
  })
})

describe('missingFieldItems', () => {
  it('lists form fields with tab + input name, and link-out fields with their real page link', () => {
    const items = missingFieldItems(emptyRow)
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]))
    expect(byKey.contact_number).toEqual({ key: 'contact_number', label: 'Contact number', kind: 'form', tab: 'basic', field: 'contact_number' })
    expect(byKey.coordinates).toEqual({ key: 'coordinates', label: 'Map coordinates', kind: 'link', href: '/dashboard/admin/clients/detachments/geocoding' })
    expect(byKey.idof).toEqual({ key: 'idof', label: 'Authorized headcount (IDOF)', kind: 'link', href: '/dashboard/admin/clients/detachments/det-1/idofs/new' })
  })
  it('leaves out review-queue fields (they do not count toward the percentage) and out-of-scope fields', () => {
    const keys = missingFieldItems(emptyRow).map((i) => i.key)
    expect(keys).not.toContain('dtr_filing_start_date')
    expect(keys).not.toContain('end_date') // terminated-scope only
  })
  it('returns nothing for a complete row', () => {
    const full = {
      ...emptyRow, client_email_recipients: ['a@b.co'], contact_number: '1', email: 'x@y.co', primary_contact: 'P',
      start_date: '2026-01-01', address_1: 'Street', latitude: 1, longitude: 2, hasIdof: true,
    } as unknown as RemediationRow
    expect(missingFieldItems(full)).toEqual([])
  })
})
