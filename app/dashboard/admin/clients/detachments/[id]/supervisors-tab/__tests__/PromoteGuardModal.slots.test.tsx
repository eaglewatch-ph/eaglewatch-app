import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const m = vi.hoisted(() => ({
  search: vi.fn(),
  promote: vi.fn(),
  slots: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
  save: vi.fn(),
}))
vi.mock('../mutations', () => ({ saveSupervisorAssignment: m.save }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.breadcrumb }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: m.search }))
vi.mock('@/lib/employees/reclassify', () => ({
  promoteGuardToSupervisor: m.promote,
  getSupervisorAssignmentsForEmployee: m.slots,
}))

import PromoteGuardModal from '../PromoteGuardModal'

const GUARD = { id: 'g1', full_name: 'Gil Sample', guard_code: '123', status: 'reserve', detachment_name: null }
const ok = (slotsRemoved: Array<{ detachmentId: string; position: string | null }>, accounts: unknown[] = []) => ({
  ok: true as const,
  data: {
    fromType: 'guard', toType: 'supervisor', direction: 'promote', position: 'Supervisor',
    slotsRemoved, slotAdded: null, loginAccessRequested: true, accounts, expected: null as unknown,
  },
})

async function pickGuard(reason = 'Passed the exam') {
  fireEvent.change(screen.getByPlaceholderText(/Search a guard/), { target: { value: 'gil' } })
  fireEvent.click(await screen.findByRole('button', { name: /Gil Sample/ }))
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: reason } })
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  m.search.mockResolvedValue([GUARD])
  m.slots.mockResolvedValue([])
  m.promote.mockResolvedValue(ok([]))
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('PromoteGuardModal slot removal (R1-F1)', () => {
  it('warns before promoting and lists the slots that will be removed', async () => {
    m.slots.mockResolvedValue([
      { detachment_id: 'd1', detachment_name: 'Store A', position: 'Safety Marshal' },
      { detachment_id: 'd2', detachment_name: 'Store B', position: null },
    ])
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} onPromoted={() => {}} />)
    await pickGuard()
    expect(m.slots).toHaveBeenCalledWith('g1')
    const warning = await screen.findByText(/Every current detachment slot/)
    await waitFor(() => expect(warning).toHaveTextContent('Currently: Store A (Safety Marshal); Store B.'))
  })

  it('shows the generic warning when the slots cannot be listed', async () => {
    m.slots.mockRejectedValue(new Error('x'))
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} onPromoted={() => {}} />)
    await pickGuard()
    expect(await screen.findByText(/Every current detachment slot/)).not.toHaveTextContent('Currently')
  })

  it('reports the removed slots in the result toast', async () => {
    m.promote.mockResolvedValue(ok([{ detachmentId: 'd1', position: 'Safety Marshal' }, { detachmentId: 'd2', position: null }]))
    const onPromoted = vi.fn()
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} onPromoted={onPromoted} />)
    await pickGuard()
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    await waitFor(() => expect(onPromoted).toHaveBeenCalledTimes(1))
    expect(toast.message).toHaveBeenCalledWith(expect.stringContaining('Removed from 2 detachment slots.'))
  })

  it('keeps the skipped-account text next to the removed count', async () => {
    m.promote.mockResolvedValue(ok([{ detachmentId: 'd1', position: null }], [
      { accountId: 'a1', email: 'a@example.com', status: 'skipped', reason: 'account_deactivated' },
    ]))
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} onPromoted={() => {}} />)
    await pickGuard()
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    await waitFor(() => expect(toast.message).toHaveBeenCalled())
    const text = toast.message.mock.calls[0][0] as string
    expect(text).toContain('Removed from 1 detachment slot.')
    expect(text).toContain('a@example.com is deactivated')
  })

  it('says nothing extra when no slot was removed and no account skipped', async () => {
    const onPromoted = vi.fn()
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} onPromoted={onPromoted} />)
    await pickGuard()
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    await waitFor(() => expect(onPromoted).toHaveBeenCalledTimes(1))
    expect(toast.message).not.toHaveBeenCalled()
  })
})

