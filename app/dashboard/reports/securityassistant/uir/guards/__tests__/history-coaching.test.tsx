import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { Suspense, Children, isValidElement, type ReactElement, type ReactNode } from 'react'

const getGuardCoaching = vi.hoisted(() => vi.fn())
const createClient = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({
  getGuardCoaching: (...a: unknown[]) => getGuardCoaching(...a),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-08', getRequestNow: () => Date.parse('2026-10-08T12:00:00+08:00') }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdminPage: async () => ({ isAdmin: true, roles: [], headClientIds: [], ownStoreIds: [], ownDetachmentIds: [] }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: async () => undefined }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: async () => null }))
vi.mock('@/components/nav/BackLink', () => ({ BackLink: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/components/reports/ReportStatusBadge', () => ({ default: () => null }))

import GuardUirHistoryPage from '../[guardId]/history/page'
import { GuardCoachingSection } from '../[guardId]/history/GuardCoachingSection'
import { Card } from '@/components/ui/card'
import { Table } from '@/components/ui/table'

const GUARD = '3f2b6c1e-8d4a-4b7e-9c10-2a5d7e9f0b11'
function stubClient() {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'is', 'order', 'limit', 'or', 'in', 'gte', 'lt']) b[m] = () => b
  b.range = () => Promise.resolve({ data: [], error: null, status: 200 })
  b.maybeSingle = () => Promise.resolve({ data: { id: GUARD, full_name: 'Guard One', guard_code: 'G-1' } })
  b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], count: 0 }).then(res)
  return { from: () => b }
}

/** Depth-first walk of an element tree, in document order. */
function flatten(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  Children.forEach(node, (c) => {
    if (!isValidElement(c)) return
    out.push(c)
    flatten((c.props as { children?: ReactNode }).children, out)
  })
  return out
}

// The page is an async Server Component; the coaching slot is an async child of <Suspense>. jsdom cannot stream, so the
// test does what Next does by hand: build the page tree, find the slot inside the boundary, await it, render what it returns.
async function coachingSlot() {
  const tree = flatten(await GuardUirHistoryPage({ params: Promise.resolve({ guardId: GUARD }) }))
  const boundary = tree.find((e) => e.type === Suspense)
  const section = boundary && flatten((boundary.props as { children?: ReactNode }).children).find((e) => e.type === GuardCoachingSection)
  return { tree, boundary, section }
}
async function renderSlot() {
  const { section } = await coachingSlot()
  if (!section) throw new Error('GuardCoachingSection is not mounted inside <Suspense> on the page')
  return render(await GuardCoachingSection(section.props as { guardId: string }))
}

const full = { categories: { grammar: 3 }, monthlyTrend: [{ month: '2026-09', checked: 10, proposed: 4 }], pairs: [] }
const empty = { categories: {}, monthlyTrend: [], pairs: [] }

beforeEach(() => {
  vi.clearAllMocks()
  createClient.mockImplementation(async () => stubClient())
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('guard UIR history page — coaching slot', () => {
  // MUTATION: remove <GuardCoachingSection> from the page -> every test below goes red
  it('mounts the section inside <Suspense fallback={null}> with the guard id from the URL', async () => {
    const { boundary, section } = await coachingSlot()
    expect(boundary).toBeDefined()
    expect((boundary!.props as { fallback?: unknown }).fallback).toBeNull()
    expect(section).toBeDefined()
    expect(section!.props).toEqual({ guardId: GUARD })
  })
  it('sits between the summary stats and the UIR table', async () => {
    const { tree, boundary } = await coachingSlot()
    const at = (e: ReactElement | undefined) => tree.indexOf(e as ReactElement)
    const cards = tree.filter((e) => e.type === Card)
    const table = tree.find((e) => e.type === Table)
    expect(cards).toHaveLength(5)
    expect(at(cards[4])).toBeLessThan(at(boundary))
    expect(at(boundary)).toBeLessThan(at(table))
  })
  it('the stat cards carry index-qualified keys', async () => {
    const { tree } = await coachingSlot()
    // The key sits on each card's link (the card is also a status filter).
    expect(tree.filter((e) => /^\d:/.test(String(e.key))).map((e) => e.key)).toEqual(
      ['0:Total UIRs', '1:Approved', '2:Pending', '3:For Revision / Rejected', '4:Filed late'],
    )
  })
  it('data ⇒ the coaching card appears', async () => {
    getGuardCoaching.mockResolvedValue({ ok: true, data: full })
    const { container } = await renderSlot()
    expect(getGuardCoaching).toHaveBeenCalledWith(GUARD, { from: '2025-10-09', toExclusive: '2026-10-09' })
    expect(container.querySelector('#ai-coaching')).not.toBeNull()
    expect(container.textContent).toMatch(/AI grammar coaching/)
  })
  it('{ ok: true, empty } (denied and "no data" look the same) ⇒ nothing at all', async () => {
    getGuardCoaching.mockResolvedValue({ ok: true, data: empty })
    const { container } = await renderSlot()
    expect(container.firstChild).toBeNull()
  })
  it('the action throws ⇒ one muted line, never the exception text', async () => {
    getGuardCoaching.mockRejectedValue(new Error('SUPABASE_SERVICE_ROLE_KEY missing'))
    const { container } = await renderSlot()
    expect(container.textContent).toBe("Coaching data couldn't be loaded.")
  })
})
