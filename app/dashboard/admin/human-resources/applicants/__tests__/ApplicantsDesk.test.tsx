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

describe('a lost answer to "Add applicant"', () => {
  // would catch: the retry sending a different choice under the same request id, which the database answers "invalid",
  // so HR reads "did not go through" for an add that landed
  it('sends the same choice again', async () => {
    actions.addApplicant
      .mockResolvedValueOnce({
        ok: true,
        data: { result: 'exists', canAddNew: true, matches: [{ id: 'person-2', name: 'Sample Applicant', position: 'security_guard', lastVisitDate: null }] },
      })
      .mockRejectedValueOnce(new Error('lost'))
      .mockResolvedValue({ ok: true, data: { result: 'ok', applicantId: 'person-2', visitId: 'visit-9', number: 9, day: TODAY, rev: 2 } })
    mount()
    await click('Add applicant')
    fireEvent.change(screen.getByRole('textbox', { name: 'First name' }), { target: { value: 'Sample' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Last name' }), { target: { value: 'Applicant' } })
    fireEvent.click(screen.getByRole('checkbox', { name: '18 or older' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Read and agreed to the privacy notice' }))
    await click('Add to the line')
    await click('Use this person')
    await click(/^(Add to the line|Try again)$/)

    const [, first, retry] = actions.addApplicant.mock.calls.map(([input]) => input)
    expect(first.existingId).toBe('person-2')
    expect(retry).toEqual(first)
  })
})

/** The dialog with a sendable applicant typed in. */
const fillAddDialog = async () => {
  await click('Add applicant')
  fireEvent.change(screen.getByRole('textbox', { name: 'First name' }), { target: { value: 'Sample' } })
  fireEvent.change(screen.getByRole('textbox', { name: 'Last name' }), { target: { value: 'Applicant' } })
  fireEvent.click(screen.getByRole('checkbox', { name: '18 or older' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'Read and agreed to the privacy notice' }))
}

describe('"Add applicant" on its way', () => {
  // would catch: an edit made while the request is out leaving a locked form whose retry is disabled, so the only way out
  // is to close it and lose the request id
  it('locks the form, and the retry of a lost answer is never blocked', async () => {
    let lose: (reason: Error) => void = () => {}
    actions.addApplicant.mockImplementationOnce(() => new Promise((_, reject) => { lose = reject }))
    actions.addApplicant.mockResolvedValue({ ok: true, data: { result: 'ok', applicantId: 'person-2', visitId: 'visit-9', number: 9, day: TODAY, rev: 1 } })
    mount()
    await fillAddDialog()
    await click('Add to the line')
    const firstName = screen.getByRole('textbox', { name: 'First name' })
    const locked = firstName.matches(':disabled')
    fireEvent.change(firstName, { target: { value: '' } }) // an edit that got through anyway
    await act(async () => lose(new Error('lost')))
    await wait()
    await click('Try again')

    expect(actions.addApplicant).toHaveBeenCalledTimes(2)
    expect(actions.addApplicant.mock.calls[1]).toEqual(actions.addApplicant.mock.calls[0])
    expect(locked).toBe(true)
  })
})

const notes = (over: object = {}) => ({
  id: 'set-1', visitId: 'visit-1', visitDate: TODAY, mine: true, interviewerName: 'Sample Interviewer', training: null,
  impression: 'Saved on the other device', topSubjects: [], recommendation: null, uniformComplete: null, rev: 1,
  updatedAt: '2026-12-31T02:00:00Z', ...over,
})
const impression = () => screen.getByRole('textbox', { name: 'Impression' }) as HTMLTextAreaElement
const typeImpression = (value: string) => fireEvent.change(impression(), { target: { value } })

describe('editing details someone else is changing', () => {
  const theirs = { ...file, details: { ...file.details, cell: '09000000002', rev: 2 } }

  // would catch: a second Save writing this form's old cell number over the other person's new one
  it('closes the form and shows the new record after "changed"', async () => {
    actions.updateApplicantDetails.mockResolvedValue({ ok: true, data: { result: 'changed' } })
    mount()
    await click('Open number 007')
    await click('Edit')
    actions.loadApplicantFile.mockResolvedValue({ ok: true, data: theirs })
    await click('Save details')

    expect(screen.queryByRole('button', { name: 'Save details' })).toBeNull()
    expect(screen.getByText(/Cell: 09000000002/)).toBeDefined()
    expect(screen.getByText(/Someone else just changed this/)).toBeDefined()
  })

  // would catch: the same overwrite with no refusal at all, when another write re-reads the file under the open form
  it('saves against the record the form was opened from', async () => {
    actions.saveApplicantInterview.mockResolvedValue({ ok: true, data: { result: 'ok', rev: 1 } })
    actions.updateApplicantDetails.mockResolvedValue({ ok: true, data: { result: 'changed' } })
    mount()
    await click('Open number 007')
    await click('Edit')
    actions.loadApplicantFile.mockResolvedValue({ ok: true, data: theirs })
    await click('Save notes')
    await click('Save details')
    expect(actions.updateApplicantDetails).toHaveBeenCalledWith(expect.objectContaining({ rev: 1 }))
  })
})

describe('interview notes being typed', () => {
  // would catch: a second Save replacing notes HR never saw, or the typed text lost while showing them
  it('shows the stored notes after "changed" and replaces them only when asked', async () => {
    actions.saveApplicantInterview.mockResolvedValue({ ok: true, data: { result: 'changed' } })
    mount()
    await click('Open number 007')
    typeImpression('Mine')
    actions.loadApplicantFile.mockResolvedValue({ ok: true, data: { ...file, interviews: [notes()] } })
    await click('Save notes')

    expect(screen.getByText(/Saved on the other device/)).toBeDefined()
    expect(impression().value).toBe('Mine')
    // Enter in a box submits the form: that must not replace them either
    fireEvent.submit(impression().closest('form')!)
    await wait()
    expect(actions.saveApplicantInterview.mock.calls.slice(1).every(([input]) => input.rev === 0)).toBe(true)

    actions.saveApplicantInterview.mockResolvedValue({ ok: true, data: { result: 'ok', rev: 2 } })
    await click('Replace saved notes with mine')
    expect(actions.saveApplicantInterview).toHaveBeenLastCalledWith(expect.objectContaining({ rev: 1, impression: 'Mine' }))
  })

  const reread = (...interviews: object[]) => actions.loadApplicantFile.mockResolvedValue({ ok: true, data: { ...file, interviews } })
  const lastSent = () => actions.saveApplicantInterview.mock.calls.at(-1)![0]
  const replaceButton = () => screen.queryByRole('button', { name: 'Replace saved notes with mine' })

  // would catch: a Save after a lost answer replacing another device's notes that HR never saw
  it('shows different stored notes after a lost answer, on a save and on a replace', async () => {
    actions.saveApplicantInterview.mockRejectedValue(new Error('lost'))
    mount()
    await click('Open number 007')
    typeImpression('Mine')
    reread(notes())
    await click('Save notes')

    expect(screen.getByText(/Saved on the other device/)).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Save notes' })).toBeNull()

    // the replace itself is lost and did not land: theirs are still stored, so still shown and still to be chosen
    await click('Replace saved notes with mine')
    expect(lastSent()).toMatchObject({ rev: 1, impression: 'Mine' })
    expect(replaceButton()).not.toBeNull()

    // and when a lost replace did land, there is nothing left to choose
    reread(notes({ rev: 2, impression: 'Mine' }))
    await click('Replace saved notes with mine')
    expect(replaceButton()).toBeNull()
    await click('Save notes')
    expect(lastSent()).toMatchObject({ rev: 2 })
  })

  // would catch: a re-read matching an older lost save, so a plain Save overwrites what another device stored since
  it('takes only the rev it sent plus one as its own save', async () => {
    const recommend = (value: string) =>
      fireEvent.change(screen.getByRole('combobox', { name: /^Recommendation/ }), { target: { value } })
    actions.saveApplicantInterview.mockRejectedValue(new Error('lost'))
    mount()
    await click('Open number 007')
    recommend('pass')
    reread(notes({ impression: null, recommendation: 'pass' }))
    await click('Save notes')
    recommend('fail')
    // this one landed as rev 2, and another device saved Pass again as rev 3 before the re-read
    reread(notes({ impression: null, recommendation: 'pass', rev: 3 }))
    await click('Save notes')
    expect(lastSent()).toMatchObject({ rev: 1, recommendation: 'fail' })

    expect(replaceButton()).not.toBeNull()
    expect(screen.queryByRole('button', { name: 'Save notes' })).toBeNull()
    fireEvent.submit(impression().closest('form')!)
    await wait()
    expect(actions.saveApplicantInterview).toHaveBeenCalledTimes(2)
    await click('Replace saved notes with mine')
    expect(lastSent()).toMatchObject({ rev: 3, recommendation: 'fail' })
  })

  // would catch: HR's own save, lost on the way back, then reported as somebody else's or refused for ever
  it('saves on top of its own lost save, with what was typed since', async () => {
    actions.saveApplicantInterview.mockRejectedValue(new Error('lost'))
    mount()
    await click('Open number 007')
    typeImpression(' Mine ')
    await click('Save notes') // did not land: no stored notes
    await click('Save notes')
    expect(lastSent()).toMatchObject({ rev: 0 })

    // this one did, and the re-read after it fails
    actions.loadApplicantFile.mockResolvedValue({ error: 'no file' })
    await click('Save notes')
    typeImpression('Mine and more')
    actions.saveApplicantInterview.mockResolvedValue({ ok: true, data: { result: 'changed' } })
    reread(notes({ impression: 'Mine' }))
    await click('Save notes')

    expect(screen.queryByText(/Someone else/)).toBeNull()
    expect(replaceButton()).toBeNull()
    actions.saveApplicantInterview.mockResolvedValue({ ok: true, data: { result: 'ok', rev: 2 } })
    await click('Save notes')
    expect(lastSent()).toMatchObject({ rev: 1, impression: 'Mine and more' })
    expect(screen.getByText('Notes saved.')).toBeDefined()
  })

  // would catch: keystrokes made while the save was on its way thrown away, with no warning on closing
  it('keeps what was typed while a save was on its way, as unsaved', async () => {
    let answer: (value: unknown) => void = () => {}
    actions.saveApplicantInterview.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    actions.saveApplicantInterview.mockResolvedValue({ ok: true, data: { result: 'ok', rev: 2 } })
    mount()
    await click('Open number 007')
    typeImpression('First part')
    await click('Save notes')
    typeImpression('First part and more')
    await act(async () => answer({ ok: true, data: { result: 'ok', rev: 1 } }))
    await wait()

    expect(impression().value).toBe('First part and more')
    await click('Close')
    await act(async () => void (await vi.dynamicImportSettled())) // the confirm box is loaded on first use
    expect(screen.getByText('Leave without saving your notes?')).toBeDefined()
    await click('Cancel')
    await click('Save notes')
    expect(actions.saveApplicantInterview).toHaveBeenLastCalledWith(expect.objectContaining({ rev: 1, impression: 'First part and more' }))
  })

  // would catch: the applicant registering today swapping the form to the new visit, dropping the draft unasked
  it('stays on its visit when a new one arrives', async () => {
    const earlier = { ...file.visits[0], id: 'visit-0', date: '2026-12-29', line: 'done' }
    actions.loadApplicantFile.mockResolvedValue({ ok: true, data: { ...file, visits: [earlier] } })
    actions.updateApplicantDetails.mockResolvedValue({ ok: true, data: { result: 'ok', rev: 2 } })
    actions.saveApplicantInterview.mockResolvedValue({ ok: true, data: { result: 'ok', rev: 1 } })
    mount()
    await click('Open number 007')
    typeImpression('About the earlier visit')
    actions.loadApplicantFile.mockResolvedValue({ ok: true, data: { ...file, visits: [file.visits[0], earlier] } })
    await click('Edit')
    await click('Save details')

    expect(impression().value).toBe('About the earlier visit')
    await click('Save notes')
    expect(actions.saveApplicantInterview).toHaveBeenCalledWith(expect.objectContaining({ visitId: 'visit-0' }))
  })
})
