// @vitest-environment jsdom
// Destructive / irreversible buttons confirm in an AlertDialog, never
// window.confirm. window.confirm is mocked to TRUE here on purpose: the old
// code would call the action straight away, with no dialog.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const sendBack = vi.fn(async (..._a: unknown[]) => ({}))
const review = vi.fn(async (..._a: unknown[]) => ({}))
const del = vi.fn(async (..._a: unknown[]) => ({}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/actions', () => ({
  sendBackSAPayroll: (...a: unknown[]) => sendBack(...a),
  reviewSAPayroll: (...a: unknown[]) => review(...a),
  deleteSAPayroll: (...a: unknown[]) => del(...a),
}))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/actions', () => ({
  withdrawPayrollSubmission: vi.fn(async () => ({})),
}))

import ReviewPanel from '@/app/dashboard/reports/admin/sa-payroll/[id]/ReviewPanel'
import SubmitForApproval from '@/app/dashboard/reports/securityassistant/payroll/SubmitForApproval'

beforeEach(() => { window.confirm = vi.fn(() => true) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('admin ReviewPanel: send back + delete confirm in a dialog', () => {
  const panel = () => render(
    <ReviewPanel payrollDmcId="dmc-1" status="pending" reviewerNotes={null}
      submittedAt="2026-05-16T00:00:00Z" canReview canDelete />,
  )

  it('send back: nothing is called until the dialog is confirmed; cancel calls nothing; confirm calls once', async () => {
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Send back for re-editing' }))
    expect(sendBack).not.toHaveBeenCalled()
    expect(await dialog()).toBeTruthy()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(sendBack).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Send back for re-editing' }))
    fireEvent.click(await dialogBtn('Send back'))
    await waitFor(() => expect(sendBack).toHaveBeenCalledTimes(1))
    expect(sendBack).toHaveBeenCalledWith('dmc-1', undefined)
    expect(window.confirm).not.toHaveBeenCalled()
  })

  it('delete: same gate', async () => {
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Delete DMC' }))
    expect(del).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(del).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete DMC' }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(del).toHaveBeenCalledTimes(1))
    expect(window.confirm).not.toHaveBeenCalled()
  })

  it('approve / deny are unchanged (no dialog)', async () => {
    panel()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(review).toHaveBeenCalledTimes(1))
  })

  it('re-open for editing (approved) goes through the same send-back dialog', async () => {
    render(<ReviewPanel payrollDmcId="dmc-1" status="approved" reviewerNotes={null}
      submittedAt="2026-05-16T00:00:00Z" canReview canDelete={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Re-open for editing' }))
    expect(sendBack).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Send back'))
    await waitFor(() => expect(sendBack).toHaveBeenCalledTimes(1))
  })
})

describe('SA SubmitForApproval', () => {
  it('opens a dialog; the submit handler runs only after confirm; cancel runs nothing', async () => {
    const onConfirm = vi.fn()
    render(<SubmitForApproval openDutyCount={0} opensOn={null} periodStart="2026-05-01" periodEnd="2026-05-15" isPending={false} onConfirm={onConfirm} />)
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    expect(onConfirm).not.toHaveBeenCalled()
    expect(await screen.findByText(/After submitting, you can.t edit cells/)).toBeTruthy()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onConfirm).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    fireEvent.click(await dialogBtn('Submit'))
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1))
    expect(window.confirm).not.toHaveBeenCalled()
  })

  it('stays enabled while duties are open — the server refuses and explains; the hint warns', () => {
    render(<SubmitForApproval openDutyCount={2} opensOn={null} periodStart="2026-05-01" periodEnd="2026-05-15" isPending={false} onConfirm={vi.fn()} />)
    const btn = screen.getByRole('button', { name: 'Submit for approval' }) as HTMLButtonElement
    expect(btn.disabled).toBe(false)
    expect(btn.title).toBe('')
    expect(screen.getByText(/2 incomplete duties — Submit will be refused/)).toBeTruthy()
    expect(screen.queryByText(/to enable Submit/)).toBeNull()
  })

  it('is disabled while a request is pending', () => {
    render(<SubmitForApproval openDutyCount={0} opensOn={null} periodStart="2026-05-01" periodEnd="2026-05-15" isPending onConfirm={vi.fn()} />)
    expect((screen.getByRole('button', { name: 'Submit for approval' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
