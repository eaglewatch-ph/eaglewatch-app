// The "Days without DAR" tile and the filter chips share the REAL useUrlParams (module-level pending
// state). `url` stays frozen = useSearchParams() lagging behind a navigation that has not landed yet.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

const PATH = '/dashboard/admin/manhour/dar'
const { state } = vi.hoisted(() => ({
  state: { url: '', pushes: [] as string[], replaces: [] as string[] },
}))

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(state.url),
  usePathname: () => PATH,
  useRouter: () => ({
    push: (href: string) => { state.pushes.push(href) },
    replace: (href: string) => { state.replaces.push(href) },
    refresh: vi.fn(),
  }),
}))
vi.mock('next/link', () => ({
  default: ({ children, href, ...rest }: { children: React.ReactNode; href: string }) => <a href={href} {...rest}>{children}</a>,
}))

import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { DarHeroStats } from '../DarHeroStats'
import { DarFilters } from '../DarFilters'
import { computeDarReadiness } from '@/lib/dar/readiness'
import type { DarDashboardRow } from '@/lib/dar/list-dar-rows'

const row = (over: Partial<DarDashboardRow>): DarDashboardRow => ({
  detachment_id: 'd1', detachment_name: 'Store One', client_id: null, store_group: null, group_label: null,
  client_label: null, is_dar_enabled: true, dar_owns_hours_from: null, dar_hours_owned_today: false,
  batch_id: null, batch_number: null, payroll_period: null, dmc_deadline_label: '—', dmc_overdue: false,
  payroll_release_label: '—', dar_status: 'not_started', submitted_at: null, submitted_by_name: null,
  mismatch_ds: null, mismatch_ns: null, total_active_posts: 0, posts_in_roster: 0, hidden_posts_count: 0,
  supervisors_count: 1, active_coverage_count: 0, supervisor_warning: false, can_open_count: 1,
  readiness: computeDarReadiness({
    activePosts: 0, supervisors: [{ status: 'on_duty', user_id: 'u1', linked_user_ids: null }], coverers: [], hasDutyWindows: true,
  }),
  completion_pct: null, completion_mode: null, pool_integrity_days: null,
  days_without: 5, days_without_state: 'counted', never_filed: false, parent_detachment_id: null,
  ...over,
})

const tile = () => screen.getByRole('link', { name: /Sites ≥3 days without DAR/ })
const q = (href: string) => new URLSearchParams(href.split('?')[1] ?? '')

describe('DarHeroStats tile resolves pending filters at click time', () => {
  beforeEach(() => {
    state.url = ''; state.pushes.length = 0; state.replaces.length = 0
    __resetUrlParamsOptimistic()
    window.history.replaceState(null, '', PATH)
  })
  afterEach(() => cleanup())

  const mountBoth = (withoutActive = false) => render(
    <>
      <DarFilters currentDate="2026-10-01" today="2026-10-08" />
      <DarHeroStats rows={[row({})]} withoutActive={withoutActive} />
    </>,
  )

  it('chip, then tile before the chip lands: the tile navigation keeps the chip param and adds without=3', () => {
    mountBoth()
    const staleHref = tile().getAttribute('href')! // rendered BEFORE the chip click
    fireEvent.click(screen.getByRole('button', { name: 'B2' }))
    expect(state.replaces).toHaveLength(1)
    expect(q(state.replaces[0]).get('batch')).toBe('2')

    fireEvent.click(tile()) // no re-render happened in between: the tile still holds the stale href
    expect(q(staleHref).get('batch')).toBeNull()
    expect(state.pushes).toHaveLength(1)
    const next = q(state.pushes[0])
    expect(next.get('batch')).toBe('2')
    expect(next.get('without')).toBe('3')
  })

  it('tile, then chip while the tile navigation is in flight: the chip keeps without=3', () => {
    mountBoth()
    fireEvent.click(tile())
    expect(state.pushes).toHaveLength(1)
    expect(q(state.pushes[0]).get('without')).toBe('3')

    fireEvent.click(screen.getByRole('button', { name: 'B2' }))
    expect(state.replaces).toHaveLength(1)
    const next = q(state.replaces[0])
    expect(next.get('without')).toBe('3')
    expect(next.get('batch')).toBe('2')
  })

  it('when active, a plain click removes without and keeps the other params', () => {
    state.url = 'batch=2&without=3'
    window.history.replaceState(null, '', `${PATH}?${state.url}`) // the address bar matches useSearchParams()
    mountBoth(true)
    fireEvent.click(tile())
    expect(state.pushes).toEqual([`${PATH}?batch=2`])
  })

  it.each([
    ['ctrl', { ctrlKey: true }],
    ['meta', { metaKey: true }],
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
    ['middle button', { button: 1 }],
  ])('a %s click is left to the browser: not prevented, no router write', (_n, init) => {
    mountBoth()
    const notPrevented = fireEvent.click(tile(), init) // false when preventDefault was called
    expect(notPrevented).toBe(true)
    expect(state.pushes).toHaveLength(0)
    expect(state.replaces).toHaveLength(0)
    expect(tile().getAttribute('href')).toBe(`${PATH}?without=3`)
  })

  it('a plain click is prevented (the router write replaces the native navigation)', () => {
    mountBoth()
    expect(fireEvent.click(tile())).toBe(false)
  })
})
