import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react'
import { deferred, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn, dialog } from '@/__tests__/helpers/confirm-dialog'

const submit3rdDayUpdate = vi.fn()
const list3rdDayLogs = vi.fn()
const delete3rdDayLog = vi.fn()
vi.mock('../actions', () => ({
  submit3rdDayUpdate: (...a: unknown[]) => submit3rdDayUpdate(...a),
  list3rdDayLogs: (...a: unknown[]) => list3rdDayLogs(...a),
  delete3rdDayLog: (...a: unknown[]) => delete3rdDayLog(...a),
}))
// The roster shell around the Modal is the real RosterTable; only its heavy children are stubbed.
vi.mock('../RosterSections', () => ({
  arrivalNeedsSoundoff: () => false,
  OnDutySection: () => null,
  OutSection: () => null,
  OnLeaveSection: ({ guards, open3rdDay }: { guards: { id: string; fullName: string }[]; open3rdDay: (g: never) => void }) => (
    <div>{guards.map((g) => (
      <button key={g.id} type="button" onClick={() => open3rdDay(g as never)}>{`3rd day ${g.fullName}`}</button>
    ))}</div>
  ),
}))
vi.mock('../ManpowerSummaryStrip', () => ({ default: () => null }))
vi.mock('../RosterRealtime', () => ({ default: () => null }))
vi.mock('../DetachmentBubblePicker', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/forms/RequestBackToDutyForm', () => ({ default: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/admin/queue-page/GuardThumbnail', () => ({ default: () => null }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const DELETE_REJECTED = 'Delete failed — check your connection and try again. It may already be deleted.'

import RosterTable from '../RosterTable'

const GUARD = {
  id: 'g1', fullName: 'Leo Leave', guardCode: 'G-1', position: null, roleLabel: null,
  status: 'vacation_leave', effectiveStatus: null, effectiveSourceLeaveType: null, derivedStatus: 'on_leave',
  leaveType: null, leaveStart: null, leaveEnd: null, latest3rdDayStatus: null, latest3rdDayDate: null,
  latestBackToDutyStatus: null, contactNumber: null, contactNumbers: [], city: null, residence: null,
  height: null, age: null, education: null, startDate: null, endDate: null, reason: null, remarks: null,
  remarksUpdatedAt: null, detachmentId: 'd1', detachmentName: 'Det One',
  borrowedOutToName: 'Elsewhere',   // buckets the guard into Out Guards regardless of status sets
}
const LOG_A = { id: 'a', report_date: '2026-10-01', contacted_by: 'Alice Caller', contact_number: '0917', remarks: 'first' }
const LOG_B = { id: 'b', report_date: '2026-10-02', contacted_by: 'Bruno Caller', contact_number: '0918', remarks: 'second' }

function renderRoster() {
  return render(
    <RosterTable userId="u1"
      detachmentId="d1" detachmentName="Det One" relieverRatio="4:1" guards={[GUARD] as never}
      counts={{ roster: 1, onLeave: 1, absent: 0, authorizedToday: 1 }} onDutyCounts={{ onDuty: 0, incoming: 0 }} effectiveIsAdmin={false}
      matrix={{} as never} reportDate="2026-10-07"
    />,
  )
}
const openModal = async () => {
  renderRoster()
  fireEvent.click(await screen.findByRole('button', { name: '3rd day Leo Leave' }))
  await screen.findByText('Bruno Caller')
}
const modalHeading = () => screen.queryByText('3rd-Day Leave Update')
const backdrop = () => document.querySelector('.fixed.inset-0') as HTMLElement
const deleteBtnFor = (contactedBy: string) =>
  within(screen.getByText(contactedBy).closest('tr') as HTMLElement).getByRole('button', { name: 'Delete' })
const typeIntoCall = (value = 'Carla') => {
  const input = document.querySelector('input[name="contactedBy"]') as HTMLInputElement
  fireEvent.input(input, { target: { value } })
  return input
}

beforeEach(() => {
  list3rdDayLogs.mockResolvedValue({ ok: true, logs: [LOG_A, LOG_B] })
  delete3rdDayLog.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
  window.alert = vi.fn()
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('RosterTable delete-call-log confirmation (#60)', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    await openModal()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this call log?')
    expect(dlg).toHaveTextContent('This cannot be undone.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(delete3rdDayLog).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and leaves the 3rd-Day modal open', async () => {
    await openModal()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(delete3rdDayLog).not.toHaveBeenCalled()
    expect(modalHeading()).toBeInTheDocument()
  })

  it('Confirm on log B deletes only B, flashes the result and re-fetches the logs', async () => {
    await openModal()
    list3rdDayLogs.mockClear()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText('Call log deleted')).toBeInTheDocument()
    expect(delete3rdDayLog).toHaveBeenCalledTimes(1)
    expect(delete3rdDayLog).toHaveBeenCalledWith('b')
    await waitFor(() => expect(list3rdDayLogs).toHaveBeenCalledWith('g1'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(modalHeading()).toBeInTheDocument()
  })

  it('pending is its own: slow server disables the dialog, no second call, and Add Call is not "Saving…"', async () => {
    const slow = deferred<{ ok: true }>()
    delete3rdDayLog.mockReturnValue(slow.promise)
    await openModal()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    // The page's other transition (Add Call) must not be dragged into the delete dialog's pending state.
    expect(screen.getByRole('button', { name: /Add Call/, hidden: true })).toHaveTextContent('+ Add Call')
    fireEvent.click(pending)
    expect(delete3rdDayLog).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true })
    expect(await screen.findByText('Call log deleted')).toBeInTheDocument()
  })

  it('a returned { ok: false } flashes the server error (not "deleted"), closes, and a retry works', async () => {
    delete3rdDayLog.mockResolvedValueOnce({ ok: false, error: 'Log not found.' })
    await openModal()
    list3rdDayLogs.mockClear()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText('Log not found.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByText('Call log deleted')).toBeNull()
    expect(list3rdDayLogs).not.toHaveBeenCalled()
    await clickWhenEnabled(() => deleteBtnFor('Bruno Caller'))
    await clickWhenEnabled(confirmBtn('Delete'))
    expect(await screen.findByText('Call log deleted')).toBeInTheDocument()
    expect(delete3rdDayLog).toHaveBeenCalledTimes(2)
  })

  it('a returned { ok: false } with no message flashes "Failed"', async () => {
    delete3rdDayLog.mockResolvedValueOnce({ ok: false })
    await openModal()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText('Failed')).toBeInTheDocument()
  })

  it('a rejected call flashes the fixed sentence (never the caught text), records it, re-reads the logs once, closes, and a retry works', async () => {
    delete3rdDayLog.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    await openModal()
    list3rdDayLogs.mockClear()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText(DELETE_REJECTED)).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'supervisor-roster:delete-call-log')
    await waitFor(() => expect(list3rdDayLogs).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(() => deleteBtnFor('Bruno Caller'))
    await clickWhenEnabled(confirmBtn('Delete'))
    expect(await screen.findByText('Call log deleted')).toBeInTheDocument()
  })

  it('a rejection with no message flashes the same fixed sentence', async () => {
    delete3rdDayLog.mockRejectedValueOnce('boom')
    await openModal()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText(DELETE_REJECTED)).toBeInTheDocument()
  })

  // Recovery: `thirdDayLogs` is a local copy. A REJECTED delete removes nothing locally and re-reads the logs ONCE
  // through the same loader. Three outcomes, each asserting the DISPLAYED call logs.
  const rejectDelete = async () => {
    delete3rdDayLog.mockRejectedValueOnce(new Error('network'))
    await openModal()
    list3rdDayLogs.mockClear()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText(DELETE_REJECTED)).toBeInTheDocument()
    await waitFor(() => expect(list3rdDayLogs).toHaveBeenCalledTimes(1))
  }

  it('recovery 1 — committed but rejected: the re-read lacks the log, so it disappears', async () => {
    list3rdDayLogs.mockReset()
    list3rdDayLogs.mockResolvedValueOnce({ ok: true, logs: [LOG_A, LOG_B] }) // modal open
    list3rdDayLogs.mockResolvedValueOnce({ ok: true, logs: [LOG_A] }) // the re-read after the rejection
    await rejectDelete()
    await waitFor(() => expect(screen.queryByText('Bruno Caller')).toBeNull())
    expect(screen.getByText('Alice Caller')).toBeInTheDocument()
  })

  it('recovery 2 — NOT committed: the re-read still has the log, so it stays', async () => {
    list3rdDayLogs.mockResolvedValue({ ok: true, logs: [LOG_A, LOG_B] })
    await rejectDelete()
    expect(screen.getByText('Bruno Caller')).toBeInTheDocument()
    expect(screen.getByText('Alice Caller')).toBeInTheDocument()
    expect(screen.queryByText('Call log deleted')).toBeNull()
  })

  it('recovery 3 — the re-read fails: the last confirmed logs stay, with the may-already-be-deleted sentence', async () => {
    list3rdDayLogs.mockReset()
    list3rdDayLogs.mockResolvedValueOnce({ ok: true, logs: [LOG_A, LOG_B] }) // modal open
    list3rdDayLogs.mockRejectedValueOnce(new Error('network')) // the re-read after the rejection
    await rejectDelete()
    expect(screen.getByText('Bruno Caller')).toBeInTheDocument()
    expect(screen.getByText('Alice Caller')).toBeInTheDocument()
    expect(screen.getByText(DELETE_REJECTED)).toBeInTheDocument()
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: nothing flashed, dialog closes', async () => {
    delete3rdDayLog.mockRejectedValueOnce(nextRedirect())
    await openModal()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(delete3rdDayLog).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByText('Call log deleted')).toBeNull()
    expect(screen.queryByText('Failed')).toBeNull()
    expect(screen.queryByText('Something went wrong — reload and try again')).toBeNull()
  })

  it('Escape with the delete prompt open closes only the prompt, not the 3rd-Day modal', async () => {
    await openModal()
    fireEvent.click(deleteBtnFor('Bruno Caller'))
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(modalHeading()).toBeInTheDocument()
    expect(delete3rdDayLog).not.toHaveBeenCalled()
  })
})

