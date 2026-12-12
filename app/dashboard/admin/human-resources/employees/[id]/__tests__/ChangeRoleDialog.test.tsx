import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { clickWhenEnabled, confirmBtn, dialog, nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'

const m = vi.hoisted(() => ({
  change: vi.fn(),
  slots: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.breadcrumb }))
vi.mock('@/lib/employees/reclassify', () => ({
  changeEmployeeRole: m.change,
  getSupervisorAssignmentsForEmployee: m.slots,
}))
// The real picker keeps its own selection (seeded only from defaultValue); this stand-in does the same so a remount shows nothing chosen.
vi.mock('@/components/pickers/DetachmentPicker', async () => {
  const React = await import('react')
  return {
    default: function FakePicker({ onChange }: { onChange?: (d: { id: string } | null) => void }) {
      const [picked, setPicked] = React.useState('')
      return (
        <button type="button" data-testid="picker" onClick={() => { setPicked('det-1'); onChange?.({ id: 'det-1' }) }}>
          {picked ? 'picked det-1' : 'pick a detachment'}
        </button>
      )
    },
  }
})

import ChangeRoleDialog from '../ChangeRoleDialog'

const baseProps = {
  employeeId: 'emp-1', employeeName: 'Pat Sample', employeeType: 'supervisor', status: 'on_duty',
  accounts: [], canAddSlot: true,
}
const ui = (open: boolean) => <ChangeRoleDialog {...baseProps} open={open} onOpenChange={() => {}} />
const chooseTarget = (label: string) =>
  fireEvent.change(screen.getByLabelText(/Change from Supervisor to/), { target: { value: label } })
// demote and lateral moves require a reason
const submit = async () => {
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'because' } })
  fireEvent.click(await screen.findByRole('button', { name: 'Review change' }))
  await dialog()
  await clickWhenEnabled(confirmBtn('Change role'))
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  m.slots.mockResolvedValue([])
  m.change.mockResolvedValue({ error: 'stub' })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('ChangeRoleDialog slot selection (R1-B2)', () => {
  it('does not submit a detachment the form no longer shows after the target is switched away and back', async () => {
    render(ui(true))
    chooseTarget('sa')
    fireEvent.click(await screen.findByTestId('picker'))
    expect(screen.getByTestId('picker')).toHaveTextContent('picked det-1')
    chooseTarget('guard')
    expect(screen.queryByTestId('picker')).toBeNull()
    chooseTarget('sa')
    expect(screen.getByTestId('picker')).toHaveTextContent('pick a detachment')
    await submit()
    await waitFor(() => expect(m.change).toHaveBeenCalledTimes(1))
    expect(m.change.mock.calls[0][0]).toMatchObject({ toType: 'sa', detachmentId: null, slotPosition: null })
  })

  it('does not submit the previous detachment after the dialog is closed and reopened', async () => {
    const { rerender } = render(ui(true))
    chooseTarget('sa')
    fireEvent.click(await screen.findByTestId('picker'))
    rerender(ui(false))
    rerender(ui(true))
    chooseTarget('sa')
    expect(await screen.findByTestId('picker')).toHaveTextContent('pick a detachment')
    await submit()
    await waitFor(() => expect(m.change).toHaveBeenCalledTimes(1))
    expect(m.change.mock.calls[0][0]).toMatchObject({ detachmentId: null, slotPosition: null })
  })

  it('still submits the detachment while the picker shows it', async () => {
    render(ui(true))
    chooseTarget('sa')
    fireEvent.click(await screen.findByTestId('picker'))
    await submit()
    await waitFor(() => expect(m.change).toHaveBeenCalledTimes(1))
    expect(m.change.mock.calls[0][0]).toMatchObject({ detachmentId: 'det-1', slotPosition: 'Security Assistant' })
  })
})

describe('ChangeRoleDialog rejected action (R1-F2)', () => {
  it('does not claim nothing changed, leaves a breadcrumb and refreshes once', async () => {
    m.change.mockRejectedValue(new Error('network'))
    render(ui(true))
    chooseTarget('guard')
    await submit()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not confirm the role change. Reload the page to see the current role.')
    expect(alert.textContent).not.toMatch(/nothing was changed/i)
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'employee-profile:change-role')
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })

  it('server unreachable: no refresh, the connection toast shows and the fixed failure text stays', async () => {
    ping.setReachable(false)
    m.change.mockRejectedValue(new Error('network'))
    render(ui(true))
    chooseTarget('guard')
    await submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm the role change')
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Could not confirm the role change')
  })

  it('a returned uncertain error shows its text and refreshes once', async () => {
    m.change.mockResolvedValue({ error: 'Could not confirm the role change. Reload the page to see the current role.', uncertain: true })
    render(ui(true))
    chooseTarget('sa')
    await submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm the role change')
    expect(m.refresh).toHaveBeenCalledTimes(1)
  })

  it('a returned { error } keeps its own text and does not refresh', async () => {
    m.change.mockResolvedValue({ error: 'Could not change the role, and nothing was changed. Try again.' })
    render(ui(true))
    chooseTarget('sa')
    await submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('nothing was changed')
    expect(m.refresh).not.toHaveBeenCalled()
  })

  it('a redirect rejection is rethrown, not shown', async () => {
    m.change.mockRejectedValue(nextRedirect())
    render(ui(true))
    chooseTarget('sa')
    // the rethrow happens inside a transition; React surfaces it to the nearest error boundary, so only assert nothing is shown
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try { await submit() } catch { /* rethrown redirect */ }
    expect(screen.queryByText(/Could not confirm/)).toBeNull()
    spy.mockRestore()
  })
})

// A second Change role click while the recovery refresh is in flight would reclassify from the stale employee type the page still shows: the
// form stays locked (`pending`) until the refreshed profile lands, which holds only when the refresh runs inside the form's own transition.
describe('ChangeRoleDialog keeps the form locked until the refreshed profile lands', () => {
  const lockedThenReleased = async (gate: ReturnType<typeof holdNextRefresh>) => {
    await gate.started()
    expect(m.change).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Review change' })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Review change' })).toBeEnabled())
  }

  it('a returned uncertain error', async () => {
    m.change.mockResolvedValue({ error: 'Could not confirm the role change. Reload the page to see the current role.', uncertain: true })
    const gate = holdNextRefresh(m.refresh)
    render(<RefreshGate>{ui(true)}</RefreshGate>)
    chooseTarget('sa')
    await submit()
    await lockedThenReleased(gate)
  })

  it('a rejected action', async () => {
    m.change.mockRejectedValue(new Error('network'))
    const gate = holdNextRefresh(m.refresh)
    render(<RefreshGate>{ui(true)}</RefreshGate>)
    chooseTarget('sa')
    await submit()
    await lockedThenReleased(gate)
  })
})
