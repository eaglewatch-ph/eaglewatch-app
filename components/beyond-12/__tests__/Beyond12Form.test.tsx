/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const mocks = vi.hoisted(() => ({
  fileBeyond12: vi.fn(),
  updateBeyond12: vi.fn(),
  searchBeyond12Guards: vi.fn(),
  push: vi.fn(),
  fallback: vi.fn(),
}))
vi.mock('@/lib/beyond-12/actions', () => ({
  fileBeyond12: mocks.fileBeyond12, updateBeyond12: mocks.updateBeyond12, searchBeyond12Guards: mocks.searchBeyond12Guards,
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push, refresh: vi.fn() }) }))
vi.mock('@/lib/offline/submit-with-offline-fallback', () => ({ submitWithOfflineFallback: mocks.fallback }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({ useSubmitTelemetry: () => () => ({ set: vi.fn(), flush: vi.fn() }) }))

import Beyond12Form, { type Beyond12EditValues } from '../Beyond12Form'
import { writeDraft } from '@/lib/forms/draft-storage'

const DET = '11111111-1111-4111-8111-111111111111'
const OTHER_DET = '99999999-9999-4999-8999-999999999999'
const GUARD = '22222222-2222-4222-8222-222222222222'
const GUARD_TWO = '77777777-7777-4777-8777-777777777777'
const ROSTER = [{ id: GUARD, full_name: 'Synthetic Mendoza', guard_code: 'G-001' }]

function renderForm(over: Partial<React.ComponentProps<typeof Beyond12Form>> = {}) {
  return render(
    <Beyond12Form mode="new" detachmentId={DET} detachmentName="Synthetic Site" userId="u1" rosterGuards={ROSTER}
      defaultReportedBy="Synthetic Supervisor" todayPht="2026-11-14" {...over} />,
  )
}
const el = (id: string) => document.getElementById(id) as HTMLInputElement
const set = (id: string, value: string) => fireEvent.change(el(id), { target: { value } })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

/** The guide's night example, filled in. */
function fillNightExample() {
  fireEvent.click(screen.getByLabelText('Night shift'))
  set('guard_id', GUARD)
  set('post_assigned', 'EDSA Peri. Roving (Sierra-3)')
  set('regular_end_time', '07:00')
  set('time_out_time', '07:34')
  set('recalled_at_time', '07:16')
  set('recalled_time_in_time', '07:34')
  set('recalled_duty_end_time', '19:00')
  fireEvent.click(screen.getByLabelText('Yes'))
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  // default: behave like the real helper's online path (run the form's own submit)
  mocks.fallback.mockImplementation(async (opts: { online: () => Promise<unknown> }) => { await opts.online(); return { queued: false } })
  mocks.fileBeyond12.mockResolvedValue({})
  mocks.searchBeyond12Guards.mockResolvedValue([])
})
afterEach(cleanup)

