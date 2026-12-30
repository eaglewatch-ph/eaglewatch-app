// Part A (PR #1533): the drawer links the guard's explanation through the viewing route (IAS: ?ias=<id>; RBTD: the movement's column).
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('../actions', () => ({ setIasGuardExplanation: vi.fn() }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))

import { CaseDrawer } from '../CaseDrawer'
import type { DeviationCaseRow, RbtdCaseRow } from '../lib/types'

afterEach(cleanup)

const IAS = '5f0c1d2e-0000-4000-8000-0000000000a1'
const MOV = '8b1a3f5e-0000-4000-8000-000000000001'
const ias = { kind: 'ias', id: IAS, iasId: IAS, guardName: 'Cruz, Juan', detachmentName: 'Eton', deviation: 'No time-in', source: 'biometric', filedAt: null, guardExplanationUrl: 'movement-documents/ias/u-1/1-a.pdf' } as DeviationCaseRow
const rb = { id: MOV, guardName: 'Reyes, Ana', detachmentName: 'Store 149', effectiveDate: '2026-06-01', reviewStatus: 'needs_review', violationCount: 2, guardExplanationUrl: 'https://old.example/storage/v1/object/public/photos/guard-movements/u-1/1-a.pdf' } as RbtdCaseRow
const drawer = (active: Parameters<typeof CaseDrawer>[0]['active'], canEdit: boolean) => render(
  <CaseDrawer active={active} today="2026-10-05" onClose={vi.fn()} onPickFiler={vi.fn()} onPickDetachment={vi.fn()} userId="u-1" canEdit={canEdit} />,
)

describe('CaseDrawer guard explanation link', () => {
  it('IAS case, read-only viewer: the ias route href', () => {
    drawer({ tab: 'deviation', row: ias }, false)
    expect(screen.getByText('View ↗').getAttribute('href')).toBe(`/api/movements/attachment?ias=${IAS}`)
  })
  it('IAS case, discipline editor: the "On file" link is the same route href', () => {
    drawer({ tab: 'deviation', row: ias }, true)
    expect(screen.getByText('View ↗').getAttribute('href')).toBe(`/api/movements/attachment?ias=${IAS}`)
  })
  it('RBTD case (legacy stored URL): the movement route on rbtd_guard_explanation_url', () => {
    drawer({ tab: 'rbtd', row: rb }, false)
    expect(screen.getByText('View ↗').getAttribute('href')).toBe(`/api/movements/attachment?m=${MOV}&col=rbtd_guard_explanation_url`)
  })
})

// The link put a DETACHMENT id into the store edit page (/master-lists/stores/<store id>), so it always ended on "not found".
describe('CaseDrawer detachment profile link', () => {
  const DET = '3c2b1a00-0000-4000-8000-0000000000d1'
  it.each([
    ['IAS', { tab: 'deviation', row: { ...ias, detachmentId: DET } }],
    ['RBTD', { tab: 'rbtd', row: { ...rb, detachmentId: DET } }],
  ] as const)('%s case: goes to the detachment page', (_kind, active) => {
    drawer(active, false)
    expect(screen.getByRole('link', { name: 'Detachment profile →' }).getAttribute('href')).toBe(`/dashboard/admin/clients/detachments/${DET}`)
  })
})
