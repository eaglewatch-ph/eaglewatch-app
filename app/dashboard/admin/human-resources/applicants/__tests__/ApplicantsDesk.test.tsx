// @vitest-environment jsdom
// HR's Applicants page, mounted with the real queue shell, file panel and poll loop: what breaks here is wiring.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { DayRow } from '@/lib/applicants/load'

const { safeRefresh, actions, toastError } = vi.hoisted(() => ({
  safeRefresh: vi.fn(async (options?: { skipIf?: () => boolean }) => (options?.skipIf?.() ? 'skipped' : 'refreshed')),
  toastError: vi.fn(),
  actions: {
    readLineVersion: vi.fn(),
    callNextApplicant: vi.fn(),
    callApplicant: vi.fn(),
    searchApplicants: vi.fn(),
    loadApplicantFile: vi.fn(),
    moveApplicantInLine: vi.fn(),
    setApplicantStage: vi.fn(),
    saveApplicantInterview: vi.fn(),
    updateApplicantDetails: vi.fn(),
    addApplicant: vi.fn(),
    readLineSettings: vi.fn(),
    saveLineSettings: vi.fn(),
  },
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/human-resources/applicants',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: () => false }))
vi.mock('../actions', () => actions)
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))

import ApplicantsDesk from '../ApplicantsDesk'

const TODAY = '2026-12-31'

const row: DayRow = {
  visitId: 'visit-1', applicantId: 'person-1', number: 7, firstName: 'Sample', lastName: 'Applicant', name: 'Sample Applicant',
  position: 'security_guard', line: 'waiting', table: null, cameBack: false, secondInterview: false,
  signedUpAt: '2026-12-31T01:00:00Z', calledAt: null, stage: 'new', stageAtClose: null, lacking: [], proposedPost: null, rev: 1,
}

const file = {
  details: {
    id: 'person-1', source: 'walk_in', firstName: 'Sample', lastName: 'Applicant', cell: '09000000001', position: 'security_guard',
    stage: 'new', stageReason: null, lacking: [], proposedPost: null, lastVisitDate: TODAY, rev: 1, createdAt: '2026-12-31T01:00:00Z',
  },
  visits: [{
    id: 'visit-1', date: TODAY, number: 7, line: 'waiting', table: null, secondInterview: false, cameBack: false,
    signedUpAt: '2026-12-31T01:00:00Z', calledAt: null, startedAt: null, finishedAt: null, calledByName: null, stageAtClose: null,
  }],
  interviews: [], history: [], samePerson: [], employeeMatches: [],
}

const version = (v: string, day = TODAY) => ({ ok: true, data: { day, version: v } })

function mount(props: Partial<Parameters<typeof ApplicantsDesk>[0]> = {}) {
  return render(
    <ApplicantsDesk view="today" today={TODAY} date={TODAY} rows={[row]} counts={null} failed={false} version="v1" canEdit {...props} />,
  )
}

/** Let promises settle and `ms` of the poll's clock pass. */
const wait = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
const click = async (name: string | RegExp) => {
  fireEvent.click(screen.getAllByRole('button', { name })[0])
  await wait()
}

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  safeRefresh.mockClear()
  toastError.mockClear()
  Object.values(actions).forEach((fn) => fn.mockReset())
  actions.readLineVersion.mockResolvedValue(version('v1'))
  actions.loadApplicantFile.mockResolvedValue({ ok: true, data: file })
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('view-only', () => {
  // would catch: a view-only user offered a button the database then refuses, or locked out of reading a file
  it('has no changing control, and Open still shows the file', async () => {
    mount({ canEdit: false })
    for (const name of [/^Call/, 'Add applicant', 'Line settings']) expect(screen.queryByRole('button', { name })).toBeNull()

    await click('Open number 007')
    expect(screen.getByText(/Cell: 09000000001/)).toBeDefined()
    for (const name of ['Edit', 'Passed', 'Failed', 'Save notes']) expect(screen.queryByRole('button', { name })).toBeNull()
  })
})

describe('the 15-second check', () => {
  // would catch: a page that reloads itself every 15 seconds, or never
  it('refreshes once for a changed version and not for an unchanged one', async () => {
    mount()
    await wait(15_000)
    expect(safeRefresh).not.toHaveBeenCalled()

    actions.readLineVersion.mockResolvedValue(version('v2'))
    await wait(15_000)
    await wait(15_000)
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  // would catch: fresh rows landing under an interviewer's open file, or the change being forgotten after it closes
  it('waits while a file is open and refreshes when it closes', async () => {
    mount()
    await click('Open number 007')
    actions.readLineVersion.mockResolvedValue(version('v2'))
    await wait(15_000)
    expect(safeRefresh).not.toHaveBeenCalled()

    await click('Close')
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  // would catch: a page left open overnight keeping yesterday's date because the version did not move
  it('refreshes on a new day even when the version is the same', async () => {
    mount()
    actions.readLineVersion.mockResolvedValue(version('v1', '2027-01-01'))
    await wait(15_000)
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })
})

describe('another date', () => {
  // would catch: a past day regrouped by today's statuses, so the list no longer agrees with its counts
  it('groups by the status at 11:55 PM and shows the later one beside it', () => {
    mount({ view: 'date', date: '2026-12-30', rows: [{ ...row, stage: 'passed', stageAtClose: 'new' }] })
    expect(document.getElementById('queue-section-new')).not.toBeNull()
    expect(document.getElementById('queue-section-passed')).toBeNull()
    expect(screen.getAllByText('now: Passed').length).toBeGreaterThan(0)
  })
})

describe('writes', () => {
  // would catch: "that table is busy" without saying with whom, or a refusal shown as a success
  it('names the number at a busy table', async () => {
    window.localStorage.setItem('ewi.applicants.myTable', '3')
    actions.callNextApplicant.mockResolvedValue({ ok: true, data: { result: 'table_busy', number: 4 } })
    mount()
    await click('Call next')
    expect(actions.callNextApplicant).toHaveBeenCalledWith(3)
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('004'))
  })

  // would catch: Failed sent with no reason, which the database refuses after HR thinks it is done
  it('cannot save Failed without a reason', async () => {
    mount()
    await click('Open number 007')
    await click('Failed')
    const save = screen.getByRole('button', { name: 'Save status' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    fireEvent.change(screen.getByRole('textbox', { name: 'Reason' }), { target: { value: '   ' } })
    expect(save.disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Reason' }), { target: { value: 'Did not meet the requirements' } })
    expect(save.disabled).toBe(false)
  })
})
