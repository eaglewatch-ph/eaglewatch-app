import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { dialogBtn, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

// The bulk delete must move the sidebar duplicates badge now, not on the next
// page load: the badge is a static per-load count, so the bar re-renders the
// layout (router.refresh) after a successful delete — and only then.

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const deleteQuickRepeats = vi.fn()
vi.mock('../actions', () => ({ deleteQuickRepeats: (...a: unknown[]) => deleteQuickRepeats(...a) }))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

import QuickRepeatsBar from '../QuickRepeatsBar'

beforeEach(() => {
  deleteQuickRepeats.mockReset()
  refresh.mockReset()
  stubPing() // the repaint probes /api/public/ping first: the server answers
})
afterEach(() => { resetSafeRefresh(); vi.unstubAllGlobals() })

const trigger = () => screen.getByRole('button', { name: 'Delete the 2 repeats' })
// The button opens the in-app confirm dialog; confirming runs the delete.
const run = async () => {
  fireEvent.click(trigger())
  fireEvent.click(await dialogBtn('Move to Trash'))
}

describe('QuickRepeatsBar', () => {
  it('refreshes the layout after a successful delete and keeps its message when the repeats leave', async () => {
    deleteQuickRepeats.mockResolvedValue({ ok: true, deleted: 2, skipped: 0 })
    const { rerender } = render(<QuickRepeatsBar pairCount={2} deleteIds={['x', 'y']} />)
    await run()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(deleteQuickRepeats).toHaveBeenCalledWith({ deleteIds: ['x', 'y'] })
    // What the refreshed page hands back: no repeats left.
    rerender(<QuickRepeatsBar pairCount={0} deleteIds={[]} />)
    expect(screen.getByRole('status')).toHaveTextContent('Moved 2 to Trash.')
  })

  it('does not refresh when the delete is refused or cannot reach the server', async () => {
    deleteQuickRepeats.mockResolvedValueOnce({ ok: false, error: 'Super admins only.' })
    render(<QuickRepeatsBar pairCount={2} deleteIds={['x', 'y']} />)
    await run()
    expect(await screen.findByText('Super admins only.')).toBeInTheDocument()
    deleteQuickRepeats.mockRejectedValueOnce(new Error('offline'))
    // The previous attempt has settled once the trigger is enabled again.
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Move to Trash'))
    expect(await screen.findByText(/Could not reach the server/)).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('QuickRepeatsBar — declining the confirm', () => {
  it('Cancel deletes nothing and does not refresh', async () => {
    render(<QuickRepeatsBar pairCount={2} deleteIds={['x', 'y']} />)
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteQuickRepeats).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
