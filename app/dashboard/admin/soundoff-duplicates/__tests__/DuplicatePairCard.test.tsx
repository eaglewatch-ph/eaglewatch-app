import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialogBtn, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

// A delete must remove only its own copy: the card used to collapse to
// "Resolved" after the first delete, so a 7-copy group needed a page refresh
// per copy (guard Capulong 2026-05-22).

const resolveDuplicate = vi.fn()
const keepEarliestDeleteRest = vi.fn()
const tagAsStartEnd = vi.fn()
vi.mock('../actions', () => ({
  resolveDuplicate: (...a: unknown[]) => resolveDuplicate(...a),
  keepEarliestDeleteRest: (...a: unknown[]) => keepEarliestDeleteRest(...a),
  tagAsStartEnd: (...a: unknown[]) => tagAsStartEnd(...a),
}))

// The sidebar duplicates badge is a static per-load count: only a layout
// re-render (router.refresh) moves it after a delete.
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import DuplicatePairCard from '../DuplicatePairCard'

function row(id: string, minute: number, edited = false) {
  return {
    id, submitted_at: `2026-05-21T21:${String(minute).padStart(2, '0')}:00Z`, type: 'day_off', shift: null as string | null,
    detachment_id: null, photo_url: null, latitude: null, longitude: null, edited,
  }
}

function pair(rows: ReturnType<typeof row>[]) {
  return { source: 'guard' as const, person_id: 'p', person_name: 'Purace Puzuce', detachment_name: null, rows, gap_seconds: 600 }
}

beforeEach(() => {
  resolveDuplicate.mockReset()
  keepEarliestDeleteRest.mockReset()
  tagAsStartEnd.mockReset()
  refresh.mockReset()
  vi.clearAllMocks()
  stubPing() // the repaint probes /api/public/ping first: the server answers (a test may re-stub it unreachable)
})

// A rejected delete owes a safe refresh (module-level flag): clear it so it cannot leak into the next test.
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const deleteButtons = () => screen.queryAllByRole('button', { name: 'Delete this one' })
// Every destructive button now opens the in-app confirm dialog; these helpers click the trigger and confirm.
const confirmDialog = async () => fireEvent.click(await dialogBtn('Move to Trash'))
const deleteCopy = async (idx: number) => { fireEvent.click(deleteButtons()[idx]); await confirmDialog() }
const keepEarliestClick = async () => {
  fireEvent.click(screen.getByRole('button', { name: /Keep earliest/ }))
  await confirmDialog()
}

