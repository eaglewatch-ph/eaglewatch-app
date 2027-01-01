import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => refresh, noteServerReached: () => false, UNSAVED_EDITS_TOAST_TEXT: '' }))
vi.mock('../mutations', () => ({ saveSupervisorAssignment: vi.fn(), removeSupervisorAssignment: vi.fn(), saveSupervisorDayOff: vi.fn() }))
vi.mock('../load-actions', () => ({ readSupervisorSince: vi.fn() }))

import SupervisorPanel from '../SupervisorPanel'
import DayOffCard from '../DayOffCard'
import { removeSupervisorAssignment, saveSupervisorAssignment, saveSupervisorDayOff } from '../mutations'
import { buildPersonRows } from '../supervisor-rows'
import type { RowPoolInfo } from '@/lib/allowance/pool-scope'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import { detail, tabData } from './people-fixtures'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const onClose = vi.fn()
const mount = (computed: Partial<ComputedSupervisorRow> = {}) => {
  const data = tabData({}, computed)
  return render(
    <SupervisorPanel detachmentId="omega" detachmentName="Omega Ortigas" today="2026-10-14" row={buildPersonRows(data)[0]}
      options={[]} people={data.people} onWhy={vi.fn()} onClose={onClose} />,
  )
}
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('saving one person', () => {
  // Failure caught: a refused save clearing the form, or writing over what someone else saved meanwhile.
  it('a stale answer shows the text, keeps what was typed and reloads the page once', async () => {
    vi.mocked(saveSupervisorAssignment).mockResolvedValue({ error: 'Not saved. This was changed since you opened the page.', reread: true })
    mount({ client_subsidized: '1000' })
    type('Client pays', '2000')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This was changed since you opened the page')
    expect(value('Client pays')).toBe('2000')
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(saveSupervisorAssignment).toHaveBeenCalledWith({
      detachmentId: 'omega', employeeId: 'e1', expected: { client_subsidized: '1000' }, values: { client_subsidized: '2000' },
    })
  })

  // Failure caught: a person with no computed row showing blank amounts and sending "none" as what was seen, so that every
  // save of theirs is answered "stale".
  it('shows and sends back the stored amounts of a person the computation has no row for', async () => {
    vi.mocked(saveSupervisorAssignment).mockResolvedValue({ ok: true })
    const data = tabData({ rows: [], people: { e1: detail({ stored: { client_subsidized: '1200', agency_subsidized: null, standard_override: null } }) } })
    render(
      <SupervisorPanel detachmentId="omega" detachmentName="Omega Ortigas" today="2026-10-14" row={buildPersonRows(data)[0]}
        options={[]} people={data.people} onWhy={vi.fn()} onClose={onClose} />,
    )
    expect(value('Client pays')).toBe('1200')
    type('Client pays', '1500')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saveSupervisorAssignment).toHaveBeenCalledWith({
      detachmentId: 'omega', employeeId: 'e1', expected: { client_subsidized: '1200' }, values: { client_subsidized: '1500' },
    }))
  })

  it('a position change without a reason is not sent', () => {
    mount()
    type('Position', 'Supervisor')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Give a reason')
    expect(saveSupervisorAssignment).not.toHaveBeenCalled()
  })
})

describe('the day-off card', () => {
  // Failure caught: a day ticked, or an edit reopened, while the save ran being dropped by the answer for the earlier one.
  it('cannot be changed or cancelled while its save runs', async () => {
    let answer!: (result: { ok: true }) => void
    vi.mocked(saveSupervisorDayOff).mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    render(<DayOffCard detachmentId="omega" dayOff={null} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Sat' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Sun' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await act(async () => answer({ ok: true }))
  })
})

describe('removing someone', () => {
  it('is not sent without a reason, and is sent with what the panel showed once there is one', async () => {
    vi.mocked(removeSupervisorAssignment).mockResolvedValue({ ok: true })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Remove from site' }))
    expect(await dialog()).toHaveTextContent('Remove Ana Cruz from Omega Ortigas? This site will no longer show in their portal.')
    fireEvent.click(await dialogBtn('Remove'))
    expect(removeSupervisorAssignment).not.toHaveBeenCalled()
    type('Reason (required)', ' moved ')
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(removeSupervisorAssignment).toHaveBeenCalledWith({
      detachmentId: 'omega', employeeId: 'e1', reason: 'moved',
      expected: { position: 'Detachment Commander', shift: 'DS', promotion_order_label: null, position_since: '2026-01-05' },
    }))
  })
})

describe('filling the agency amount to reach the standard', () => {
  const pooled = (subs: number): RowPoolInfo => ({
    kind: 'main-pooled', subCount: 1, members: [], pooled: { ds_count: 8, ns_count: 17 },
    included: [{ detachment_id: 's36', name: '36th Site', total_actual: subs }], included_total: subs, actual_client: null, actual_agency: null,
  })
  const fill = () => screen.getByRole('button', { name: 'Fill in the agency amount to reach the standard' })

  it('takes off what the subs recorded, to the centavo', () => {
    mount({ handled: 24, standard: '3000', client_subsidized: '1000.1', total_actual: 1500.4, excess_lacking: -1499.6, pool: pooled(500.3) })
    fireEvent.click(fill())
    expect(value('Agency pays')).toBe('1499.6')
    expect(saveSupervisorAssignment).not.toHaveBeenCalled()
  })

  it('is blocked, with the reason as permanent text, when the agency amount would be below zero', () => {
    mount({ handled: 9, standard: '1000', client_subsidized: '800', total_actual: 1300, excess_lacking: 300, pool: pooled(500) })
    const button = fill()
    expect(button).toHaveAttribute('aria-disabled', 'true')
    const hint = document.getElementById(button.getAttribute('aria-describedby')!)!
    expect(hint).toHaveTextContent('Nothing to apply: the recorded amounts (including the sub-detachments) are already above the Standard.')
    fireEvent.click(button)
    expect(value('Agency pays')).toBe('')
  })

  // Failure caught: an emptied override still grading and filling against the old amount, which the same Save clears.
  it('offers no fill once a stored override is emptied: the standard is worked out after saving', () => {
    mount({ position: 'CCTV', standard: '2000', standard_override: '2000', client_subsidized: '500', total_actual: 500, excess_lacking: -1500 })
    expect(fill()).toBeInTheDocument()
    type('Standard amount for this site', '')
    expect(screen.queryByRole('button', { name: 'Fill in the agency amount to reach the standard' })).toBeNull()
    expect(screen.getByText('The standard is worked out after saving.')).toBeInTheDocument()
  })

  // Failure caught: the panel reading an amount with a word in it as none, while the list reads the number in it.
  it('reads a typed amount as the saved allowance is read', () => {
    mount({ handled: 24, standard: '3000' })
    type('Client pays', 'PHP 1,000')
    fireEvent.click(fill())
    expect(value('Agency pays')).toBe('2000')
  })
})
