import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const breadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
const resolveDuplicate = vi.fn()
const keepEarliestDeleteRest = vi.fn()
const tagAsStartEnd = vi.fn()
vi.mock('../actions', () => ({
  resolveDuplicate: (...a: unknown[]) => resolveDuplicate(...a),
  keepEarliestDeleteRest: (...a: unknown[]) => keepEarliestDeleteRest(...a),
  tagAsStartEnd: (...a: unknown[]) => tagAsStartEnd(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

import DuplicatePairCard from '../DuplicatePairCard'

const fmt = (iso: string) => formatPhtDateTime(new Date(iso), 'medium')

function row(id: string, minute: number, edited = false) {
  return {
    id, submitted_at: `2026-05-21T21:${String(minute).padStart(2, '0')}:00Z`, type: 'day_off', shift: null as string | null,
    detachment_id: null, photo_url: null, latitude: null, longitude: null, edited,
  }
}
type R = ReturnType<typeof row>
const pair = (rows: R[]) => ({
  source: 'guard' as const, person_id: 'p', person_name: 'Purace Puzuce', detachment_name: null, rows, gap_seconds: 600,
})
// Two Starts three hours apart: the Tag as Start + End case (hours = 3).
const DELETE_FIXED = 'Delete failed — check your connection and try again. It may already be done.'
const START_A = { ...row('a', 0), submitted_at: '2026-05-21T10:00:00Z', type: 'start', shift: 'DS' }
const START_B = { ...row('b', 0), submitted_at: '2026-05-21T13:00:00Z', type: 'start', shift: 'DS' }

const deleteBtns = () => screen.queryAllByRole('button', { name: 'Delete this one' })
const THREE = () => pair([row('a', 49), row('b', 53), row('c', 57)])

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  resolveDuplicate.mockResolvedValue({ ok: true })
  keepEarliestDeleteRest.mockResolvedValue({ ok: true, deletedIds: ['b', 'c'], skippedEditedIds: [], skippedOtherIds: [] })
  tagAsStartEnd.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('DuplicatePairCard "Delete this one" confirmation', () => {
  const open = (idx = 1) => {
    render(<DuplicatePairCard pair={THREE()} />)
    fireEvent.click(deleteBtns()[idx])
  }

  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    open()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Move this sound-off to Trash?')
    expect(dlg).toHaveTextContent('You can restore it from Trash if needed.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(resolveDuplicate).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and leaves the card as it was', async () => {
    open()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(resolveDuplicate).not.toHaveBeenCalled()
    expect(deleteBtns()).toHaveLength(3)
  })

  it('Escape closes the dialog and runs nothing', async () => {
    open()
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(resolveDuplicate).not.toHaveBeenCalled()
  })

  it('Confirm deletes the clicked copy only (the middle one), once, removes it and refreshes', async () => {
    open(1)
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(deleteBtns()).toHaveLength(2))
    expect(resolveDuplicate).toHaveBeenCalledTimes(1)
    expect(resolveDuplicate).toHaveBeenCalledWith({ source: 'guard', deleteId: 'b' })
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    resolveDuplicate.mockReturnValue(slow.promise)
    open(1)
    fireEvent.click(await dialogBtn('Move to Trash'))
    const pending = await dialogBtn('Moving…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(resolveDuplicate).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteBtns()).toHaveLength(2)
  })

  it('a returned { ok: false } toasts the error, keeps the inline error, closes, keeps the row, and a retry works', async () => {
    resolveDuplicate.mockResolvedValueOnce({ ok: false, error: 'This is the only copy left' })
    open(2)
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This is the only copy left'))
    expect(await screen.findByText('This is the only copy left')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteBtns()).toHaveLength(3)
    expect(refresh).not.toHaveBeenCalled()
    await clickWhenEnabled(() => deleteBtns()[2])
    await clickWhenEnabled(confirmBtn('Move to Trash'))
    await waitFor(() => expect(deleteBtns()).toHaveLength(2))
    expect(resolveDuplicate).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('This is the only copy left')).toBeNull()
  })

  it('a rejected call (Rule S) shows fixed retry copy, never the caught text, adds a breadcrumb, refreshes once, closes, and a retry works', async () => {
    resolveDuplicate.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    open(2)
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_FIXED))
    expect(await screen.findByText(DELETE_FIXED)).toBeInTheDocument()
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'soundoff-duplicates:delete-one')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(() => deleteBtns()[2])
    await clickWhenEnabled(confirmBtn('Move to Trash'))
    await waitFor(() => expect(deleteBtns()).toHaveLength(2))
  })

  it('a rejection that is not an Error gets the same fixed copy', async () => {
    resolveDuplicate.mockRejectedValueOnce('boom')
    open(2)
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_FIXED))
    expect(toast.error).not.toHaveBeenCalledWith('boom')
  })

  it('a rejected delete holds the busy lock until the recovery probe settles: the dialog stays pending, then one refresh', async () => {
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) })) // a slow probe
    resolveDuplicate.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    open(2)
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_FIXED))
    await settleProbes()
    expect(await dialogBtn('Moving…')).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    expect(resolveDuplicate).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    answerPing()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(deleteBtns()[0]).toBeEnabled())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a rejected delete with the server unreachable: no refresh, the connection toast shows, the fixed copy stays', async () => {
    ping.setReachable(false)
    resolveDuplicate.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    open(2)
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_FIXED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(await screen.findByText(DELETE_FIXED)).toBeInTheDocument()
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no inline error, dialog closes, card re-enabled', async () => {
    resolveDuplicate.mockRejectedValueOnce(nextRedirect())
    open(2)
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(resolveDuplicate).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(deleteBtns()[0]).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.queryByText(/NEXT_REDIRECT/)).toBeNull()
  })
})

