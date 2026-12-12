// Sound-off dashboard: the split-duty notice (badge + admin merge link) and the
// bulk-delete warning for a duty whose End is deleted without its Start.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { dialog } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteSoundoffs: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/soundoff',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('../SoundoffNewItemsBanner', () => ({ SoundoffNewItemsBanner: () => null }))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))

import SoundoffDashboard, { type PairedRow, type SoundoffEntry } from '../SoundoffDashboard'

const so = (id: string, at: string): SoundoffEntry => ({
  id, sa_id: 'sa1', shift: 'DS', submitted_at: at, submitted_by: 'me', status: 'on_duty',
  sa: { full_name: 'Ann', area: 'Tarlac' },
})
const row = (start: SoundoffEntry, end: SoundoffEntry | null, extra: Partial<PairedRow> = {}): PairedRow => ({
  start, end, missingPriorEnd: false, restartGapMinutes: null, nextStartTime: null,
  inspectionCount: 0, inspectionsByStore: [], inspectionAvgScore: null, ...extra,
})
// Newest first, as the page builds them: the 15:09 restart, then the 05:58 duty.
const ROWS = [
  row(so('s2', '2026-10-07T07:09:31Z'), so('e2', '2026-10-07T10:24:03Z'), { restartGapMinutes: 0 }),
  row(so('s1', '2026-10-06T21:58:43Z'), so('e1', '2026-10-07T07:09:06Z'), { nextStartTime: '2026-10-07T07:09:31Z' }),
]

const renderIt = (isAdmin: boolean, unpairedEnds: { id: string; sa_id: string; submitted_at: string }[] = []) => render(
  <SoundoffDashboard
    pairedRows={ROWS} unpairedEnds={unpairedEnds} dayRows={[]} saOptions={[]} missingSAs={[]} isAdmin={isAdmin} currentUserId="me"
    today="2026-10-08" nowMs={Date.parse('2026-10-08T04:00:00Z')}
  />,
)

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('split-duty notice', () => {
  it('flags the quick restart and gives an admin the merge link to that Start', () => {
    renderIt(true)
    expect(screen.getAllByText('Started again a minute after the previous End of Duty').length).toBeGreaterThan(0)
    const links = screen.getAllByRole('link', { name: 'Review & merge with previous duty →' })
    expect(links.length).toBeGreaterThan(0)
    for (const a of links) expect(a).toHaveAttribute('href', '/dashboard/reports/securityassistant/soundoff/s2')
  })

  it('shows the badge but no merge link to a non-admin', () => {
    renderIt(false)
    expect(screen.getAllByText('Started again a minute after the previous End of Duty').length).toBeGreaterThan(0)
    expect(screen.queryByRole('link', { name: 'Review & merge with previous duty →' })).toBeNull()
  })
})

describe('bulk delete warning', () => {
  it('warns that deleting an End alone leaves its duty open', async () => {
    renderIt(true)
    fireEvent.click(screen.getAllByLabelText('Select end-of-duty sound-off for Ann')[1]) // e1 (second row)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await dialog()).toHaveTextContent('1 duty will be left with no End of Duty')
  })

  it('reads deleting the 15:09 End and the restart Start as one joined duty', async () => {
    renderIt(true)
    fireEvent.click(screen.getAllByLabelText('Select end-of-duty sound-off for Ann')[1]) // e1 (second row)
    fireEvent.click(screen.getAllByLabelText('Select start-of-duty sound-off for Ann')[0]) // s2 (first row)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('1 duty will then end at a different End of Duty.')
    expect(dlg).not.toHaveTextContent('left with no End of Duty')
  })

  it('counts the End left behind when an unshown extra End takes over the duty', async () => {
    // S1 → E1 → extra End (closes nothing, so not on screen) → S2 → E2.
    renderIt(true, [{ id: 'ex', sa_id: 'sa1', submitted_at: '2026-10-07T07:09:20Z' }])
    fireEvent.click(screen.getAllByLabelText('Select end-of-duty sound-off for Ann')[1]) // e1
    fireEvent.click(screen.getAllByLabelText('Select start-of-duty sound-off for Ann')[0]) // s2
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('1 duty will then end at a different End of Duty') // S1 now ends at the extra End
    expect(dlg).toHaveTextContent('1 End of Duty will no longer close any duty.') // E2
  })
})
