import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

const hint = vi.hoisted(() => vi.fn())
const audience = vi.hoisted(() => vi.fn())
const requireSaOrAdminPage = vi.hoisted(() => vi.fn())
const guardRead = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: (...a: unknown[]) => hint(...a) }))
vi.mock('@/lib/ai-grammar/rates-scope', () => ({ uirCoachingAudience: () => audience() }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: () => requireSaOrAdminPage() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: async () => undefined }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isAdmin: true }), canEditSection: () => true }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect:${to}`) } }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('../StackedUirEditor', () => ({ default: (p: { aiReviewHint?: boolean }) => <div data-testid="editor" data-hint={String(p.aiReviewHint)} /> }))
// A thenable, chainable builder: employees.maybeSingle() reads the guard (guardRead), every other chain resolves to one UIR.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const b: any = new Proxy({}, {
        get: (_t, k) => {
          if (k === 'then') return (res: (v: unknown) => void) => res({ data: [{ id: 'u1' }], error: null })
          if (k === 'maybeSingle') return () => guardRead(table)
          return () => b
        },
      })
      return b
    },
  }),
}))

import UirDayEditorPage from '../page'

const deferred = <T,>() => {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}
const ACCESS = { isAdmin: true, storeIds: [], detachmentIds: [] }
const GUARD = { id: 'g1', full_name: 'Ana Reyes', guard_code: 'C-1' }
const props = { params: Promise.resolve({ guardId: 'g1', date: '2026-11-03' }) }
const renderPage = async () => render(await UirDayEditorPage(props))
const HIST = '/dashboard/reports/securityassistant/uir/guards/g1/history#ai-coaching'

beforeEach(() => {
  hint.mockReset().mockResolvedValue(true)
  audience.mockReset().mockResolvedValue(false)
  requireSaOrAdminPage.mockReset().mockResolvedValue(ACCESS)
  guardRead.mockReset().mockResolvedValue({ data: GUARD })
})
afterEach(cleanup)

// MUTATION: ignore showCoaching (always render / never render the link) -> the on/off pair goes red.
describe('guard-day page coaching link', () => {
  it('audience false ⇒ no Coaching → link', async () => {
    await renderPage()
    expect(screen.queryAllByRole('link', { name: /Coaching/ })).toHaveLength(0)
  })

  // MUTATION: build the href from anything but the route guardId, or drop #ai-coaching -> red.
  it('audience true ⇒ a link to THIS guard\'s history coaching card, named for the guard', async () => {
    audience.mockResolvedValue(true)
    await renderPage()
    const link = screen.getByRole('link', { name: /Coaching/ })
    expect(link).toHaveAttribute('href', HIST)
    expect(link).toHaveAccessibleName('Coaching → for Ana Reyes')
    expect(screen.getByText('for Ana Reyes')).toHaveClass('sr-only')
  })

  // MUTATION: drop the `?? guard.guard_code ?? 'Guard'` fallback -> red.
  it('a guard with no name falls back to the guard code', async () => {
    audience.mockResolvedValue(true)
    guardRead.mockResolvedValue({ data: { ...GUARD, full_name: null } })
    await renderPage()
    expect(screen.getByRole('link', { name: 'Coaching → for C-1' })).toBeInTheDocument()
  })
})

describe('guard-day page starts the AI hints early (Task 10b)', () => {
  // MUTATION: move `const hintPromise = reviewHint(...)` below `await requireSaOrAdminPage()` (or back into the Promise.all) -> red.
  it('reviewHint and uirCoachingAudience are both called before the access lookup resolves', async () => {
    const access = deferred<typeof ACCESS>()
    requireSaOrAdminPage.mockReturnValue(access.promise)
    const page = UirDayEditorPage(props)
    await new Promise((r) => setTimeout(r, 0))
    expect(hint).toHaveBeenCalledWith('uir_review')
    expect(audience).toHaveBeenCalledTimes(1)
    access.resolve(ACCESS)
    render(await page)
    expect(screen.getByTestId('editor').getAttribute('data-hint')).toBe('true')
  })

  // MUTATION: start the hints after the guard read (below `await ...maybeSingle()`) -> red.
  it('both are called before the guard read resolves', async () => {
    const read = deferred<{ data: typeof GUARD }>()
    guardRead.mockReturnValue(read.promise)
    const page = UirDayEditorPage(props)
    await new Promise((r) => setTimeout(r, 0))
    expect(guardRead).toHaveBeenCalledTimes(1)
    expect(hint).toHaveBeenCalledTimes(1)
    expect(audience).toHaveBeenCalledTimes(1)
    read.resolve({ data: GUARD })
    render(await page)
  })
})