describe('DuplicatePairCard "Keep earliest, delete the rest" confirmation', () => {
  const FOUR = () => pair([row('a', 49), row('b', 53), row('c', 57, true), row('d', 59)])
  const openKeep = (p = THREE()) => {
    render(<DuplicatePairCard pair={p} />)
    fireEvent.click(screen.getByRole('button', { name: /Keep earliest/ }))
  }

  it('opens an in-app alertdialog naming the keeper and count, never window.confirm, and does nothing yet', async () => {
    openKeep()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent(`Keep the earliest copy (${fmt('2026-05-21T21:49:00Z')}) and move the other 2 to Trash?`)
    expect(dlg).toHaveTextContent('Deleted copies can be restored from Trash.')
    expect(dlg).not.toHaveTextContent('edited by an admin')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(keepEarliestDeleteRest).not.toHaveBeenCalled()
  })

  it('mentions the admin-edited copy that will be left alone, and counts only the copies it will move', async () => {
    openKeep(FOUR())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('and move the other 2 to Trash?')
    expect(dlg).toHaveTextContent('1 copy edited by an admin will be left for you to decide.')
    expect(dlg).toHaveTextContent('Deleted copies can be restored from Trash.')
  })

  it('Cancel runs nothing', async () => {
    openKeep()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(keepEarliestDeleteRest).not.toHaveBeenCalled()
  })

  it('Confirm sends the earliest as keeper and exactly the listed copies (never the edited one), once', async () => {
    keepEarliestDeleteRest.mockResolvedValue({ ok: true, deletedIds: ['b', 'd'], skippedEditedIds: [], skippedOtherIds: [] })
    openKeep(FOUR())
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(keepEarliestDeleteRest).toHaveBeenCalledTimes(1))
    expect(keepEarliestDeleteRest).toHaveBeenCalledWith({ source: 'guard', keepId: 'a', deleteIds: ['b', 'd'] })
    expect(await screen.findByText('Moved 2 to Trash.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a partial result keeps the "N skipped" note naming both counts', async () => {
    keepEarliestDeleteRest.mockResolvedValue({ ok: true, deletedIds: ['b'], skippedEditedIds: [], skippedOtherIds: ['c'] })
    openKeep()
    fireEvent.click(await dialogBtn('Move to Trash'))
    expect(await screen.findByText(/Moved 1 to Trash\. 1 skipped/)).toBeInTheDocument()
  })

  it.each([
    ['nothing was moved', { deletedIds: [], skippedEditedIds: [], skippedOtherIds: ['b', 'c'] }, /^Moved 0 to Trash\. 2 skipped/],
    ['only part was moved', { deletedIds: ['b'], skippedEditedIds: [], skippedOtherIds: ['c'] }, /^Moved 1 to Trash\. 1 skipped/],
  ])('the result note is amber, not the success green, when %s', async (_name, result, text) => {
    keepEarliestDeleteRest.mockResolvedValue({ ok: true, ...result })
    openKeep()
    fireEvent.click(await dialogBtn('Move to Trash'))
    const note = await screen.findByText(text)
    expect(note).toHaveClass('bg-amber-50', 'text-amber-800')
    expect(note).not.toHaveClass('bg-green-50')
  })

  it('the result note stays green when every listed copy was moved', async () => {
    keepEarliestDeleteRest.mockResolvedValue({ ok: true, deletedIds: ['b', 'd'], skippedEditedIds: [], skippedOtherIds: [] })
    openKeep(FOUR())
    fireEvent.click(await dialogBtn('Move to Trash'))
    expect(await screen.findByText('Moved 2 to Trash.')).toHaveClass('bg-green-50', 'text-green-800')
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    keepEarliestDeleteRest.mockReturnValue(slow.promise)
    openKeep()
    fireEvent.click(await dialogBtn('Move to Trash'))
    const pending = await dialogBtn('Moving…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(keepEarliestDeleteRest).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true, deletedIds: ['b', 'c'], skippedEditedIds: [], skippedOtherIds: [] })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { ok: false } toasts the error, keeps the inline error, closes, and a retry works', async () => {
    keepEarliestDeleteRest.mockResolvedValueOnce({ ok: false, error: 'The group changed — reload and try again.' })
    openKeep()
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('The group changed — reload and try again.'))
    expect(await screen.findByText('The group changed — reload and try again.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    await clickWhenEnabled(() => screen.getByRole('button', { name: /Keep earliest/ }))
    await clickWhenEnabled(confirmBtn('Move to Trash'))
    await waitFor(() => expect(keepEarliestDeleteRest).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(/Resolved Purace Puzuce/)).toBeInTheDocument()
  })

  it('a rejected call (Rule S) shows fixed retry copy, never the caught text, adds a breadcrumb, refreshes once, closes, and a retry works', async () => {
    keepEarliestDeleteRest.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openKeep()
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_FIXED))
    expect(await screen.findByText(DELETE_FIXED)).toBeInTheDocument()
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'soundoff-duplicates:keep-earliest')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(() => screen.getByRole('button', { name: /Keep earliest/ }))
    await clickWhenEnabled(confirmBtn('Move to Trash'))
    await waitFor(() => expect(keepEarliestDeleteRest).toHaveBeenCalledTimes(2))
  })

  it('a rejected keep-earliest holds the busy lock until the recovery probe settles: the dialog stays pending, then one refresh', async () => {
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) })) // a slow probe
    keepEarliestDeleteRest.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openKeep()
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_FIXED))
    await settleProbes()
    expect(await dialogBtn('Moving…')).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    expect(keepEarliestDeleteRest).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    answerPing()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(screen.getByRole('button', { name: /Keep earliest/ })).toBeEnabled())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no inline error, dialog closes', async () => {
    keepEarliestDeleteRest.mockRejectedValueOnce(nextRedirect())
    openKeep()
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(keepEarliestDeleteRest).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(screen.getByRole('button', { name: /Keep earliest/ })).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.queryByText(/NEXT_REDIRECT/)).toBeNull()
  })
})

