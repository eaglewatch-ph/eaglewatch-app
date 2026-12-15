import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/admin/human-resources/employees/e1',
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))
vi.mock('../offenses/OffenseForm', () => ({ default: () => <div>offense form</div> }))
vi.mock('../offenses/DeleteOffenseButton', () => ({ default: () => null }))
vi.mock('../awol-cases/NoticePdfLink', () => ({ default: () => null }))
// The four server tabs read through their queries; each test sets what the read returns (null = failed).
const reads = vi.hoisted(() => ({ work: vi.fn(), appraisals: vi.fn(), bi: vi.fn(), uniform: vi.fn() }))
vi.mock('../work-experience/queries', () => ({ listWorkExperience: reads.work }))
vi.mock('../appraisals/queries', () => ({ listAppraisals: reads.appraisals }))
vi.mock('../background-investigation/queries', () => ({ listBackgroundInvestigations: reads.bi }))
vi.mock('../uniform-releases/queries', () => ({ listUniformReleases: reads.uniform }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/episodes/load', () => ({ loadEmployeeEpisodes: async () => [] }))
vi.mock('@/components/admin/profile/EmploymentHistoryTimeline', () => ({ default: () => <div>episodes timeline</div> }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-14' }))
vi.mock('../work-experience/WorkExperienceForm', () => ({ default: () => <div>work experience form</div> }))
vi.mock('../appraisals/AppraisalForm', () => ({ default: () => <div>appraisal form</div> }))
vi.mock('../background-investigation/BackgroundInvestigationForm', () => ({ default: () => <div>background investigation form</div> }))
vi.mock('../uniform-releases/UniformReleaseForm', () => ({ default: () => <div>uniform release form</div> }))

import OffensesTab from '../offenses/OffensesTab'
import AwolCasesTab from '../awol-cases/AwolCasesTab'
import WorkExperienceTab from '../work-experience/WorkExperienceTab'
import AppraisalsTab from '../appraisals/AppraisalsTab'
import BackgroundInvestigationTab from '../background-investigation/BackgroundInvestigationTab'
import UniformReleasesTab from '../uniform-releases/UniformReleasesTab'

afterEach(cleanup)

const tabProps = { employeeId: 'e1', canEdit: true, showForm: true, editRow: null }

// Failure caught: a failed offenses read came back as [], so the tab said "No offenses on record." / "No warnings on record." with a count of 0.
describe('OffensesTab', () => {
  it('deny: a failed read (rows null) shows the alert, not the empty sentences, a count or the add form', () => {
    render(<OffensesTab {...tabProps} rows={null} />)
    expect(screen.getByText("Couldn't load the offenses and warnings")).toBeTruthy()
    expect(screen.queryByText('No offenses on record.')).toBeNull()
    expect(screen.queryByText('No warnings on record.')).toBeNull()
    expect(screen.queryByText('(0)')).toBeNull()
    expect(screen.queryByText('offense form')).toBeNull()
  })
  it('allow: a good empty read still says there is nothing, with no alert', () => {
    render(<OffensesTab {...tabProps} rows={[]} />)
    expect(screen.getByText('No offenses on record.')).toBeTruthy()
    expect(screen.getByText('No warnings on record.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

const awolProps = { cases: [], priorCount: 0, guardId: 'e1', resolverNames: {}, canViewLetters: false }

// Failure caught: the page ignored the error on the awol_cases / ias_records reads, so a failed read said "No AWOL cases on record."
// and dropped the repeat-AWOL badge (wrong data).
describe('AwolCasesTab', () => {
  it('deny: a failed read shows the alert, not "No AWOL cases on record."', () => {
    render(<AwolCasesTab {...awolProps} loadFailed />)
    expect(screen.getByText("Couldn't load the AWOL cases")).toBeTruthy()
    expect(screen.queryByText('No AWOL cases on record.')).toBeNull()
  })
  it('allow: a good empty read still says there are no cases, with no alert', () => {
    render(<AwolCasesTab {...awolProps} />)
    expect(screen.getByText('No AWOL cases on record.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
  // Failure caught: the tab cut timestamptz values with .slice(0, 10), so a case confirmed at 17:30 UTC (1:30 am in Manila, March 2) showed March 1.
  it('shows a case confirmed 2026-03-01T17:30Z on its Manila day, March 2', () => {
    const c = {
      id: 'c1', isOpen: true, statusLabel: 'Open', outcome: null, closingMovementId: null, confirmedAt: '2026-03-01T17:30:00Z', closedAt: null,
      openedAt: '2026-02-20T01:00:00Z', lastDutyDate: '2026-02-18', aoControlNo: null, reasonLabel: null, detectionReason: null,
      currentSequence: 0, notices: [], bounced: false,
    }
    render(<AwolCasesTab {...awolProps} cases={[c]} />)
    expect(screen.getByText('March 2, 2026')).toBeTruthy()
    expect(screen.queryByText(/March 1, 2026/)).toBeNull()
  })
})

// Failure caught: these four queries threw on an error (blanking the whole admin page) or, on a network failure with no error object,
// came back [] so the tab said "No … on file." with a "(0)" count and an Add form for a list that never loaded.
describe.each([
  { name: 'WorkExperienceTab', read: reads.work, Tab: WorkExperienceTab, extra: { currentEmployeeId: 'e1' }, what: 'the work experience records', empty: 'No prior work experience on file.', form: 'work experience form' },
  { name: 'AppraisalsTab', read: reads.appraisals, Tab: AppraisalsTab, extra: {}, what: 'the appraisals', empty: 'No appraisals on file.', form: 'appraisal form' },
  { name: 'BackgroundInvestigationTab', read: reads.bi, Tab: BackgroundInvestigationTab, extra: {}, what: 'the background investigations', empty: 'No background investigation on file.', form: 'background investigation form' },
  { name: 'UniformReleasesTab', read: reads.uniform, Tab: UniformReleasesTab, extra: {}, what: 'the uniform releases', empty: 'No uniform items issued.', form: 'uniform release form' },
])('$name', ({ read, Tab, extra, what, empty, form }) => {
  const props = { employeeId: 'e1', showForm: true, ...extra } as never
  it('deny: a failed read (null) shows the alert, not the empty sentence, a count or the add form', async () => {
    read.mockResolvedValue(null)
    render(await Tab(props))
    expect(screen.getByText(`Couldn't load ${what}`)).toBeTruthy()
    expect(screen.queryByText(empty)).toBeNull()
    expect(screen.queryByText('(0)')).toBeNull()
    expect(screen.queryByText(form)).toBeNull()
  })
  it('allow: a good empty read still says there is nothing, with the count and no alert', async () => {
    read.mockResolvedValue([])
    render(await Tab(props))
    expect(screen.getByText(empty)).toBeTruthy()
    expect(screen.getByText('(0)')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
