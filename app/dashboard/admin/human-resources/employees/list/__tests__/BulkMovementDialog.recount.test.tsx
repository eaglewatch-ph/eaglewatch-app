import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import BulkMovementDialog from '../BulkMovementDialog'
import type { BulkSelection } from '@/components/admin/queue-page/bulk-selection'

const sel: BulkSelection = { mode: 'filter', filter: { status: 'on_duty' }, excludedIds: [] }

describe('BulkMovementDialog: a failed recount fails closed', () => {
  it('rejected recount: alert + Apply disabled (captured 25 is under the gate); Retry -> 26 applies the typed gate and keeps the typed reason', async () => {
    const recount = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(26)
    render(
      <BulkMovementDialog
        open selection={sel} capturedCount={25} filterSummary="all" filter={{ status: 'on_duty' }}
        recount={recount} detachments={[]} onApply={vi.fn()} onResult={vi.fn()} onCancel={vi.fn()}
      />,
    )
    fireEvent.change(screen.getByLabelText('Movement'), { target: { value: 'resigned' } })
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: 'mass resignation' } })
    expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn.t recount the selection — try again\./)
    const apply = screen.getByRole('button', { name: 'Apply movement' }) as HTMLButtonElement
    expect(apply.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    const typed = await screen.findByLabelText('Type 26 to confirm')
    expect(recount).toHaveBeenCalledTimes(2)
    expect(recount).toHaveBeenLastCalledWith({ status: 'on_duty' })
    expect((screen.getByLabelText(/^Reason/) as HTMLTextAreaElement).value).toBe('mass resignation')
    expect(apply.disabled).toBe(true)
    fireEvent.change(typed, { target: { value: '26' } })
    expect(apply.disabled).toBe(false)
  })
})
