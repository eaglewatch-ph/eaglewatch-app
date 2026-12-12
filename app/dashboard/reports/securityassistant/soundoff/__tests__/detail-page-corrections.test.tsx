import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'

// The detail page's correction entry points: Fix (admin tier + reports-admin EDIT + not your own record + an open duty) and the
// history block with Revert. requireSectionViewPage / requireSaOrAdmin return the TWO different access shapes (AdminAccess vs
// SaAccess); canEditSection, correctionControlsVisible and the client components are REAL, so handing the page's SaAccess to
// canEditSection (no `classifications`) would throw here. Seams: the two access gates, the own-record lookup, the open-duty
// classification and the history reader.
const order: string[] = []
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound') }, useRouter: () => router }))
vi.mock('next/link', () => ({ default: ({ href, children, ...p }: { href: string; children: ReactNode }) => <a href={href} {...p}>{children}</a> }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-05-10T12:00:00Z') }))
vi.mock('@/components/ConfirmDeleteForm', () => ({ default: () => <div>delete-form</div> }))
vi.mock('@/components/PhotoLightbox', () => ({ default: () => null }))
vi.mock('@/components/TamperRiskBadge', () => ({ default: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('../StaticMap', () => ({ default: () => null }))
vi.mock('../actions', () => ({ deleteSASoundoff: vi.fn() }))
vi.mock('../[id]/MergeDutyButton', () => ({ default: () => null }))
vi.mock('../[id]/FixEntry', () => ({ default: ({ check }: { check: unknown }) => <div data-testid="fix-entry">{JSON.stringify(check)}</div> }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-actions', () => ({ previewRevertCorrection: vi.fn(), revertSoundoffCorrection: vi.fn() }))

const RECORD: Record<string, unknown> = {
  id: 'so1', sa_id: 'sa1', submitted_by: 'u-sa', status: 'on_duty', type: 'start', shift: 'DS',
  submitted_at: '2026-05-07T03:00:00Z', latitude: null, longitude: null, photo_url: null, cities: null,
  created_by_correction_id: null, sa: { full_name: 'Juan Dela Cruz', photo_url: null, area: null },
}
const SESSION = { tag: 'session' }
const sessionClient = {
  ...SESSION,
  from: () => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'is', 'gte', 'lte', 'order']) b[m] = () => b
    b.single = async () => ({ data: RECORD })
    b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res)
    return b
  },
  storage: { from: () => ({ createSignedUrl: async () => ({ data: null }) }) },
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => sessionClient }))
let adminAvailable = true
const ADMIN_CLIENT = { tag: 'service-role' }
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => adminAvailable, createAdminClient: () => ADMIN_CLIENT }))

type AdminAccess = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; managerClassifications: string[]; restrictions: Set<string>
}
let adminAccess: AdminAccess
const requireSectionViewPage = vi.fn(async (..._a: unknown[]) => { order.push('view'); return adminAccess })
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: (...a: unknown[]) => requireSectionViewPage(...a) }))
// SaAccess: userId, roles, isAdmin, isSa, employeeId, storeIds. NO classifications, NO restriction set.
let saAccess: Record<string, unknown>
const requireSaOrAdmin = vi.fn(async () => { order.push('sa-or-admin'); return saAccess })
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: () => requireSaOrAdmin() }))

let own: { ok: true; ids: Set<string> } | { ok: false }
const loadOwnEmployeeIds = vi.fn(async (..._a: unknown[]) => own)
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: (...a: unknown[]) => loadOwnEmployeeIds(...a),
}))
let target: unknown
const classifyTargetOpenDuty = vi.fn(async (..._a: unknown[]) => target)
vi.mock('@/lib/sa-payroll/corrections/target-state', () => ({ classifyTargetOpenDuty: (...a: unknown[]) => classifyTargetOpenDuty(...a) }))
let history: unknown
const loadCorrectionHistoryFor = vi.fn(async (..._a: unknown[]) => history)
vi.mock('@/lib/sa-payroll/corrections/history', () => ({ loadCorrectionHistoryFor: (...a: unknown[]) => loadCorrectionHistoryFor(...a) }))

import Page from '../[id]/page'
import { previewRevertCorrection, revertSoundoffCorrection } from '@/app/dashboard/reports/admin/sa-payroll/correction-actions'
import type { CorrectionListItem } from '@/lib/sa-payroll/corrections/history'