describe('DuplicatePairCard rejection with an empty message', () => {
  it.each([
    ['Delete this one', DELETE_FIXED, async () => {
      render(<DuplicatePairCard pair={THREE()} />)
      fireEvent.click(deleteBtns()[1])
      fireEvent.click(await dialogBtn('Move to Trash'))
    }, () => resolveDuplicate.mockRejectedValueOnce(new Error(''))],
    ['Keep earliest', DELETE_FIXED, async () => {
      render(<DuplicatePairCard pair={THREE()} />)
      fireEvent.click(screen.getByRole('button', { name: /Keep earliest/ }))
      fireEvent.click(await dialogBtn('Move to Trash'))
    }, () => keepEarliestDeleteRest.mockRejectedValueOnce(new Error(''))],
  ])('%s shows the fixed copy "%s" in the toast and the inline error, not a blank', async (_name, fallback, act, arm) => {
    arm()
    await act()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(fallback))
    expect(await screen.findByText(fallback)).toBeInTheDocument()
  })
})

describe('DuplicatePairCard "Tag as Start + End" confirmation', () => {
  const openTag = () => {
    render(<DuplicatePairCard pair={pair([START_A, START_B])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Tag as Start + End' }))
  }

  it('opens an in-app alertdialog with both times and the derived hours, never window.confirm, and does nothing yet', async () => {
    openTag()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Tag the earlier sound-off as Start of Duty and the later one as End of Duty?')
    expect(dlg).toHaveTextContent(`Earlier: ${fmt(START_A.submitted_at)}`)
    expect(dlg).toHaveTextContent(`Later: ${fmt(START_B.submitted_at)}`)
    expect(dlg).toHaveTextContent('Hours rendered will be set to 3 hr (the gap between them).')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(tagAsStartEnd).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    openTag()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(tagAsStartEnd).not.toHaveBeenCalled()
  })

  it('Confirm tags earlier/later once, shows Resolved, toasts and refreshes', async () => {
    openTag()
    fireEvent.click(await dialogBtn('Tag'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Resolved Purace Puzuce — start DS'))
    expect(tagAsStartEnd).toHaveBeenCalledTimes(1)
    expect(tagAsStartEnd).toHaveBeenCalledWith({ source: 'guard', earlierId: 'a', laterId: 'b' })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(await screen.findByText(/Resolved Purace Puzuce/)).toBeInTheDocument()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    tagAsStartEnd.mockReturnValue(slow.promise)
    openTag()
    fireEvent.click(await dialogBtn('Tag'))
    const pending = await dialogBtn('Tagging…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(tagAsStartEnd).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Resolved Purace Puzuce — start DS'))
  })

  it('a returned { ok: false } toasts the error, keeps the inline error, closes, and a retry works', async () => {
    tagAsStartEnd.mockResolvedValueOnce({ ok: false, error: 'Not both starts any more' })
    openTag()
    fireEvent.click(await dialogBtn('Tag'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not both starts any more'))
    expect(await screen.findByText('Not both starts any more')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Tag as Start + End' }))
    await clickWhenEnabled(confirmBtn('Tag'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Resolved Purace Puzuce — start DS'))
    expect(tagAsStartEnd).toHaveBeenCalledTimes(2)
  })

  it('a rejected call (Rule S) shows fixed retry copy, never the caught text, adds a breadcrumb, refreshes once, closes, and a retry works', async () => {
    tagAsStartEnd.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openTag()
    fireEvent.click(await dialogBtn('Tag'))
    const fixed = 'Tag failed — check your connection and try again. It may already be done.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(fixed))
    expect(await screen.findByText(fixed)).toBeInTheDocument()
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'soundoff-duplicates:tag')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Tag as Start + End' }))
    await clickWhenEnabled(confirmBtn('Tag'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Resolved Purace Puzuce — start DS'))
  })

  it('a rejected tag holds the busy lock until the recovery probe settles: the card stays disabled, then one refresh', async () => {
    let answerPing!: () => void
    ping.fetch.mockImplementationOnce(() => new Promise((resolve) => { answerPing = () => resolve({ ok: true, status: 204 }) })) // a slow probe
    tagAsStartEnd.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openTag()
    fireEvent.click(await dialogBtn('Tag'))
    const fixed = 'Tag failed — check your connection and try again. It may already be done.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(fixed))
    await settleProbes()
    // The probe is still in flight: the rejection path awaits it, so the dialog stays pending and nothing can start a second action (or a second refresh).
    expect(await dialogBtn('Tagging…')).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    expect(tagAsStartEnd).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    answerPing()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Tag as Start + End' })).toBeEnabled())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a rejected tag with the server unreachable: no refresh, the connection toast shows, the fixed copy stays', async () => {
    ping.setReachable(false)
    tagAsStartEnd.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openTag()
    fireEvent.click(await dialogBtn('Tag'))
    const fixed = 'Tag failed — check your connection and try again. It may already be done.'
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(fixed))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(await screen.findByText(fixed)).toBeInTheDocument()
  })

  it('a returned { ok: false } after an unreachable rejection still runs the refresh the rejected tag left owed', async () => {
    ping.setReachable(false)
    tagAsStartEnd.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openTag()
    fireEvent.click(await dialogBtn('Tag'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    tagAsStartEnd.mockResolvedValueOnce({ ok: false, error: 'Not allowed.' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Tag as Start + End' }))
    await clickWhenEnabled(confirmBtn('Tag'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no inline error, dialog closes', async () => {
    tagAsStartEnd.mockRejectedValueOnce(nextRedirect())
    openTag()
    fireEvent.click(await dialogBtn('Tag'))
    await waitFor(() => expect(tagAsStartEnd).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Tag as Start + End' })).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText(/NEXT_REDIRECT/)).toBeNull()
  })
})
