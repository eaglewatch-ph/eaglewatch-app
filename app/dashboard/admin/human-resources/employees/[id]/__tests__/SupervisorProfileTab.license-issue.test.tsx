import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('../supervisor-profile-actions', () => ({ upsertSupervisorProfile: async () => ({}) }))
vi.mock('@/app/dashboard/supervisors-portal/roster/CollapsibleSection', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

import SupervisorProfileTab from '../SupervisorProfileTab'
import type { LicenseRecordFact } from '../license-record'

function tab(licenseExpiryDate: string | null, licenseRecord?: LicenseRecordFact) {
  return (
    <SupervisorProfileTab
      employeeId="emp-1" licenseExpiryDate={licenseExpiryDate} licenseRecord={licenseRecord} profile={null}
      detachmentId={null} showScreening={false} canEdit today="2026-11-05"
    />
  )
}
const line = () => screen.queryByTestId('supervisor-license-issue')
const hint = () => screen.queryByTestId('supervisor-license-mismatch')
const rec = (issueDate: string | null, expiryDate: string | null): LicenseRecordFact => ({
  known: true, record: { issueDate, expiryDate },
})

afterEach(cleanup)

describe('licence issue line (read-only)', () => {
  it('record with an issue date: "Issued <date>" and a link to the HR Documents tab', () => {
    render(tab('2031-03-01', rec('2026-03-01', '2031-03-01')))
    expect(line()?.textContent).toContain('Issued March 1, 2026')
    const link = line()!.querySelector('a')!
    expect(link.textContent).toBe('HR Documents')
    expect(link.getAttribute('href')).toBe('/dashboard/admin/human-resources/employees/emp-1?tab=documents')
  })

  it('record without an issue date', () => {
    render(tab('2031-03-01', rec(null, '2031-03-01')))
    expect(line()?.textContent).toContain('No issue date on the Security License record')
    expect(line()?.textContent).not.toContain('Issued')
  })

  it('no record', () => {
    render(tab('2031-03-01', { known: true, record: null }))
    expect(line()?.textContent).toContain('No Security License record on file')
  })

  it('unknown (loader error) and absent prop render nothing', () => {
    render(tab('2031-03-01', { known: false }))
    expect(line()).toBeNull()
    cleanup()
    render(tab('2031-03-01'))
    expect(line()).toBeNull()
  })

  it('has no input of its own: the saved form fields are unchanged', () => {
    render(tab('2031-03-01', rec('2026-03-01', '2031-03-01')))
    expect(line()!.querySelector('input')).toBeNull()
    expect(document.querySelector('input[name="license_expiry_date_original"]')).not.toBeNull()
  })
})

describe('mismatch hint', () => {
  it('shows when both dates are known and differ, pointing at the sync button', () => {
    render(tab('2030-01-01', rec('2026-03-01', '2031-03-01')))
    expect(hint()?.textContent).toContain('The record says March 1, 2031')
    expect(hint()?.textContent).toContain('Sync licence from this record')
    expect(hint()!.querySelector('a')!.getAttribute('href')).toBe('/dashboard/admin/human-resources/employees/emp-1?tab=documents')
  })

  it('hidden when the dates agree', () => {
    render(tab('2031-03-01', rec('2026-03-01', '2031-03-01')))
    expect(hint()).toBeNull()
  })

  it('hidden when the licence on file is unknown', () => {
    render(tab(null, rec('2026-03-01', '2031-03-01')))
    expect(hint()).toBeNull()
  })

  it('hidden when the record has no expiry', () => {
    render(tab('2031-03-01', rec('2026-03-01', null)))
    expect(hint()).toBeNull()
  })

  it('hidden for no record and for an unknown read', () => {
    render(tab('2031-03-01', { known: true, record: null }))
    expect(hint()).toBeNull()
    cleanup()
    render(tab('2031-03-01', { known: false }))
    expect(hint()).toBeNull()
  })
})
