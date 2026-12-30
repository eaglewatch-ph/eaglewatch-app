import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

const getCloseStoreActivity = vi.hoisted(() => vi.fn())
vi.mock('../close-warning-actions', () => ({ getCloseStoreActivity }))

import TerminationDateDialog from '../TerminationDateDialog'
import ReactivateDialog from '../ReactivateDialog'

const TODAY = '2026-10-07'

describe('TerminationDateDialog', () => {
  it('defaults to today, caps at today, confirms the picked date', () => {
    const onConfirm = vi.fn()
    render(<TerminationDateDialog open storeLabel="Alpha" today={TODAY} onConfirm={onConfirm} onCancel={vi.fn()} />)
    const input = screen.getByLabelText('Termination date') as HTMLInputElement
    expect(input.value).toBe(TODAY)
    expect(input.max).toBe(TODAY)
    fireEvent.change(input, { target: { value: '2026-09-30' } })
    fireEvent.click(screen.getByRole('button', { name: 'Terminate' }))
    expect(onConfirm).toHaveBeenCalledWith('2026-09-30')
  })
  it('blocks a date before the start date with the copy, and a future date', () => {
    render(<TerminationDateDialog open storeLabel="Alpha" startDate="2026-10-01" today={TODAY} onConfirm={vi.fn()} onCancel={vi.fn()} />)
    const input = screen.getByLabelText('Termination date')
    fireEvent.change(input, { target: { value: '2026-09-30' } })
    expect(screen.getByText("The termination date can't be before the store's start date.")).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Terminate' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(input, { target: { value: '2026-10-08' } })
    expect(screen.getByText("The termination date can't be after today.")).toBeTruthy()
  })
  it('Cancel calls onCancel and shows a server error passed back', () => {
    const onCancel = vi.fn()
    render(<TerminationDateDialog open storeLabel="Alpha" today={TODAY} error="Boom" onConfirm={vi.fn()} onCancel={onCancel} />)
    expect(screen.getByText('Boom')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalled()
  })
})

// Advice only: it must never stand between the admin and Terminate.
describe('TerminationDateDialog: what is still happening at the store', () => {
  const open = () => render(<TerminationDateDialog open storeLabel="Alpha" storeId="d1" today={TODAY} onConfirm={vi.fn()} onCancel={vi.fn()} />)
  const terminate = () => screen.getByRole('button', { name: 'Terminate' }) as HTMLButtonElement

  it('shows the warning and leaves Terminate enabled', async () => {
    getCloseStoreActivity.mockResolvedValue({ ok: true, storeCount: 1, data: { assigned: 2, onDutyNow: 0, dutyAfter: 0, latestDutyAfter: null } })
    open()
    expect(await screen.findByText('2 guards are still assigned to this store.')).toBeTruthy()
    expect(getCloseStoreActivity).toHaveBeenCalledWith({ stores: { mode: 'ids', ids: ['d1'] }, endDate: TODAY })
    expect(terminate().disabled).toBe(false)
  })

  it('says it could not check when the read fails, and leaves Terminate enabled', async () => {
    getCloseStoreActivity.mockRejectedValue(new Error('network'))
    open()
    expect(await screen.findByText("Couldn't check for guards still at this store.")).toBeTruthy()
    expect(terminate().disabled).toBe(false)
  })
})

describe('TerminationDateDialog: Escape, busy, reset, empty', () => {
  const esc = () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  it('Escape calls onCancel', () => {
    const onCancel = vi.fn()
    render(<TerminationDateDialog open storeLabel="Alpha" today={TODAY} onConfirm={vi.fn()} onCancel={onCancel} />)
    esc()
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
  it('busy: Escape does not cancel and both buttons are disabled', () => {
    const onCancel = vi.fn()
    render(<TerminationDateDialog open busy storeLabel="Alpha" today={TODAY} onConfirm={vi.fn()} onCancel={onCancel} />)
    esc()
    expect(onCancel).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Terminate' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('resets to today on reopen, but not when today changes while open', () => {
    const props = { storeLabel: 'Alpha', onConfirm: vi.fn(), onCancel: vi.fn() }
    const { rerender } = render(<TerminationDateDialog open today={TODAY} {...props} />)
    fireEvent.change(screen.getByLabelText('Termination date'), { target: { value: '2026-09-30' } })
    rerender(<TerminationDateDialog open today="2026-10-08" {...props} />)
    expect((screen.getByLabelText('Termination date') as HTMLInputElement).value).toBe('2026-09-30')
    rerender(<TerminationDateDialog open={false} today="2026-10-08" {...props} />)
    rerender(<TerminationDateDialog open today="2026-10-08" {...props} />)
    expect((screen.getByLabelText('Termination date') as HTMLInputElement).value).toBe('2026-10-08')
  })
  it('an empty date shows the need-a-date copy, flags the input and keeps Terminate disabled', () => {
    render(<TerminationDateDialog open storeLabel="Alpha" today={TODAY} onConfirm={vi.fn()} onCancel={vi.fn()} />)
    const input = screen.getByLabelText('Termination date') as HTMLInputElement
    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByRole('alert').textContent).toBe("Set a termination date (the store's last day served).")
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect((screen.getByRole('button', { name: 'Terminate' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('ReactivateDialog', () => {
  it('mistake confirms without a date', () => {
    const onConfirm = vi.fn()
    render(<ReactivateDialog open storeLabel="Delta" endDate="2026-09-01" today={TODAY} onConfirm={onConfirm} onCancel={vi.fn()} />)
    fireEvent.click(screen.getByLabelText(/termination was a mistake/i))
    fireEvent.click(screen.getByRole('button', { name: 'Reactivate' }))
    expect(onConfirm).toHaveBeenCalledWith({ kind: 'mistake' })
  })
  it('reopened needs a date after the end date', () => {
    const onConfirm = vi.fn()
    render(<ReactivateDialog open storeLabel="Delta" endDate="2026-09-01" today={TODAY} onConfirm={onConfirm} onCancel={vi.fn()} />)
    fireEvent.click(screen.getByLabelText(/store reopened/i))
    const on = screen.getByLabelText('Reopened on') as HTMLInputElement
    fireEvent.change(on, { target: { value: '2026-09-01' } })
    expect((screen.getByRole('button', { name: 'Reactivate' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(on, { target: { value: '2026-10-01' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reactivate' }))
    expect(onConfirm).toHaveBeenCalledWith({ kind: 'reopened', on: '2026-10-01' })
  })
  it('several stores: says so and still asks', () => {
    render(<ReactivateDialog open storeLabel="12 stores" endDate={null} today={TODAY} onConfirm={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.getByText(/have a termination date/i)).toBeTruthy()
  })
})

describe('ReactivateDialog: Escape, busy, reset, a11y, min', () => {
  const esc = () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  it('Escape cancels; busy blocks Escape and disables the buttons', () => {
    const onCancel = vi.fn()
    const { unmount } = render(<ReactivateDialog open storeLabel="Delta" endDate="2026-09-01" today={TODAY} onConfirm={vi.fn()} onCancel={onCancel} />)
    esc()
    expect(onCancel).toHaveBeenCalledTimes(1)
    unmount()
    const onCancel2 = vi.fn()
    render(<ReactivateDialog open busy storeLabel="Delta" endDate="2026-09-01" today={TODAY} onConfirm={vi.fn()} onCancel={onCancel2} />)
    esc()
    expect(onCancel2).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Reactivate' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('reopening clears the choice; today changing while open does not', () => {
    const props = { storeLabel: 'Delta', endDate: '2026-09-01', onConfirm: vi.fn(), onCancel: vi.fn() }
    const { rerender } = render(<ReactivateDialog open today={TODAY} {...props} />)
    fireEvent.click(screen.getByLabelText(/termination was a mistake/i))
    rerender(<ReactivateDialog open today="2026-10-08" {...props} />)
    expect((screen.getByLabelText(/termination was a mistake/i) as HTMLInputElement).checked).toBe(true)
    rerender(<ReactivateDialog open={false} today="2026-10-08" {...props} />)
    rerender(<ReactivateDialog open today="2026-10-08" {...props} />)
    expect((screen.getByLabelText(/termination was a mistake/i) as HTMLInputElement).checked).toBe(false)
    expect((screen.getByRole('button', { name: 'Reactivate' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('names the radio group, formats the end date, and offers only days after it', () => {
    render(<ReactivateDialog open storeLabel="Delta" endDate="2026-09-01" today={TODAY} onConfirm={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.getByRole('group', { name: /why is this store being reactivated/i })).toBeTruthy()
    expect(screen.getByText('Terminated with last day September 1, 2026.')).toBeTruthy()
    fireEvent.click(screen.getByLabelText(/store reopened/i))
    const on = screen.getByLabelText('Reopened on') as HTMLInputElement
    expect(on.min).toBe('2026-09-02')
    fireEvent.change(on, { target: { value: '2026-09-01' } })
    expect(on.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByRole('alert').textContent).toBe("The reopening date must be after the store's termination date.")
  })
})
