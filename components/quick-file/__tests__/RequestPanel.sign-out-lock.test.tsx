// While a panel is kept open through a confirmed sign-out (formSwitchLocked), nothing may mount a DIFFERENT request form:
// the new form would key its drafts on the signed-out account's id. The type selector's setter ignores a switch.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import RequestPanel from '../RequestPanel'
import { useRequestFormControls } from '@/components/guard-requests/request-form-controls-context'

vi.mock('@/components/guard-requests/RequestTypeTiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/guard-requests/RequestTypeTiles')>()),
  useConsecDoPolicy: () => true,
}))
vi.mock('@/components/admin/queue-page/GuardThumbnail', () => ({ default: () => null }))
function Switcher({ id }: { id: string }) {
  const controls = useRequestFormControls()
  return <div data-testid={`form-${id}`}><button onClick={() => controls?.onChangeType('transfer')}>switch-type</button></div>
}
vi.mock('@/components/guard-requests/forms/RequestVacationLeaveForm', () => ({ default: () => <Switcher id="vacation_leave" /> }))
vi.mock('@/components/guard-requests/forms/RequestSwapDayOffForm', () => ({ default: () => <Switcher id="swap_day_off" /> }))
vi.mock('@/components/guard-requests/forms/RequestConsecutiveDayOffForm', () => ({ default: () => <Switcher id="consecutive_day_off" /> }))
vi.mock('@/components/guard-requests/forms/RequestTransferForm', () => ({ default: () => <Switcher id="transfer" /> }))

const GUARD = { id: 'g1', full_name: 'Test Guard One', guard_code: 'G-001', guard_position: 'SG', detachment_id: 'd1' }
const panel = (locked?: boolean) => (
  <RequestPanel userId="u1" guard={GUARD} formSwitchLocked={locked} onClose={() => {}} onSubmitted={() => {}} toggle={null} />
)
afterEach(() => cleanup())

describe('RequestPanel formSwitchLocked', () => {
  it('switches the request form normally', () => {
    render(panel())
    fireEvent.click(screen.getByText('switch-type'))
    expect(screen.getByTestId('form-transfer')).toBeTruthy()
  })

  it('ignores a type switch while locked, keeping the mounted form', () => {
    render(panel(true))
    fireEvent.click(screen.getByText('switch-type'))
    expect(screen.getByTestId('form-vacation_leave')).toBeTruthy()
    expect(screen.queryByTestId('form-transfer')).toBeNull()
  })
})
