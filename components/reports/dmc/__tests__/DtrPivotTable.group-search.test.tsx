import type { ComponentProps } from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/dmc',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/dmc-add-guard', () => ({ removeAddedGuard: vi.fn() }))
vi.mock('@/components/reports/AddGuardToDmcModal', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/SoundoffCellCard', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/EditCellModal', () => ({ default: () => null }))

import DtrPivotTable from '../DtrPivotTable'

const guard = (id: string, name: string) => ({ guardId: id, guardName: name, days: {}, totalHours: 0 })
const block = (id: string, name: string, guardName: string, groupLabel: string | null) => ({
  detachmentId: id, detachmentName: name, guards: [guard(`g-${id}`, guardName)],
  totalHours: 0, authByDate: {}, primarySa: null, clientGuardPool: [], groupLabel,
})
const props = {
  detachmentBlocks: [
    block('a', 'Branch Alpha', 'Ana Reyes', 'Group 22 · Iloilo'),
    block('b', 'Branch Bravo', 'Ben Cruz', 'Group 3'),
    block('c', 'Branch Charlie', 'Cara Dizon', null),
    block('d', 'Branch Delta', 'Dan Evangelista', 'Group 30 · Bacolod'),
  ],
  dates: ['2026-06-01'], periodStart: '2026-06-01', periodEnd: '2026-06-15', payrollPeriods: [],
  stats: { totalGuards: 4, totalConfirmed: 0, totalExtensions: 0, unconfirmedCount: 0, needsAttentionCount: 0, editedCount: 0 },
  confirmedDetachmentIds: [], saOptions: [], currentSaFilter: null, isAdmin: true,
  currentStatusFilter: '', revalidatePath: '/dashboard/reports/dmc',
  viewer: { userId: 'u1', isAdmin: true, saDetachmentIds: [] },
  soundoffSurface: 'reports-sa' as const,
}
const renderWith = (search: string) =>
  render(<DtrPivotTable {...({ ...props, currentSearch: search } as unknown as ComponentProps<typeof DtrPivotTable>)} />)
const shown = () => ['Branch Alpha', 'Branch Bravo', 'Branch Charlie', 'Branch Delta'].filter((n) => screen.queryByText(n))

afterEach(cleanup)

describe('DtrPivotTable search matches the group label', () => {
  it('"iloilo" (a group NAME) keeps only that group\'s branch', () => {
    renderWith('iloilo')
    expect(shown()).toEqual(['Branch Alpha'])
  })
  it('"group 22" keeps it too, case-insensitively', () => {
    renderWith('GROUP 22')
    expect(shown()).toEqual(['Branch Alpha'])
  })
  it('still matches by branch name and by guard name', () => {
    renderWith('bravo')
    expect(shown()).toEqual(['Branch Bravo'])
    cleanup()
    renderWith('cara')
    expect(shown()).toEqual(['Branch Charlie'])
  })
  it('"group 3" keeps Group 3 only, not Group 30 (exact group number)', () => {
    renderWith('Group 3')
    expect(shown()).toEqual(['Branch Bravo'])
  })
  it('an empty search shows everything', () => {
    renderWith('')
    expect(shown()).toEqual(['Branch Alpha', 'Branch Bravo', 'Branch Charlie', 'Branch Delta'])
  })
})