describe('PromoteGuardModal reason and position', () => {
  it('cannot promote until a reason is typed, then sends it with the chosen position', async () => {
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} onPromoted={() => {}} />)
    await pickGuard('   ')
    expect(screen.getByRole('button', { name: 'Promote' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Passed the exam' } })
    fireEvent.change(screen.getByLabelText('Position'), { target: { value: 'Detachment Commander' } })
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    await waitFor(() => expect(m.promote).toHaveBeenCalledWith(expect.objectContaining({ position: 'Detachment Commander', reason: 'Passed the exam' })))
  })
})

describe('PromoteGuardModal rejected action (R2-F1)', () => {
  it('shows fixed could-not-confirm text, leaves a breadcrumb and refreshes once; nothing escapes', async () => {
    m.promote.mockRejectedValue(new Error('network'))
    const onPromoted = vi.fn()
    const onClose = vi.fn()
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={onClose} onPromoted={onPromoted} />)
    await pickGuard()
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    expect(await screen.findByText('Could not confirm the role change. Reload the page to see the current role.')).toBeInTheDocument()
    expect(screen.queryByText(/network/)).toBeNull()
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachment-supervisors:promote-guard')
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
    expect(onPromoted).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a rejection with the server unreachable: no refresh, the connection toast is shown, the fixed text stays; a returned { error } after it still refreshes once', async () => {
    ping.setReachable(false)
    m.promote.mockRejectedValueOnce(new Error('network'))
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} onPromoted={() => {}} />)
    await pickGuard()
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    expect(await screen.findByText('Could not confirm the role change. Reload the page to see the current role.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Promote' })).toBeEnabled())
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
    // the server is back; the retry comes back with a returned error (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    m.promote.mockResolvedValueOnce({ error: 'Could not change the role, and nothing was changed. Try again.' })
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    expect(await screen.findByText(/nothing was changed/)).toBeInTheDocument()
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })

  it('a returned uncertain error shows its text and refreshes once; nothing closes', async () => {
    m.promote.mockResolvedValue({ error: 'Could not confirm the role change. Reload the page to see the current role.', uncertain: true })
    const onPromoted = vi.fn()
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} onPromoted={onPromoted} />)
    await pickGuard()
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    expect(await screen.findByText('Could not confirm the role change. Reload the page to see the current role.')).toBeInTheDocument()
    expect(m.refresh).toHaveBeenCalledTimes(1)
    expect(onPromoted).not.toHaveBeenCalled()
  })

  it('a returned { error } keeps its own text and does not refresh', async () => {
    m.promote.mockResolvedValue({ error: 'Could not change the role, and nothing was changed. Try again.' })
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} onPromoted={() => {}} />)
    await pickGuard()
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    expect(await screen.findByText(/nothing was changed/)).toBeInTheDocument()
    expect(m.refresh).not.toHaveBeenCalled()
  })
})

describe('PromoteGuardModal: a returned uncertain error repaints through the reachability probe', () => {
  it('uncertain with the server unreachable: no refresh, the unsaved-edits toast is shown, the dialog stays and unlocks', async () => {
    ping.setReachable(false)
    m.promote.mockResolvedValue({ error: 'Could not confirm the role change. Reload the page to see the current role.', uncertain: true })
    const onPromoted = vi.fn()
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} onPromoted={onPromoted} />)
    await pickGuard()
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    expect(await screen.findByText('Could not confirm the role change. Reload the page to see the current role.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Promote' })).toBeEnabled())
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
    expect(onPromoted).not.toHaveBeenCalled()
  })
})

