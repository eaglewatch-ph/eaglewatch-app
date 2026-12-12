import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

// The roster buttons (+ Add Guard, the remove "×") are shown only on detachments the SERVER would
// accept the edit for (lib/dmc-add-guard.ts scopeError). A supervisor-only viewer who may browse
// every store must not get a dead button on the ones they do not supervise.

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/dmc',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/dmc-add-guard', () => ({ removeAddedGuard: vi.fn() }))
vi.mock('@/components/reports/AddGuardToDmcModal', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/SoundoffCellCard', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/EditCellModal', () => ({ default: () => null }))

import DtrPivotTable from '@/components/reports/dmc/DtrPivotTable'

const block = (id: string, name: string) => ({
  detachmentId: id,
  detachmentName: name,
  guards: [{ guardId: `g-${id}`, guardName: `Guard ${name}`, days: {}, totalHours: 0, manuallyAdded: true, dmcAddedGuardId: `added-${id}` }],
  totalHours: 0,
  authByDate: {},
  primarySa: null,
  clientGuardPool: [{ id: `p-${id}`, fullName: 'Pool Guard', guardCode: null, detachmentId: id, detachmentName: name, addability: 'on_duty' as const, outTag: null }],
})

const base = {
  detachmentBlocks: [block('det-1', 'Branch A'), block('det-2', 'Branch B')],
  dates: ['2026-06-01'],
  periodStart: '2026-06-01',
  periodEnd: '2026-06-15',
  payrollPeriods: [],
  stats: { totalGuards: 2, totalConfirmed: 0, totalExtensions: 0, unconfirmedCount: 0, needsAttentionCount: 0, editedCount: 0 },
  confirmedDetachmentIds: [],
  saOptions: [],
  currentSaFilter: null,
  currentStatusFilter: '',
  currentSearch: '',
  revalidatePath: '/dashboard/reports/dmc',
  soundoffSurface: 'reports-sa' as const,
  canResolveConflicts: true,
}

describe('DtrPivotTable — roster buttons follow the server scope', () => {
  afterEach(cleanup)

  it('supervisor out of scope on every detachment: no Add Guard, no Remove', () => {
    render(<DtrPivotTable {...base} isAdmin={false} showSaFilter viewer={{ userId: 'u', isAdmin: false, saDetachmentIds: [] }} rosterEditableDetachmentIds={[]} />)
    expect(screen.queryAllByRole('button', { name: '+ Add Guard' })).toHaveLength(0)
    expect(screen.queryAllByTitle('Remove from DMC')).toHaveLength(0)
  })

  it('in scope on one detachment: buttons only there', () => {
    render(<DtrPivotTable {...base} isAdmin={false} showSaFilter viewer={{ userId: 'u', isAdmin: false, saDetachmentIds: [] }} rosterEditableDetachmentIds={['det-2']} />)
    expect(screen.getAllByRole('button', { name: '+ Add Guard' })).toHaveLength(1)
    expect(screen.getAllByTitle('Remove from DMC')).toHaveLength(1)
  })

  it('admin (every detachment passed in): buttons everywhere', () => {
    render(<DtrPivotTable {...base} isAdmin viewer={{ userId: 'u', isAdmin: true, saDetachmentIds: [] }} rosterEditableDetachmentIds={['det-1', 'det-2']} />)
    expect(screen.getAllByRole('button', { name: '+ Add Guard' })).toHaveLength(2)
    expect(screen.getAllByTitle('Remove from DMC')).toHaveLength(2)
  })
})