describe('Beyond12Form', () => {
  it('switching to Unmanned Post hides the regular end and shows unmanned-from', () => {
    renderForm()
    expect(el('regular_end_time')).toBeTruthy()
    expect(document.getElementById('unmanned_from_time')).toBeNull()
    fireEvent.click(screen.getByLabelText('Unmanned Post'))
    expect(document.getElementById('regular_end_time')).toBeNull()
    expect(el('unmanned_from_time')).toBeTruthy()
    expect(screen.getByText('Covering guard (if any)')).toBeTruthy()
  })

  it('the night example (07:00 end, 07:34 out, 07:34 in, 19:00 duty end) shows the durations and suggests the right days', () => {
    renderForm()
    fillNightExample()
    expect(screen.getByText('Time Extended: 34 min')).toBeTruthy()
    expect(screen.getByText('No. of Hours Duty: 11 hrs 26 min')).toBeTruthy()
    // night shift ending before noon: the regular end is on the day AFTER the incident date; the later moments follow it
    expect(el('regular_end_date').value).toBe('2026-11-15')
    expect(el('time_out_date').value).toBe('2026-11-15')
    expect(el('recalled_duty_end_date').value).toBe('2026-11-15')
  })

  it('a recall at 06:50, before the 07:00 regular end, stays on the regular end\'s day (R2-4)', () => {
    renderForm()
    fillNightExample()
    set('recalled_at_time', '06:50')
    expect(el('recalled_at_date').value).toBe('2026-11-15')
  })

  it('a date the supervisor changed by hand is never rewritten', () => {
    renderForm()
    fillNightExample()
    set('time_out_date', '2026-11-16')
    set('regular_end_time', '07:05')
    expect(el('time_out_date').value).toBe('2026-11-16')
  })

  it('the duty end defaults to the regular end + 12 hours until the supervisor sets it', () => {
    renderForm()
    fireEvent.click(screen.getByLabelText('Night shift'))
    set('regular_end_time', '07:00')
    expect(el('recalled_duty_end_time').value).toBe('19:00')
    expect(el('recalled_duty_end_date').value).toBe('2026-11-15')
  })

  it('Save as Final with details missing is blocked on the form, names the fields and sends nothing', () => {
    renderForm()
    click('Save as Final')
    expect(mocks.fileBeyond12).not.toHaveBeenCalled()
    expect(el('time_out_time').getAttribute('aria-invalid')).toBe('true')
    expect(screen.getAllByText('Needed for Final').length).toBeGreaterThan(3)
    expect(screen.getByRole('alert').textContent).toMatch(/Some details needed for Final are missing: .*Time out/)
  })

  it('Save as Initial without a guard is blocked on the form: the database refuses it at every stage, so it must not be queued (R1-B4)', async () => {
    renderForm()
    click('Save as Initial')
    expect(mocks.fileBeyond12).not.toHaveBeenCalled()
    expect(mocks.fallback).not.toHaveBeenCalled()
    expect(el('guard_id').getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById('guard_id_note')?.textContent).toBe('Needed to save this report')
    expect(screen.getByRole('alert').textContent).toBe('Some details need fixing: Guard.')
  })

  it('Save as Initial without a date is blocked the same way, naming the Date field (R1-B4)', async () => {
    renderForm()
    set('guard_id', GUARD)
    set('incident_date', '')
    click('Save as Initial')
    expect(mocks.fallback).not.toHaveBeenCalled()
    expect(el('incident_date').getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById('incident_date_note')?.textContent).toBe('Needed to save this report')
    expect(screen.getByRole('alert').textContent).toBe('Some details need fixing: Date.')
  })

  it('a complete Final goes to the action once with the stage, the detachment and one attempt id', async () => {
    renderForm()
    fillNightExample()
    // pick the recalled guard through the search
    mocks.searchBeyond12Guards.mockResolvedValue([
      { id: '33333333-3333-4333-8333-333333333333', full_name: 'Synthetic Garcia', guard_code: 'G-002', detachment_id: OTHER_DET, detachment_name: 'Elsewhere', in_detachment: false },
    ])
    fireEvent.change(el('recalled_guard_search'), { target: { value: 'Garc' } })
    fireEvent.click(await screen.findByRole('button', { name: /Synthetic Garcia/ }, { timeout: 2000 }))
    expect(screen.getByText('Synthetic Garcia (G-002)')).toBeTruthy()
    click('Save as Final')
    await waitFor(() => expect(mocks.fileBeyond12).toHaveBeenCalledTimes(1))
    const fd = mocks.fileBeyond12.mock.calls[0][1] as FormData
    expect(fd.get('stage')).toBe('final')
    expect(fd.get('detachment_id')).toBe(DET)
    expect(fd.get('recalled_guard_id')).toBe('33333333-3333-4333-8333-333333333333')
    expect(fd.get('regular_end_date')).toBe('2026-11-15')
    expect(mocks.fallback.mock.calls[0][0].clientSubmissionId).toBe(fd.get('client_submission_id'))
  })

  it('the guard search shows "Other detachment" for a guard on another site', async () => {
    renderForm()
    mocks.searchBeyond12Guards.mockResolvedValue([
      { id: '33333333-3333-4333-8333-333333333333', full_name: 'Synthetic Garcia', guard_code: null, detachment_id: OTHER_DET, detachment_name: 'Elsewhere', in_detachment: false },
    ])
    fireEvent.change(el('recalled_guard_search'), { target: { value: 'Garc' } })
    expect(await screen.findByText('Other detachment: Elsewhere', {}, { timeout: 2000 })).toBeTruthy()
    expect(mocks.searchBeyond12Guards).toHaveBeenCalledWith('Garc', DET)
  })

  it('does not search for fewer than 2 letters', async () => {
    renderForm()
    fireEvent.change(el('recalled_guard_search'), { target: { value: 'G' } })
    await new Promise((r) => setTimeout(r, 400))
    expect(mocks.searchBeyond12Guards).not.toHaveBeenCalled()
  })

  it('an invalid answer from the server marks the time out field', async () => {
    mocks.fileBeyond12.mockResolvedValue({ error: 'Some details needed for Final are missing: Time out.', code: 'invalid', missing: ['time_out_at'] })
    renderForm()
    set('guard_id', GUARD)
    click('Save as Initial')
    await waitFor(() => expect(el('time_out_time').getAttribute('aria-invalid')).toBe('true'))
    expect(screen.getByText('Needed for Final')).toBeTruthy()
  })

  it('a guard_moved answer flags the SELECTED guard with "pick a different guard", not "needed to save" (R2-F3)', async () => {
    mocks.fileBeyond12.mockResolvedValue({
      error: 'This guard is no longer on this detachment.', code: 'guard_moved', missing: ['guard_id'],
    })
    renderForm({ rosterGuards: [...ROSTER, { id: GUARD_TWO, full_name: 'Synthetic Reyes', guard_code: 'G-002' }] })
    set('guard_id', GUARD)
    click('Save as Initial')
    await waitFor(() => expect(el('guard_id').getAttribute('aria-invalid')).toBe('true'))
    expect(screen.getByText('Pick a different guard')).toBeTruthy()
    expect(screen.queryByText('Needed to save this report')).toBeNull()
    // R3-F3: choosing another guard answers the note, so the flag and the note go until the next save
    set('guard_id', GUARD_TWO)
    expect(el('guard_id').getAttribute('aria-invalid')).toBeNull()
    expect(el('guard_id').getAttribute('aria-describedby')).toBeNull()
    expect(screen.queryByText('Pick a different guard')).toBeNull()
  })

  it('picking another guard clears only the guard flag: a flagged time field stays flagged (R3-F3)', async () => {
    mocks.fileBeyond12.mockResolvedValue({
      error: 'x', code: 'invalid', missing: ['guard_id', 'time_out_at'],
    })
    renderForm({ rosterGuards: [...ROSTER, { id: GUARD_TWO, full_name: 'Synthetic Reyes', guard_code: 'G-002' }] })
    set('guard_id', GUARD)
    click('Save as Initial')
    await waitFor(() => expect(el('guard_id').getAttribute('aria-invalid')).toBe('true'))
    expect(el('time_out_time').getAttribute('aria-invalid')).toBe('true')
    set('guard_id', GUARD_TWO)
    expect(el('guard_id').getAttribute('aria-invalid')).toBeNull()
    expect(el('time_out_time').getAttribute('aria-invalid')).toBe('true')
  })

  it('an empty guard is still "needed to save" (R2-F3)', async () => {
    renderForm()
    click('Save as Initial')
    await waitFor(() => expect(el('guard_id').getAttribute('aria-invalid')).toBe('true'))
    expect(screen.getByText('Needed to save this report')).toBeTruthy()
  })

  it('a duplicate answer shows Open it and the override, which re-sends with allow_duplicate', async () => {
    mocks.fileBeyond12.mockResolvedValueOnce({ error: 'dup', code: 'duplicate', duplicateId: 'dup-1' })
    renderForm()
    set('guard_id', GUARD)
    click('Save as Initial')
    expect(await screen.findByText('A report for this guard on this date already exists.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open it' }).getAttribute('href')).toBe('/dashboard/reports/beyond-12-hours/dup-1')
    click('This is a different incident')
    await waitFor(() => expect(mocks.fileBeyond12).toHaveBeenCalledTimes(2))
    const fd = mocks.fileBeyond12.mock.calls[1][1] as FormData
    expect(fd.get('allow_duplicate')).toBe('1')
    expect(fd.get('stage')).toBe('initial')
  })

  it('the offline path queues the same attempt id under the beyond-12-supervisor form id and says so', async () => {
    mocks.fallback.mockImplementation(async (opts: { buildQueueItem: () => unknown }) => { opts.buildQueueItem(); return { queued: true } })
    renderForm()
    set('guard_id', GUARD)
    click('Save as Initial')
    expect(await screen.findByText('✓ Saved on this phone.')).toBeTruthy()
    const opts = mocks.fallback.mock.calls[0][0]
    expect(opts.formId).toBe('beyond-12-supervisor')
    const item = opts.buildQueueItem()
    expect(item.formId).toBe('beyond-12-supervisor')
    expect(item.payload).toContainEqual(['client_submission_id', opts.clientSubmissionId])
    expect(item.payload.find(([k]: [string]) => k === 'id')).toBeUndefined()
  })

  it('a redirect after the save navigates to the report', async () => {
    mocks.fallback.mockImplementation(async () => {
      throw Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;push;/dashboard/reports/beyond-12-hours/r1?sent=1;307;' })
    })
    renderForm()
    set('guard_id', GUARD)
    click('Save as Initial')
    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith('/dashboard/reports/beyond-12-hours/r1?sent=1'))
  })
})

