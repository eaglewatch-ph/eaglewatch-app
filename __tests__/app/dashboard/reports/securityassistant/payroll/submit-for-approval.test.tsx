// @vitest-environment jsdom
// The Submit button mirrors the server gate (UX only): before the period's last day it is disabled with a neutral hint, and the
// confirm dialog names the period and the lock.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import SubmitForApproval from '@/app/dashboard/reports/securityassistant/payroll/SubmitForApproval'

afterEach(cleanup)

const base = { openDutyCount: 0, isPending: false, periodStart: '2026-11-01', periodEnd: '2026-11-15' }

describe('SubmitForApproval — before the last day', () => {
  it('opensOn set: the button is disabled, a neutral hint explains it, and the dialog cannot open', () => {
    render(<SubmitForApproval {...base} opensOn="2026-11-15" onConfirm={vi.fn()} />)
    const btn = screen.getByRole('button', { name: 'Submit for approval' })
    expect(btn).toBeDisabled()
    const hint = screen.getByText('You can submit from Nov 15, after your last duty in this period. Submit once per cutoff, not after each duty.')
    expect(btn).toHaveAttribute('aria-describedby', hint.id)
    expect(hint.className).not.toMatch(/red/)
    fireEvent.click(btn)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('opensOn null: enabled, and the dialog names the period dates and the lock', async () => {
    const onConfirm = vi.fn()
    render(<SubmitForApproval {...base} opensOn={null} onConfirm={onConfirm} />)
    const btn = screen.getByRole('button', { name: 'Submit for approval' })
    expect(btn).toBeEnabled()
    expect(screen.queryByText(/You can submit from/)).toBeNull()
    fireEvent.click(btn)
    const d = await dialog()
    expect(d).toHaveTextContent('Submit this DMC for Nov 1 – Nov 15 for approval?')
    expect(d).toHaveTextContent("After submitting, you can't edit cells, and no new sound-offs or inspections can be filed for any day in this period unless the submission is withdrawn or sent back.")
    fireEvent.click(await dialogBtn('Submit'))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('keeps the open-duty hint next to the disabled button', () => {
    render(<SubmitForApproval {...base} openDutyCount={2} opensOn="2026-11-15" onConfirm={vi.fn()} />)
    expect(screen.getByText(/2 incomplete duties — Submit will be refused/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Submit for approval' })).toBeDisabled()
  })
})
