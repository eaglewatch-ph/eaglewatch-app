import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

const requireSaOrAdminPage = vi.hoisted(() => vi.fn())
const loadWindows = vi.hoisted(() => vi.fn())
const uirRows = vi.hoisted(() => ({ current: [] as Array<Record<string, unknown>> }))
const orArgs = vi.hoisted(() => ({ current: [] as string[] }))
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: async () => false }))
vi.mock('@/lib/ai-grammar/rates-scope', () => ({ uirCoachingAudience: async () => false }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: () => requireSaOrAdminPage() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: async () => undefined }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isAdmin: false }), canEditSection: () => true }))
vi.mock('@/lib/coverage-windows', () => ({ loadViewerCoverageWindows: (...a: unknown[]) => loadWindows(...a) }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect:${to}`) } }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/uir/actions', () => ({ updateUir: vi.fn() }))
// A thenable, chainable builder: employees.maybeSingle() reads the guard, v_uir_duty_day lists the duty-day ids, guard_uirs
// resolves to the rows under test and records the `.or()` scope filter it was given.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const b: any = new Proxy({}, {
        get: (_t, k) => {
          if (k === 'then') {
            return (res: (v: unknown) => void) =>
              res({ data: table === 'v_uir_duty_day' ? uirRows.current.map((r) => ({ uir_id: r.id })) : uirRows.current, error: null })
          }
          if (k === 'maybeSingle') return async () => ({ data: { id: 'g1', full_name: 'Ana Reyes', guard_code: 'C-1' } })
          if (k === 'or') return (arg: string) => { if (table === 'guard_uirs') orArgs.current.push(arg); return b }
          return () => b
        },
      })
      return b
    },
  }),
}))

import UirDayEditorPage from '../page'

const DATE = '2026-11-03'
const ACCESS = {
  isAdmin: false, userId: 'user-1', storeIds: [], detachmentIds: ['d-own'], headClientIds: [], ownStoreIds: [], ownDetachmentIds: ['d-own'],
}
const uir = (id: string, detachment_id: string) => ({
  id, uir_ref: id.toUpperCase(), incident_date: '2026-11-03T10:00:00Z', created_at: '2026-11-03T10:30:00Z', filed_at: '2026-11-03T10:30:00Z',
  review_status: 'pending', risk_category: null, who_text: 'w', what_text: 'x', when_text: null, where_text: null, why_text: null,
  actions_taken: null, agency_notified: false, guard_controllable: null, reviewer_notes: null, narrative_rev: 1,
  store_id: null, detachment_id,
})
const renderPage = async () => render(await UirDayEditorPage({ params: Promise.resolve({ guardId: 'g1', date: DATE }) }))
const window_ = (from: string, until: string) => ({ ok: true, windows: [{ detachmentId: 'd-cov', from, until }] })
const expandAll = () => screen.getAllByRole('button', { name: /^(Edit|View)$/ }).forEach((b) => fireEvent.click(b))

beforeEach(() => {
  orArgs.current = []
  uirRows.current = [uir('u-cov', 'd-cov'), uir('u-own', 'd-own')]
  requireSaOrAdminPage.mockReset().mockResolvedValue(ACCESS)
  loadWindows.mockReset().mockResolvedValue(window_('2026-11-01', '2026-11-05'))
})
afterEach(cleanup)

// MUTATION: drop the scopeOrWithCovered widening -> the covered detachment never reaches the filter, so the covering SA reads
// "No UIRs found" for a day the calendar showed; drop isCoveredViewOnly / `canEdit && !view_only` -> the covered row gets a Save button.
describe('guard-day page for a covering SA', () => {
  it('a window covering the day adds its detachment to the UIR filter, and the covered row is view-only (no Save edits) while the own row stays editable', async () => {
    await renderPage()
    expect(orArgs.current).toHaveLength(1)
    expect(orArgs.current[0]).toContain('d-own')
    expect(orArgs.current[0]).toContain('detachment_id.in.(d-cov)')
    expandAll()
    expect(screen.getAllByRole('button', { name: 'Save edits' })).toHaveLength(1)
    expect(screen.getAllByText('Covered site: view only')).toHaveLength(1)
    // The real risk control is rendered (not mocked): the covered card's four radios are disabled, the own card's stay enabled.
    const radios = screen.getAllByRole('radio') as HTMLInputElement[]
    expect(radios).toHaveLength(8)
    expect(radios.filter((r) => r.matches(':disabled'))).toHaveLength(4)
  })

  // MUTATION: ignore the date (pass the window unbounded) -> a window that ended before the day widens the filter and the row opens.
  it('a window that does not include the day leaves the own-scope filter unchanged', async () => {
    loadWindows.mockResolvedValue(window_('2026-11-10', '2026-11-12'))
    await renderPage()
    expect(orArgs.current[0]).not.toContain('d-cov')
  })

  // MUTATION: treat a failed read as "covers everything" (or throw) -> the filter widens / the page errors instead of keeping own scope.
  it('a failed coverage read leaves the own-scope filter unchanged', async () => {
    loadWindows.mockResolvedValue({ ok: false })
    await renderPage()
    expect(orArgs.current[0]).not.toContain('d-cov')
  })

  // MUTATION: decide view-only from the covered set alone -> after a failed coverage read the store arm can still return a covered-site
  // row, and it renders editable.
  it('a non-own row returned after a failed coverage read is still view-only', async () => {
    loadWindows.mockResolvedValue({ ok: false })
    // The viewer is assigned a store and the covered report was filed from it, at a foreign detachment: the store arm admits the row,
    // but isUirInOwnRowScope judges a row with a detachment by its detachment only, so it must stay read-only.
    requireSaOrAdminPage.mockResolvedValue({ ...ACCESS, storeIds: ['st-own'], ownStoreIds: ['st-own'] })
    uirRows.current = [{ ...uir('u-cov', 'd-cov'), store_id: 'st-own' }, uir('u-own', 'd-own')]
    await renderPage()
    expandAll()
    expect(screen.getAllByRole('button', { name: 'Save edits' })).toHaveLength(1)
    expect(screen.getAllByText('Covered site: view only')).toHaveLength(1)
    // Cards render in row order: the covered card's four risk radios are disabled, the own card's are not.
    const radios = screen.getAllByRole('radio') as HTMLInputElement[]
    expect(radios.map((r) => r.matches(':disabled'))).toEqual([true, true, true, true, false, false, false, false])
  })
})