describe('Beyond12Form — no replacement guard called (#524)', () => {
  const NONE = 'No guard was recalled'
  const WHY = 'Why did the guard stay longer?'
  const sent = () => mocks.fileBeyond12.mock.calls[0][1] as FormData

  it('"No" hides the recalled fields, asks for the reason by name, then sends the reason and no recalled values', async () => {
    renderForm()
    fillNightExample()
    fireEvent.click(screen.getByLabelText(NONE))
    expect(document.getElementById('recalled_at_time')).toBeNull()
    click('Save as Final')
    expect(mocks.fileBeyond12).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe('Some details needed for Final are missing: Reason.')
    fireEvent.change(screen.getByLabelText(WHY), { target: { value: 'Client asked the guard to stay' } })
    click('Save as Final')
    await waitFor(() => expect(mocks.fileBeyond12).toHaveBeenCalledTimes(1))
    expect(sent().get('reason')).toBe('Client asked the guard to stay')
    expect(sent().get('guard_recalled')).toBe('no')
    for (const k of ['recalled_guard_id', 'recalled_at_time', 'recalled_time_in_time', 'recalled_duty_end_time']) expect(sent().get(k), k).toBeNull()
  })

  it('switching back to Yes does not send the "why" answer, and a reason does not waive the recalled fields under Yes', async () => {
    renderForm()
    fillNightExample()
    fireEvent.click(screen.getByLabelText(NONE))
    fireEvent.change(screen.getByLabelText(WHY), { target: { value: 'Client asked the guard to stay' } })
    fireEvent.click(screen.getByLabelText('Yes, a guard was recalled'))
    expect((screen.getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('')
    set('reason', 'Relief did not arrive')
    set('recalled_at_time', '')
    set('recalled_time_in_time', '')
    set('recalled_duty_end_time', '')
    click('Save as Final')
    expect(mocks.fileBeyond12).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/Recalled guard/)
  })

  it('a Final with no recall and a reason reopens as "No"; an Initial with a reason opens as "Yes" (its recall may still be to follow)', () => {
    const saved: Beyond12EditValues = {
      id: 'x', updated_at: 'v', stage: 'final', report_type: 'beyond_12_hours', guard_id: GUARD, guard_name: 'Synthetic Mendoza', incident_date: '2026-11-14',
      shift: 'night', post_assigned: 'Gate 1', reason: 'Client asked the guard to stay', regular_end_at: null, time_out_at: null, recalled_guard_id: null,
      recalled_guard_name: null, recalled_at: null, recalled_time_in_at: null, recalled_duty_end_at: null, unmanned_from_at: null, hazard_pay: false, reported_by_name: null, no_guard_recalled: false,
    }
    renderForm({ mode: 'edit', initial: saved })
    expect((screen.getByLabelText(NONE) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText(WHY) as HTMLTextAreaElement).value).toBe('Client asked the guard to stay')
    cleanup()
    renderForm({ mode: 'edit', initial: { ...saved, stage: 'initial' } })
    expect((screen.getByLabelText(NONE) as HTMLInputElement).checked).toBe(false)
    expect((screen.getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('Client asked the guard to stay')
  })

  // FAILS IF the "No" saved on an Initial is forgotten: Complete as Final would open as "Yes" and ask for the recalled guard again
  it('an Initial saved as "No" opens as "No" with its reason, and Save as Final does not ask for the recalled fields (#564)', async () => {
    mocks.updateBeyond12.mockResolvedValue({})
    renderForm({ mode: 'edit', initial: {
      id: 'x', updated_at: 'v', stage: 'initial', report_type: 'beyond_12_hours', guard_id: GUARD, guard_name: 'Synthetic Mendoza', incident_date: '2026-11-14',
      shift: 'night', post_assigned: 'Gate 1', reason: 'Client asked the guard to stay', regular_end_at: '2026-11-14T23:00:00.000Z', time_out_at: '2026-11-14T23:34:00.000Z',
      recalled_guard_id: null, recalled_guard_name: null, recalled_at: null, recalled_time_in_at: null, recalled_duty_end_at: null, unmanned_from_at: null,
      hazard_pay: false, reported_by_name: null, no_guard_recalled: true,
    } })
    expect((screen.getByLabelText(NONE) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText(WHY) as HTMLTextAreaElement).value).toBe('Client asked the guard to stay')
    click('Save as Final')
    await waitFor(() => expect(mocks.updateBeyond12).toHaveBeenCalledTimes(1))
    const fd = mocks.updateBeyond12.mock.calls[0][1] as FormData
    expect(fd.get('guard_recalled')).toBe('no')
    expect(fd.get('reason')).toBe('Client asked the guard to stay')
    expect(fd.get('finalize')).toBe('1')
  })

  it('switching a saved no-recall Final to Yes does not carry its explanation into Reason (R1-B2)', async () => {
    mocks.updateBeyond12.mockResolvedValue({})
    mocks.searchBeyond12Guards.mockResolvedValue([
      { id: '33333333-3333-4333-8333-333333333333', full_name: 'Synthetic Garcia', guard_code: 'G-002', detachment_id: DET, detachment_name: 'Synthetic Site', in_detachment: true },
    ])
    renderForm({ mode: 'edit', initial: {
      id: 'x', updated_at: 'v', stage: 'final', report_type: 'beyond_12_hours', guard_id: GUARD, guard_name: 'Synthetic Mendoza', incident_date: '2026-11-14',
      shift: 'night', post_assigned: 'Gate 1', reason: 'Client asked the guard to stay', regular_end_at: '2026-11-14T23:00:00.000Z', time_out_at: '2026-11-14T23:34:00.000Z',
      recalled_guard_id: null, recalled_guard_name: null, recalled_at: null, recalled_time_in_at: null, recalled_duty_end_at: null, unmanned_from_at: null, hazard_pay: false, reported_by_name: null, no_guard_recalled: false,
    } })
    fireEvent.click(screen.getByLabelText('Yes, a guard was recalled'))
    expect((screen.getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('')
    // back to No: the saved explanation is still there
    fireEvent.click(screen.getByLabelText(NONE))
    expect((screen.getByLabelText(WHY) as HTMLTextAreaElement).value).toBe('Client asked the guard to stay')
    fireEvent.click(screen.getByLabelText('Yes, a guard was recalled'))
    fireEvent.change(el('recalled_guard_search'), { target: { value: 'Garc' } })
    fireEvent.click(await screen.findByRole('button', { name: /Synthetic Garcia/ }, { timeout: 2000 }))
    set('recalled_at_time', '07:16')
    set('recalled_time_in_time', '07:34')
    set('recalled_duty_end_time', '19:00')
    click('Save as Final')
    await waitFor(() => expect(mocks.updateBeyond12).toHaveBeenCalledTimes(1))
    expect((mocks.updateBeyond12.mock.calls[0][1] as FormData).get('reason')).toBe('')
  })

  it('a saved draft keeps the choice and the answer', async () => {
    const first = renderForm()
    fireEvent.click(screen.getByLabelText(NONE))
    fireEvent.change(screen.getByLabelText(WHY), { target: { value: 'Late handover' } })
    await waitFor(() => expect(localStorage.getItem(`ew:draft:v1:beyond-12-supervisor:u1:det:${DET}`)).toContain('Late handover'))
    first.unmount()
    renderForm()
    await waitFor(() => expect((screen.getByLabelText(NONE) as HTMLInputElement).checked).toBe(true))
    expect((screen.getByLabelText(WHY) as HTMLTextAreaElement).value).toBe('Late handover')
  })
})

describe('Beyond12Form — edit mode', () => {
  const FINAL: Beyond12EditValues = {
    id: '44444444-4444-4444-8444-444444444444', updated_at: '2026-11-15T01:02:03.123456+00:00', stage: 'final', report_type: 'beyond_12_hours',
    guard_id: GUARD, guard_name: 'Synthetic Mendoza', incident_date: '2026-11-14', shift: 'night', post_assigned: 'Gate 1', reason: 'AWOL',
    regular_end_at: '2026-11-14T23:00:00.000Z', time_out_at: '2026-11-14T23:34:00.000Z',
    recalled_guard_id: '33333333-3333-4333-8333-333333333333', recalled_guard_name: 'Synthetic Garcia',
    recalled_at: '2026-11-14T23:16:00.000Z', recalled_time_in_at: '2026-11-14T23:34:00.000Z', recalled_duty_end_at: '2026-11-15T11:00:00.000Z',
    unmanned_from_at: null, hazard_pay: true, reported_by_name: 'Synthetic Supervisor', no_guard_recalled: false,
  }

  it('a Final report hides Save as Initial; a new report and an Initial one show it', () => {
    renderForm({ mode: 'edit', initial: FINAL })
    expect(screen.queryByRole('button', { name: 'Save as Initial' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Save as Final' })).toBeTruthy()
    cleanup()
    renderForm({ mode: 'edit', initial: { ...FINAL, stage: 'initial' } })
    expect(screen.getByRole('button', { name: 'Save as Initial' })).toBeTruthy()
    cleanup()
    renderForm()
    expect(screen.getByRole('button', { name: 'Save as Initial' })).toBeTruthy()
  })

  it('opens with the saved values unchanged and saves through the update action with the raw version and the same op id', async () => {
    mocks.updateBeyond12.mockResolvedValue({})
    renderForm({ mode: 'edit', initial: FINAL })
    expect(el('regular_end_date').value).toBe('2026-11-15')
    expect(el('regular_end_time').value).toBe('07:00')
    expect(el('recalled_duty_end_time').value).toBe('19:00')
    expect(screen.getByText('Synthetic Garcia')).toBeTruthy()
    click('Save as Final')
    await waitFor(() => expect(mocks.updateBeyond12).toHaveBeenCalledTimes(1))
    const fd = mocks.updateBeyond12.mock.calls[0][1] as FormData
    expect(fd.get('id')).toBe(FINAL.id)
    expect(fd.get('expected_updated_at')).toBe('2026-11-15T01:02:03.123456+00:00')
    expect(fd.get('finalize')).toBe('1')
    expect(fd.get('stage')).toBeNull()
    expect(fd.get('client_submission_id')).toBe(mocks.fallback.mock.calls[0][0].clientSubmissionId)
    expect(mocks.fileBeyond12).not.toHaveBeenCalled()
  })
})

describe('Beyond12Form — draft', () => {
  const key = (det: string) => `ew:draft:v1:beyond-12-supervisor:u1:det:${det}`
  const draft = { reportType: 'unmanned_post', recalledId: '33333333-3333-4333-8333-333333333333', recalledLabel: 'Synthetic Garcia (G-002)', post: 'Gate 9' }

  it('restores the type, the typed text and the picked guard with its label for the same detachment', async () => {
    writeDraft(key(DET), draft, Date.now())
    renderForm()
    await waitFor(() => expect((screen.getByLabelText('Unmanned Post') as HTMLInputElement).checked).toBe(true))
    expect(screen.getByText('Synthetic Garcia (G-002)')).toBeTruthy()
    expect(el('post_assigned').value).toBe('Gate 9')
    expect(screen.getByText(/draft/i)).toBeTruthy()
  })

  it('does not restore another detachment\'s draft', async () => {
    writeDraft(key(OTHER_DET), draft, Date.now())
    renderForm()
    await new Promise((r) => setTimeout(r, 50))
    expect((screen.getByLabelText('Beyond 12 Hours') as HTMLInputElement).checked).toBe(true)
    expect(el('post_assigned').value).toBe('')
  })

  // #776: the queued report carries a copy of the draft as it stood. An autosave still waiting (500 ms) must be written
  // before the copy is taken: fired afterwards it changes the draft, and the sent report comes back as an unsent one.
  it('an autosave still waiting when the report is saved on the phone is written before the draft is copied', async () => {
    let copied = ''
    // As the real helper does: flush, copy the draft at Submit, build the queue item, flush again.
    mocks.fallback.mockImplementation(async (opts: { flushDraft: () => void; buildQueueItem: () => unknown }) => {
      opts.flushDraft()
      copied = localStorage.getItem(key(DET))!
      opts.buildQueueItem()
      opts.flushDraft()
      return { queued: true }
    })
    renderForm()
    set('guard_id', GUARD)
    set('post_assigned', 'Gate 9')
    await waitFor(() => expect(localStorage.getItem(key(DET))).toContain('Gate 9'))
    set('post_assigned', 'Gate 9 North')
    click('Save as Initial')
    await screen.findByText('✓ Saved on this phone.')
    expect(JSON.parse(copied).data).toMatchObject({ post: 'Gate 9 North' })
    await new Promise((r) => setTimeout(r, 600))
    expect(JSON.parse(localStorage.getItem(key(DET))!).data).toEqual(JSON.parse(copied).data)
  })

  it('keeps the draft after a failed save', async () => {
    writeDraft(key(DET), draft, Date.now())
    mocks.fileBeyond12.mockResolvedValue({ error: 'Could not save this report. Please try again.' })
    renderForm()
    await waitFor(() => expect(el('post_assigned').value).toBe('Gate 9'))
    set('guard_id', GUARD)
    click('Save as Initial')
    await screen.findByRole('alert')
    expect(localStorage.getItem(key(DET))).not.toBeNull()
  })

  it('the same instance re-rendered for another detachment starts clean (state and draft do not follow)', async () => {
    writeDraft(key(DET), draft, Date.now())
    const props = { mode: 'new' as const, userId: 'u1', rosterGuards: ROSTER, defaultReportedBy: 'Synthetic Supervisor', todayPht: '2026-11-14' }
    const { rerender } = render(<Beyond12Form {...props} detachmentId={DET} detachmentName="Synthetic Site" />)
    await waitFor(() => expect(el('post_assigned').value).toBe('Gate 9'))
    rerender(<Beyond12Form {...props} detachmentId={OTHER_DET} detachmentName="Another Site" />)
    await new Promise((r) => setTimeout(r, 50))
    expect(el('post_assigned').value).toBe('')
    expect((screen.getByLabelText('Beyond 12 Hours') as HTMLInputElement).checked).toBe(true)
    set('post_assigned', 'Gate 1')
    await new Promise((r) => setTimeout(r, 50))
    // the first site's saved draft is untouched; the new text is not written under it
    expect(localStorage.getItem(key(DET))).toContain('Gate 9')
    expect(localStorage.getItem(key(DET))).not.toContain('Gate 1')
  })

  it('a Needed for Final note is tied to its field (aria-describedby)', async () => {
    renderForm()
    click('Save as Final')
    await waitFor(() => expect(el('post_assigned').getAttribute('aria-invalid')).toBe('true'))
    expect(el('post_assigned').getAttribute('aria-describedby')).toBe('post_assigned_note')
    expect(document.getElementById('post_assigned_note')?.textContent).toBe('Needed for Final')
  })

  it('a draft saved on one day keeps that incident day when it is restored on the next day (R7-B1)', async () => {
    const first = renderForm({ todayPht: '2026-11-14' })
    fireEvent.click(screen.getByLabelText('Night shift'))
    set('guard_id', GUARD)
    set('regular_end_time', '07:00')
    expect(el('regular_end_date').value).toBe('2026-11-15')
    await waitFor(() => expect(localStorage.getItem(key(DET))).not.toBeNull())
    first.unmount()
    // reopened the next PHT day: the page default is now the 15th, but the report is still the 14th's
    renderForm({ todayPht: '2026-11-15' })
    await waitFor(() => expect(el('regular_end_time').value).toBe('07:00'))
    expect(el('incident_date').value).toBe('2026-11-14')
    expect(el('regular_end_date').value).toBe('2026-11-15')
  })

  it('a date the supervisor cleared stays blank when the draft is restored on the next day (R8-W1)', async () => {
    const first = renderForm({ todayPht: '2026-11-14' })
    set('guard_id', GUARD)
    set('incident_date', '')
    await waitFor(() => expect(localStorage.getItem(key(DET))).toContain(GUARD))
    await new Promise((r) => setTimeout(r, 700))
    first.unmount()
    renderForm({ todayPht: '2026-11-15' })
    await waitFor(() => expect(el('guard_id').value).toBe(GUARD))
    expect(el('incident_date').value).toBe('')
  })

  it('an untouched form stores no draft, even though its date is a default (R7-B1)', async () => {
    renderForm()
    await new Promise((r) => setTimeout(r, 700))
    expect(localStorage.getItem(key(DET))).toBeNull()
  })

  it('an edit keeps no draft', async () => {
    writeDraft(key(DET), draft, Date.now())
    renderForm({ mode: 'edit', initial: { ...({} as Beyond12EditValues), id: 'x', updated_at: 'v', stage: 'initial', report_type: 'beyond_12_hours', guard_id: null, guard_name: null, incident_date: '2026-11-14', shift: null, post_assigned: null, reason: null, regular_end_at: null, time_out_at: null, recalled_guard_id: null, recalled_guard_name: null, recalled_at: null, recalled_time_in_at: null, recalled_duty_end_at: null, unmanned_from_at: null, hazard_pay: null, reported_by_name: null } })
    await new Promise((r) => setTimeout(r, 50))
    expect(el('post_assigned').value).toBe('')
  })
})

// A shell saved offline carries the day it was rendered; the default date follows the phone's clock (flagged) until it is touched.
describe('Beyond12Form — shell saved offline (issue #2242)', () => {
  const key = (det: string) => `ew:draft:v1:beyond-12-supervisor:u1:det:${det}`
  // Rendered on the 14th at 10:00 PHT; the phone opens it on the 16th at 10:00 PHT.
  const RENDERED_MS = Date.parse('2026-11-14T02:00:00Z')
  const NOW_MS = Date.parse('2026-11-16T02:00:00Z')
  const NOTE = /Date set from this phone's clock/
  const stale = (over: Partial<React.ComponentProps<typeof Beyond12Form>> = {}) => renderForm({ nowMs: RENDERED_MS, ...over })

  beforeEach(() => { vi.spyOn(Date, 'now').mockImplementation(() => NOW_MS) })
  afterEach(() => { vi.restoreAllMocks() })

  it('a pristine date moves to the phone day, the clock-moment dates follow, and the note shows', async () => {
    stale()
    await waitFor(() => expect(el('incident_date').value).toBe('2026-11-16'))
    expect(screen.getByText(NOTE)).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Night shift'))
    set('regular_end_time', '07:00')
    expect(el('regular_end_date').value).toBe('2026-11-17')
  })

  it('a clock time typed after the correction is dated from the phone day', async () => {
    stale()
    await waitFor(() => expect(el('incident_date').value).toBe('2026-11-16'))
    set('regular_end_time', '07:00')
    expect(el('regular_end_date').value).toBe('2026-11-16')
  })

  it('a fresh shell keeps the server date and shows no note', async () => {
    renderForm({ nowMs: NOW_MS - 10 * 60_000, todayPht: '2026-11-16' })
    await new Promise((r) => setTimeout(r, 30))
    expect(el('incident_date').value).toBe('2026-11-16')
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('no nowMs: nothing is corrected', async () => {
    renderForm()
    await new Promise((r) => setTimeout(r, 30))
    expect(el('incident_date').value).toBe('2026-11-14')
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('a date the supervisor edited is left alone, and the note goes away', async () => {
    stale()
    await waitFor(() => expect(el('incident_date').value).toBe('2026-11-16'))
    set('incident_date', '2026-11-13')
    expect(el('incident_date').value).toBe('2026-11-13')
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('a date the supervisor cleared is not refilled', async () => {
    stale()
    await waitFor(() => expect(el('incident_date').value).toBe('2026-11-16'))
    set('incident_date', '')
    await new Promise((r) => setTimeout(r, 30))
    expect(el('incident_date').value).toBe('')
  })

  it('a restored draft keeps its real incident date', async () => {
    writeDraft(key(DET), { incidentDate: '2026-11-13', post: 'Gate 9' }, NOW_MS)
    stale()
    await waitFor(() => expect(el('post_assigned').value).toBe('Gate 9'))
    await new Promise((r) => setTimeout(r, 30))
    expect(el('incident_date').value).toBe('2026-11-13')
    expect(screen.queryByText(NOTE)).toBeNull()
  })

  it('an untouched corrected form stores no draft', async () => {
    stale()
    await waitFor(() => expect(el('incident_date').value).toBe('2026-11-16'))
    await new Promise((r) => setTimeout(r, 700))
    expect(localStorage.getItem(key(DET))).toBeNull()
  })

  it('edit mode keeps the saved date and shows no note', async () => {
    renderForm({ mode: 'edit', nowMs: RENDERED_MS, initial: { ...({} as Beyond12EditValues), id: 'x', updated_at: 'v', stage: 'initial', report_type: 'beyond_12_hours', guard_id: null, guard_name: null, incident_date: '2026-11-10', shift: null, post_assigned: null, reason: null, regular_end_at: null, time_out_at: null, recalled_guard_id: null, recalled_guard_name: null, recalled_at: null, recalled_time_in_at: null, recalled_duty_end_at: null, unmanned_from_at: null, hazard_pay: null, reported_by_name: null } })
    await new Promise((r) => setTimeout(r, 30))
    expect(el('incident_date').value).toBe('2026-11-10')
    expect(screen.queryByText(NOTE)).toBeNull()
  })
})
