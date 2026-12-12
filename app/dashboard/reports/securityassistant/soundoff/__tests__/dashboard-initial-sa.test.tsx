// SoundoffDashboard seeds its SA filter from `initialSaId` (the server-validated
// ?sa_id=). Filtering stays client-side, so the stat cards still count everyone.
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('../SoundoffNewItemsBanner', () => ({ SoundoffNewItemsBanner: () => null }))
vi.mock('@/components/TamperRiskBadge', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteSoundoffs: vi.fn() }))

import SoundoffDashboard from '../SoundoffDashboard'

const ANA = '11111111-1111-4111-8111-111111111111'
const BERTO = '22222222-2222-4222-8222-222222222222'

const dayRow = (id: string, sa_id: string, name: string) => ({
  id, sa_id, submitted_at: '2026-10-04T01:00:00Z', submitted_by: 'u1', status: 'day_off', type: 'start',
  sa: { full_name: name, area: null },
}) as any

function renderDashboard(initialSaId?: string) {
  return render(
    <SoundoffDashboard
      pairedRows={[]}
      dayRows={[dayRow('d1', ANA, 'Ana Reyes'), dayRow('d2', BERTO, 'Berto Cruz')]}
      saOptions={[
        { id: ANA, full_name: 'Ana Reyes' },
        { id: BERTO, full_name: 'Berto Cruz' },
      ]}
      initialSaId={initialSaId}
      missingSAs={[]}
      isAdmin
      currentUserId="u-admin"
      today="2026-10-05"
      nowMs={Date.parse('2026-10-05T00:00:00Z')}
    />,
  )
}

describe('SoundoffDashboard initialSaId', () => {
  it('without initialSaId the filter starts on "All SAs"', () => {
    renderDashboard()
    expect(screen.getByRole('button', { name: /Filter by Security Assistant/i }).textContent).toMatch(/All SAs/)
    expect(screen.queryByText(/Clear filters/i)).toBeNull()
  })

  it('initialSaId pre-selects that SA in the filter', () => {
    renderDashboard(BERTO)
    const trigger = screen.getByRole('button', { name: /Filter by Security Assistant/i })
    expect(trigger.textContent).toMatch(/Berto Cruz/)
    expect(trigger.textContent).not.toMatch(/Ana Reyes/)
  })
})

// The dropdown can carry one extra SA (the linked, not-on-duty one) that the
// stat population must never include: the tiles are global and identical with
// or without ?sa_id=.
describe('Day-off Overdue tile ignores the linked SA appended to the dropdown', () => {
  const CARLA = '33333333-3333-4333-8333-333333333333'
  const onDuty = [
    { id: ANA, full_name: 'Ana Reyes' },
    { id: BERTO, full_name: 'Berto Cruz' },
  ]
  const tile = () => screen.getByText('Day-off Overdue').previousElementSibling!.textContent

  function renderWith(props: Record<string, unknown>) {
    return render(
      <SoundoffDashboard
        pairedRows={[]}
        dayRows={[dayRow('d1', ANA, 'Ana Reyes')]}
        missingSAs={[]}
        isAdmin
        currentUserId='u-admin'
        today='2026-10-05'
        nowMs={Date.parse('2026-10-05T00:00:00Z')}
        {...(props as any)}
      />,
    )
  }

  it('is identical with and without an off-duty linked SA', () => {
    const plain = renderWith({ saOptions: onDuty, statSaOptions: onDuty })
    const plainValue = tile()
    plain.unmount()
    renderWith({
      saOptions: [...onDuty, { id: CARLA, full_name: 'Carla Off-Duty' }],
      statSaOptions: onDuty,
      initialSaId: CARLA,
    })
    expect(plainValue).toBe('1')
    expect(tile()).toBe(plainValue)
  })
})