describe('DuplicatePairCard', () => {
  it('removes only the deleted copy from a 3+ copy group and stays open', async () => {
    resolveDuplicate.mockResolvedValue({ ok: true })
    render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
    await deleteCopy(1)
    await waitFor(() => expect(deleteButtons()).toHaveLength(2))
    expect(resolveDuplicate).toHaveBeenCalledWith({ source: 'guard', deleteId: 'b' })
    expect(screen.queryByText(/Resolved/)).toBeNull()
  })

  it('shows Resolved once one copy is left', async () => {
    resolveDuplicate.mockResolvedValue({ ok: true })
    render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53)])} />)
    await deleteCopy(0)
    expect(await screen.findByText(/Resolved Purace Puzuce/)).toBeInTheDocument()
  })

  it('keeps the copy when the delete fails', async () => {
    resolveDuplicate.mockResolvedValue({ ok: false, error: 'This is the only copy left' })
    render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
    await deleteCopy(2)
    expect(await screen.findByText('This is the only copy left')).toBeInTheDocument()
    expect(deleteButtons()).toHaveLength(3)
  })

  it('offers Keep earliest only for 3+ copies', () => {
    const { unmount } = render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53)])} />)
    expect(screen.queryByRole('button', { name: /Keep earliest/ })).toBeNull()
    unmount()
    render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
    expect(screen.getByRole('button', { name: 'Keep earliest, delete the rest (2)' })).toBeInTheDocument()
  })

  it('Keep earliest sends the earliest as keeper and never the admin-edited copy, then resolves', async () => {
    keepEarliestDeleteRest.mockResolvedValue({ ok: true, deletedIds: ['b', 'd'], skippedEditedIds: [], skippedOtherIds: [] })
    render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57, true), row('d', 59)])} />)
    fireEvent.click(screen.getByRole('button', { name: 'Keep earliest, delete the rest (2)' }))
    await confirmDialog()
    await waitFor(() => expect(keepEarliestDeleteRest).toHaveBeenCalledWith({ source: 'guard', keepId: 'a', deleteIds: ['b', 'd'] }))
    // The edited copy is still on the card, so it is not resolved yet.
    await waitFor(() => expect(deleteButtons()).toHaveLength(2))
    expect(screen.getByText('Edited by an admin')).toBeInTheDocument()
    expect(screen.queryByText(/Resolved/)).toBeNull()
  })

  it('Keep earliest resolves the card when only the keeper is left', async () => {
    keepEarliestDeleteRest.mockResolvedValue({ ok: true, deletedIds: ['b', 'c'], skippedEditedIds: [], skippedOtherIds: [] })
    render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
    await keepEarliestClick()
    expect(await screen.findByText(/Resolved Purace Puzuce/)).toBeInTheDocument()
  })

  it('does nothing when the confirm is cancelled', async () => {
    render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
    fireEvent.click(screen.getByRole('button', { name: /Keep earliest/ }))
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(keepEarliestDeleteRest).not.toHaveBeenCalled()
    expect(deleteButtons()).toHaveLength(3)
  })

  describe('sidebar badge refresh', () => {
    it('refreshes the layout after a delete that leaves the group open, without a toast', async () => {
      resolveDuplicate.mockResolvedValue({ ok: true })
      render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
      await deleteCopy(1)
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('toasts the resolution (the card leaves the list on refresh) and refreshes', async () => {
      resolveDuplicate.mockResolvedValue({ ok: true })
      render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53)])} />)
      await deleteCopy(1)
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^Resolved Purace Puzuce — day_off · kept /))
    })

    it('does not refresh when the delete fails, or throws while the server is unreachable', async () => {
      stubPing({ reachable: false })
      resolveDuplicate.mockResolvedValueOnce({ ok: false, error: 'This is the only copy left' })
      render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
      await deleteCopy(2)
      expect(await screen.findByText('This is the only copy left')).toBeInTheDocument()
      resolveDuplicate.mockRejectedValueOnce(new Error('offline'))
      // The previous attempt's transition has settled once the trigger is enabled again.
      await clickWhenEnabled(() => deleteButtons()[2])
      await clickWhenEnabled(confirmBtn('Move to Trash'))
      expect(await screen.findByText('Delete failed — check your connection and try again. It may already be done.')).toBeInTheDocument()
      expect(screen.queryByText('offline')).toBeNull()
      await settleProbes()
      expect(refresh).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('refreshes after Keep earliest, toasting only when the keeper is all that is left', async () => {
      keepEarliestDeleteRest.mockResolvedValue({ ok: true, deletedIds: ['b', 'd'], skippedEditedIds: [], skippedOtherIds: [] })
      const { unmount } = render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57, true), row('d', 59)])} />)
      await keepEarliestClick()
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      expect(toast.success).not.toHaveBeenCalled()
      unmount()

      keepEarliestDeleteRest.mockResolvedValue({ ok: true, deletedIds: ['b', 'c'], skippedEditedIds: [], skippedOtherIds: [] })
      render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
      await keepEarliestClick()
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
      expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/^Resolved Purace Puzuce — day_off · kept /))
    })

    it('does not refresh when Keep earliest is refused', async () => {
      keepEarliestDeleteRest.mockResolvedValue({ ok: false, error: 'The group changed — reload and try again.' })
      render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
      await keepEarliestClick()
      expect(await screen.findByText('The group changed — reload and try again.')).toBeInTheDocument()
      expect(refresh).not.toHaveBeenCalled()
    })

    it('refreshes and toasts after Tag as Start + End', async () => {
      tagAsStartEnd.mockResolvedValue({ ok: true })
      const starts = [row('a', 49), row('b', 53)].map((r) => ({ ...r, type: 'start', shift: 'DS' }))
      render(<DuplicatePairCard pair={pair(starts)} />)
      fireEvent.click(screen.getByRole('button', { name: 'Tag as Start + End' }))
      fireEvent.click(await dialogBtn('Tag'))
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
      expect(toast.success).toHaveBeenCalledWith('Resolved Purace Puzuce — start DS')
    })
  })
})