describe('RosterTable discard-unsaved guard (#61)', () => {
  it('a clean close (backdrop click) shows NO dialog and closes the modal', async () => {
    await openModal()
    fireEvent.click(backdrop())
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await waitFor(() => expect(modalHeading()).toBeNull())
    expect(window.confirm).not.toHaveBeenCalled()
  })

  it('a clean Escape shows NO dialog and closes the modal', async () => {
    await openModal()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await waitFor(() => expect(modalHeading()).toBeNull())
  })

  it('a dirty backdrop click opens an in-app discard prompt, never window.confirm, and keeps the modal', async () => {
    await openModal()
    typeIntoCall()
    fireEvent.click(backdrop())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Discard your entries and close?')
    expect(dlg).toHaveTextContent('Your entries on this form will be lost.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(modalHeading()).toBeInTheDocument()
  })

  it('Cancel keeps the modal open with the typed input intact, and the prompt does not come back', async () => {
    await openModal()
    const input = typeIntoCall('Carla')
    fireEvent.click(backdrop())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(modalHeading()).toBeInTheDocument()
    expect(input).toHaveValue('Carla')
    // The Cancel click bubbles through the React tree: it must not reach the backdrop and re-prompt.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('Discard closes the modal', async () => {
    await openModal()
    typeIntoCall()
    fireEvent.click(backdrop())
    fireEvent.click(await dialogBtn('Discard'))
    await waitFor(() => expect(modalHeading()).toBeNull())
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('one Escape with the discard prompt open closes only the prompt and does not re-open it', async () => {
    await openModal()
    const input = typeIntoCall('Carla')
    fireEvent.keyDown(document.body, { key: 'Escape' })
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(modalHeading()).toBeInTheDocument()
    expect(input).toHaveValue('Carla')
  })

  it('Escape already handled by something else (default prevented, no dialog in the DOM) does not close the modal', async () => {
    await openModal()
    // Radix closes its dialog in a document CAPTURE listener and preventDefaults; React flushes that close
    // before the modal's bubble listener runs, so the DOM query alone misses it — `defaultPrevented` is the signal.
    const claim = (e: KeyboardEvent) => { if (e.key === 'Escape') e.preventDefault() }
    document.addEventListener('keydown', claim, true)
    try {
      await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }) })
    } finally {
      document.removeEventListener('keydown', claim, true)
    }
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(modalHeading()).toBeInTheDocument()
  })
})
