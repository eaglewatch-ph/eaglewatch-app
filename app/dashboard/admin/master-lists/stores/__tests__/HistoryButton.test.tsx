import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'

// The failed-read alert's Retry button comes with a router hook.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))

const getSlotHistory = vi.fn()
vi.mock('@/app/dashboard/admin/master-lists/_shared/slot-actions', () => ({
  getSlotHistory: (id: string) => getSlotHistory(id),
}))

import HistoryButton from '../_HistoryButton'

// The manpower pages gate Master Lists writes with <fieldset disabled>, and the
// history trigger sits among those controls. History is a READ that view-only
// admins are allowed (getSlotHistory gates on the VIEW axis), so neither the
// trigger nor the dialog it opens may be disabled by an ancestor fieldset.
function renderLocked() {
  render(
    <fieldset disabled>
      <HistoryButton detachmentId="det-1" branchName="McDo Talipapa" />
    </fieldset>,
  )
  return screen.getByRole('button', { name: /view guard assignment history/i })
}

describe('HistoryButton inside a disabled fieldset', () => {
  beforeEach(() => {
    getSlotHistory.mockReset()
    getSlotHistory.mockResolvedValue([])
  })

  it('is not disabled, and a tap opens the dialog', async () => {
    const trigger = renderLocked()
    expect(trigger).not.toBeDisabled()
    fireEvent.click(trigger)
    expect(await screen.findByRole('dialog', { name: /mcdo talipapa/i })).toBeInTheDocument()
    expect(getSlotHistory).toHaveBeenCalledWith('det-1')
  })

  it('opens from the keyboard (Enter and Space)', async () => {
    const trigger = renderLocked()
    fireEvent.keyDown(trigger, { key: 'Enter' })
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /close/i }))
    fireEvent.keyDown(trigger, { key: ' ' })
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
  })

  it("the dialog's Close button is live and closes it", async () => {
    fireEvent.click(renderLocked())
    const close = await screen.findByRole('button', { name: /close/i })
    expect(close).not.toBeDisabled()
    fireEvent.click(close)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Escape closes the history and gives the focus back to the trigger', async () => {
    const trigger = renderLocked()
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'Enter' })
    await screen.findByRole('dialog')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('a lost read shows an alert whose Retry reads again', async () => {
    getSlotHistory.mockRejectedValueOnce(new Error('network'))
    fireEvent.click(renderLocked())
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("Couldn't load the history")
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No changes recorded yet.')).toBeInTheDocument()
    expect(getSlotHistory).toHaveBeenCalledTimes(2)
  })

  it('a failed history read shows an error instead of spinning forever', async () => {
    getSlotHistory.mockRejectedValue(new Error('Forbidden: this detachment is not in your scope.'))
    fireEvent.click(renderLocked())
    expect(await screen.findByText(/couldn.t load the history/i)).toBeInTheDocument()
  })
})

describe('HistoryButton dialog sizing', () => {
  it('never wider than the viewport', async () => {
    getSlotHistory.mockResolvedValue([])
    render(<HistoryButton detachmentId="det-1" branchName="McDo Talipapa" />)
    fireEvent.click(screen.getByRole('button', { name: /view guard assignment history/i }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.className).toMatch(/max-w-\[calc\(100vw-2rem\)\]/)
  })
})
