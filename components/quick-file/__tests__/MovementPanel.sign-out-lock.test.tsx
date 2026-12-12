// While a panel is kept open through a confirmed sign-out (formSwitchLocked), the movement type switch is locked: in the
// generic body the selector is disabled, and a typed form's onTypeChange is ignored (no different form mounts under the old id).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({ adminSubmitMovement: vi.fn(), createAOLikeMovement: vi.fn() }))
vi.mock('@/app/dashboard/supervisors-portal/roster/movement-actions', () => ({ submitGuardMovement: vi.fn() }))
vi.mock('@/lib/supabase/client', () => {
  const q: Record<string, unknown> = {}
  for (const m of ['from', 'select', 'in', 'order']) q[m] = () => q
  q.then = (cb: (r: { data: unknown[] }) => void) => cb({ data: [] })
  return { createClient: () => q }
})
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-05' }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/lib/movements/DuplicateMovementWarning', () => ({ default: () => null }))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({ default: () => null }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
vi.mock('@/components/deployment/FileForGuardModal', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
function Typed({ onTypeChange }: { onTypeChange?: (t: string) => void }) {
  return <button onClick={() => onTypeChange?.('on_emergency_leave')}>typed-switch</button>
}
function Other() { return <div>other-form</div> }
vi.mock('@/lib/movements/form-registry', () => ({
  MOVEMENT_FORM_REGISTRY: {
    on_sick_leave: (p: Parameters<typeof Typed>[0]) => Typed(p),
    on_emergency_leave: () => Other(),
  },
}))

import MovementPanel from '../MovementPanel'

const guard = { id: 'g1', full_name: 'Dela Cruz, Juan', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd1', photo_url: null } as never
const panel = (initialType: string, formSwitchLocked?: boolean) => render(
  <MovementPanel userId="u1" guard={guard} audience="admin" viewerIsAdmin detachments={[{ id: 'd1', name: 'Alpha' }]}
    initialType={initialType} formSwitchLocked={formSwitchLocked} onClose={vi.fn()} onSubmitted={vi.fn()} toggle={null} />,
)
afterEach(cleanup)

describe('MovementPanel formSwitchLocked', () => {
  it('typed form: switches normally', () => {
    panel('on_sick_leave')
    fireEvent.click(screen.getByText('typed-switch'))
    expect(screen.getByText('other-form')).toBeTruthy()
  })

  it('typed form: ignores a type switch while locked', () => {
    panel('on_sick_leave', true)
    fireEvent.click(screen.getByText('typed-switch'))
    expect(screen.queryByText('other-form')).toBeNull()
    expect(screen.getByText('typed-switch')).toBeTruthy()
  })

  it('generic body: the movement type selector is enabled normally and disabled while locked', () => {
    const { unmount } = panel('assignment_order')
    expect(screen.getAllByRole('combobox')[0]).not.toHaveProperty('disabled', true)
    unmount()
    panel('assignment_order', true)
    const select = screen.getAllByRole('combobox')[0]
    expect(select).toHaveProperty('disabled', true)
    expect(select.getAttribute('aria-disabled')).toBe('true')
  })
})