describe('PromoteGuardModal — shift and dates after the promotion', () => {
  const promote = async (position?: string) => {
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={() => {}} />)
    await pickGuard()
    if (position) fireEvent.change(screen.getByLabelText('Position'), { target: { value: position } })
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1))
    return m.save.mock.calls[0][0]
  }
  const expected = (value: unknown) => m.promote.mockResolvedValue({ ok: true, data: { ...ok([]).data, expected: value } })
  beforeEach(() => { m.save.mockResolvedValue({ ok: true }) })

  // Failure caught: a guard the promotion already put on the list being added a second time.
  it('edits the person the promotion put on the list', async () => {
    expected({ assigned: true, position: 'Supervisor Reliever', shift: null, promotion_order_label: null, position_since: '2026-10-14', supervisor_since: null })
    expect(await promote()).toEqual({
      detachmentId: 'det-1', employeeId: 'g1',
      expected: { position_since: '2026-10-14', supervisor_since: null },
      values: { position_since: '2026-10-14', supervisor_since: '2026-10-14' },
    })
  })

  it('saves only the date for a Security Assistant, keeping a "Supervisor since" already on file', async () => {
    expected({ assigned: true, position: 'Security Assistant', shift: null, promotion_order_label: null, position_since: '2026-10-14', supervisor_since: '2020-01-01' })
    expect(await promote('Security Assistant')).toEqual({
      detachmentId: 'det-1', employeeId: 'g1', expected: { position_since: '2026-10-14' }, values: { position_since: '2026-10-14' },
    })
  })

  // A demotion undone the same day continues the old period. Failure caught: the pre-filled today replacing its real start date.
  const kept = { assigned: true, position: 'Supervisor Reliever', shift: null, promotion_order_label: null, position_since: '2025-01-10', supervisor_since: null }
  const promoteKept = async (fill: () => void) => {
    m.promote.mockResolvedValue({ ok: true, data: { ...ok([]).data, expected: kept, periodKept: true } })
    const onClose = vi.fn()
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={onClose} />)
    await pickGuard()
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  }

  it('a continued period keeps its start date when the date was left alone; the shift is saved and the dialog says so', async () => {
    await promoteKept(() => fireEvent.change(screen.getByLabelText('Shift'), { target: { value: 'NS' } }))
    expect(m.save.mock.calls).toEqual([[{ detachmentId: 'det-1', employeeId: 'g1', expected: { shift: null }, values: { shift: 'NS' } }]])
    expect(toast.message).toHaveBeenCalledWith(expect.stringContaining('the old start date was kept'))
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('a date the user picked is saved over the start of a continued period', async () => {
    await promoteKept(() => fireEvent.change(screen.getByLabelText('From which date?'), { target: { value: '2026-10-01' } }))
    expect(m.save.mock.calls).toEqual([[{
      detachmentId: 'det-1', employeeId: 'g1',
      expected: { position_since: '2025-01-10', supervisor_since: null }, values: { position_since: '2026-10-01', supervisor_since: '2026-10-01' },
    }]])
    expect(toast.message).not.toHaveBeenCalled()
  })

  // Failure caught: a refused second Security Assistant closing the dialog as if promoted, or going on to the second step.
  it('shows why a Security Assistant promotion was refused and does nothing else', async () => {
    const error = 'That store already has a Security Assistant. Pick another detachment, or remove the current one first.'
    m.promote.mockResolvedValue({ error })
    const onPromoted = vi.fn()
    const onClose = vi.fn()
    render(<PromoteGuardModal today="2026-10-14" detachmentId="det-1" onClose={onClose} onPromoted={onPromoted} />)
    await pickGuard()
    fireEvent.change(screen.getByLabelText('Position'), { target: { value: 'Security Assistant' } })
    fireEvent.click(screen.getByRole('button', { name: 'Promote' }))
    expect(await screen.findByText(error)).toBeInTheDocument()
    expect(m.save).not.toHaveBeenCalled()
    expect(onPromoted).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })
})
