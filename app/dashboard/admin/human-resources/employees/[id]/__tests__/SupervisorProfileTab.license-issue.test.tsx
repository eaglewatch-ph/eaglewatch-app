import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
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

// A failed supervisor_profiles / employee_training_entries read must never leave a Save in front of a blank form.
describe('failed reads', () => {
  const failedTab = (extra: Partial<React.ComponentProps<typeof SupervisorProfileTab>>) => (
    <SupervisorProfileTab
      employeeId="emp-1" licenseExpiryDate={null} profile={null} detachmentId={null}
      canEdit today="2026-11-05" {...extra}
    />
  )

  // Catches: the trainings read failing, the form showing "No training records yet", and Save running its
  // delete-then-insert over the real trainings (or Save blanking the real profile after a failed profile read).
  it('a failed profile or training read shows the alert and no form and no Save', () => {
    render(failedTab({ readFailed: true }))
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the supervisor profile")
    expect(screen.queryByRole('button', { name: 'Save Supervisor Profile' })).toBeNull()
    expect(document.querySelector('form')).toBeNull()
    expect(screen.queryByText('+ Add training')).toBeNull()
  })

  // Catches: Retry on a failed training read refreshing the server props while the mounted tab keeps its empty training
  // state, so the recovered form shows no trainings and Save's delete-then-insert wipes every real training.
  it('a read that recovers after a failure re-seeds the trainings from the good read', () => {
    const { rerender } = render(failedTab({ readFailed: true, trainings: [] }))
    rerender(failedTab({ readFailed: false, trainings: [{ name: 'Crowd control', completed_date: '2026-03-01' }] }))
    const names = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="training_names"]')).map((i) => i.value)
    const dates = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="training_dates"]')).map((i) => i.value)
    expect(names).toEqual(['Crowd control'])
    expect(dates).toEqual(['2026-03-01'])
  })

  it('a good read still shows the form with Save', () => {
    render(failedTab({}))
    expect(screen.getByRole('button', { name: 'Save Supervisor Profile' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // Catches: a failed count read shown as "0 RBTDs filed" / "0 violations", as if they were facts.
  it('failed compliance counts show an alert, not zero tiles', () => {
    render(failedTab({ complianceStats: { total: 0, disciplineCases: 0, rate: 0, crosscheckViolations: 0, crosscheckAwaiting: 0, failed: true } }))
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the compliance counts")
    expect(screen.queryByText('RBTDs filed')).toBeNull()
    expect(screen.queryByText('Crosscheck violations')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save Supervisor Profile' })).toBeTruthy()
  })

  it('good compliance counts show the tiles', () => {
    render(failedTab({ complianceStats: { total: 3, disciplineCases: 1, rate: 33 } }))
    expect(screen.getByText('RBTDs filed')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // Catches: a failed assignments read claiming "assign this supervisor to a detachment first".
  it('a failed sites read says so and keeps Promotion Order off with that reason', () => {
    render(failedTab({ sitesFailed: true, detachmentId: 'd1' }))
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the assigned sites")
    expect((screen.getByRole('button', { name: 'Promotion Order' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText("Couldn't load the assigned sites")).toBeTruthy()
    expect(screen.queryByText('Assign this supervisor to a detachment first')).toBeNull()
  })
})