const mk = (o: Partial<AdminAccess>): AdminAccess => ({
  userId: 'user-admin', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], managerClassifications: [], restrictions: new Set(), ...o,
})
const CORRECTOR = mk({ roles: ['admin'], isAdmin: true, classifications: ['sa'] })
const VIEW_ONLY = mk({ roles: ['admin'], isAdmin: true, classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:write']) })
const OPEN = { state: 'open', kind: 'unpaired_start', onDutyNow: false, target: { id: 'so1', submitted_at: '2026-05-07T03:00:00.000Z' } }
const applied = (o: Partial<CorrectionListItem> = {}): CorrectionListItem => ({
  id: 'c1', saId: 'sa1', saName: 'Juan Dela Cruz', soundoffId: 'so1', kind: 'correct_time', status: 'applied', reason: 'typo',
  requestedAt: '2026-05-08T01:00:00.000Z', proposedAt: null, decisionNote: null, reviewerProposedAt: null, targetSnapshot: null, decidedAt: '2026-05-08T01:00:00.000Z', decidedByName: 'Ana Admin', revertedAt: null,
  revertedByName: null, revertReason: null, fromAt: '2026-05-07T03:00:00.000Z', toAt: '2026-05-07T04:00:00.000Z', createdInTrash: false, ownLoginUnknown: false,
  targetInTrash: false, isLatestForRows: true, blockedByCorrectionId: null, requestedByOwnLogin: false, targetAt: '2026-05-07T04:00:00.000Z', targetType: 'start', ...o,
})
const params = Promise.resolve({ id: 'so1' })
const renderPage = async () => render(await Page({ params }))

beforeEach(() => {
  order.length = 0
  adminAvailable = true
  adminAccess = CORRECTOR
  saAccess = { userId: 'user-admin', roles: ['admin'], isAdmin: true, isSa: false, employeeId: null, storeIds: [] }
  own = { ok: true, ids: new Set(['someone-else']) }
  target = OPEN
  history = { ok: true, items: [] }
  Object.assign(RECORD, { type: 'start', status: 'on_duty', created_by_correction_id: null })
  for (const f of [requireSectionViewPage, requireSaOrAdmin, loadOwnEmployeeIds, classifyTargetOpenDuty, loadCorrectionHistoryFor]) f.mockClear()
})

describe('detail page: Fix entry', () => {
  it('still gates with requireSectionViewPage(\'reports-sa\') FIRST, then requireSaOrAdmin', async () => {
    await renderPage()
    expect(order.slice(0, 2)).toEqual(['view', 'sa-or-admin'])
    expect(requireSectionViewPage).toHaveBeenCalledWith('reports-sa')
  })

  it('a corrector on an OPEN duty gets the Fix entry; the real SaAccess shape (no classifications) never reaches canEditSection', async () => {
    await renderPage()
    expect(JSON.parse(screen.getByTestId('fix-entry').textContent!)).toEqual({
      state: 'open', target: { soundoffId: 'so1', saName: 'Juan Dela Cruz', kind: 'unpaired_start', at: '2026-05-07T03:00:00.000Z', onDutyNow: false },
    })
    expect(classifyTargetOpenDuty).toHaveBeenCalledWith(ADMIN_CLIENT, 'so1', Date.parse('2026-05-10T12:00:00Z'))
    expect(loadOwnEmployeeIds).toHaveBeenCalledWith(ADMIN_CLIENT, 'user-admin')
  })

  it('onDutyNow from the engine is handed through (the dialog then offers no Add End)', async () => {
    target = { ...OPEN, onDutyNow: true }
    await renderPage()
    expect(JSON.parse(screen.getByTestId('fix-entry').textContent!).target.onDutyNow).toBe(true)
  })

  it('a view-only admin (no reports-admin edit) gets the page but no Fix, and nothing is read for it', async () => {
    adminAccess = VIEW_ONLY
    await renderPage()
    expect(screen.queryByTestId('fix-entry')).toBeNull()
    expect(classifyTargetOpenDuty).not.toHaveBeenCalled()
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Start of Duty' })).toBeInTheDocument()
  })

  it('an admin whose OWN record this is gets the page but no Fix', async () => {
    own = { ok: true, ids: new Set(['sa1']) }
    await renderPage()
    expect(screen.queryByTestId('fix-entry')).toBeNull()
    expect(classifyTargetOpenDuty).not.toHaveBeenCalled()
  })

  it('a failed own-record lookup fails closed: no Fix', async () => {
    own = { ok: false }
    await renderPage()
    expect(screen.queryByTestId('fix-entry')).toBeNull()
  })

  it('a non-admin SA never gets Fix and no admin read happens', async () => {
    adminAccess = mk({ roles: ['sa', 'supervisor'], isAdmin: false })
    saAccess = { userId: 'u-sa', roles: ['sa', 'supervisor'], isAdmin: false, isSa: true, employeeId: 'sa1', storeIds: [] }
    await renderPage()
    expect(screen.queryByTestId('fix-entry')).toBeNull()
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
    expect(classifyTargetOpenDuty).not.toHaveBeenCalled()
  })

  it('a duty that is not open shows nothing', async () => {
    target = { state: 'not_open', target: null }
    await renderPage()
    expect(screen.queryByTestId('fix-entry')).toBeNull()
  })

  it('an UNAVAILABLE classification is handed to FixEntry as unavailable (it draws the muted note), never dropped', async () => {
    target = { state: 'unavailable' }
    await renderPage()
    expect(JSON.parse(screen.getByTestId('fix-entry').textContent!)).toEqual({ state: 'unavailable' })
  })

  it('no service-role client: the controls fail closed (no Fix, no classification)', async () => {
    adminAvailable = false
    own = { ok: true, ids: new Set() }
    await renderPage()
    // without the admin client the own-record lookup cannot run, so the controls fail closed
    expect(screen.queryByTestId('fix-entry')).toBeNull()
    expect(classifyTargetOpenDuty).not.toHaveBeenCalled()
  })

  it('a day-off record is never classified', async () => {
    Object.assign(RECORD, { type: 'day_off', status: 'day_off' })
    await renderPage()
    expect(classifyTargetOpenDuty).not.toHaveBeenCalled()
    expect(screen.queryByTestId('fix-entry')).toBeNull()
  })

  it('a row an admin ADDED carries the "Added by correction" badge', async () => {
    Object.assign(RECORD, { created_by_correction_id: 'c9' })
    await renderPage()
    expect(screen.getByText('Added by correction')).toBeInTheDocument()
  })
})

describe('detail page: correction history', () => {
  it('shows applied / reverted corrections, with Revert for a corrector', async () => {
    history = { ok: true, items: [applied()] }
    await renderPage()
    expect(screen.getByRole('heading', { name: 'Corrections' })).toBeInTheDocument()
    expect(screen.getByTestId('correction-line').textContent).toContain('Time corrected from')
    expect(screen.getByRole('button', { name: 'Revert' })).toBeInTheDocument()
    expect(loadCorrectionHistoryFor).toHaveBeenCalledWith(ADMIN_CLIENT, 'so1')
  })

  it('A1. reverting the correction that ADDED this very row sends the admin to the TARGET\'s page (this page would 404), and from the target\'s own page stays put', async () => {
    vi.mocked(previewRevertCorrection).mockResolvedValue({ warnings: [] })
    vi.mocked(revertSoundoffCorrection).mockResolvedValue({ ok: true })
    router.push.mockClear()
    // this page is so1 = the row an add_end CREATED; the correction's target is another sound-off
    history = { ok: true, items: [applied({ kind: 'add_end', soundoffId: 'target-1' })] }
    const first = await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Revert' }))
    fireEvent.change(screen.getByLabelText('Reason for reverting'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm revert' }))
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/dashboard/reports/securityassistant/soundoff/target-1'))
    first.unmount()
    router.push.mockClear()
    // here the page IS the target: nothing to navigate away from
    history = { ok: true, items: [applied({ kind: 'add_end', soundoffId: 'so1' })] }
    await renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Revert' }))
    fireEvent.change(screen.getByLabelText('Reason for reverting'), { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm revert' }))
    await waitFor(() => expect(revertSoundoffCorrection).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByLabelText('Reason for reverting')).toBeNull())
    expect(router.push).not.toHaveBeenCalled()
  })

  it('a view-only admin and the SA\'s own record see the lines but no Revert', async () => {
    history = { ok: true, items: [applied()] }
    adminAccess = VIEW_ONLY
    const first = await renderPage()
    expect(screen.getByTestId('correction-line')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Revert' })).toBeNull()
    first.unmount()
    adminAccess = CORRECTOR
    own = { ok: true, ids: new Set(['sa1']) }
    await renderPage()
    expect(screen.getByTestId('correction-line')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Revert' })).toBeNull()
  })

  it('an SA reads their own history with the SESSION client (RLS)', async () => {
    adminAccess = mk({ roles: ['sa', 'supervisor'], isAdmin: false })
    saAccess = { userId: 'u-sa', roles: ['sa', 'supervisor'], isAdmin: false, isSa: true, employeeId: 'sa1', storeIds: [] }
    history = { ok: true, items: [applied()] }
    await renderPage()
    expect(loadCorrectionHistoryFor.mock.calls[0][0]).toBe(sessionClient)
    expect(screen.getByTestId('correction-line')).toBeInTheDocument()
  })

  it('M2: the SERVICE-ROLE client is used for the history only when the admin may VIEW reports-admin; an admin denied that section reads through the session client (RLS)', async () => {
    history = { ok: true, items: [applied()] }
    const DENIED = mk({ roles: ['admin'], isAdmin: true, classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:all']) })
    adminAccess = DENIED
    const first = await renderPage()
    expect(loadCorrectionHistoryFor.mock.calls[0][0]).toBe(sessionClient)
    first.unmount()
    loadCorrectionHistoryFor.mockClear()
    adminAccess = VIEW_ONLY   // may view (only WRITE is restricted)
    await renderPage()
    expect(loadCorrectionHistoryFor.mock.calls[0][0]).toBe(ADMIN_CLIENT)
  })

  it('no corrections: no block at all; a failed read: a muted "couldn\'t load" note (role=status, never the empty look)', async () => {
    const first = await renderPage()
    expect(screen.queryByRole('heading', { name: 'Corrections' })).toBeNull()
    first.unmount()
    history = { ok: false }
    await renderPage()
    expect(screen.getByRole('status').textContent).toBe("Couldn't load correction history — reload to retry.")
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
