import { describe, expect, it } from 'vitest'
import { MCDO_ADMIN_PATHS, MCDO_SA_PATHS, heldHref, pagerHref, parsePageParam } from '../routes'

// Pager and filter links are built on the route the viewer is on: paging the admin Held tab must not bounce to the SA page.
describe('held list links', () => {
  it('stay on the admin Held tab and keep the reason filter', () => {
    expect(heldHref(MCDO_ADMIN_PATHS.held, 'ai_failed', 3)).toBe('/dashboard/admin/mcdo-uir-stats/held?reason=ai_failed&page=3')
    expect(heldHref(MCDO_ADMIN_PATHS.held, null, 2)).toBe('/dashboard/admin/mcdo-uir-stats/held?page=2')
    expect(heldHref(MCDO_ADMIN_PATHS.held, null)).toBe('/dashboard/admin/mcdo-uir-stats/held')
  })

  it('stay on the SA page for an SA', () => {
    expect(heldHref(MCDO_SA_PATHS.held, 'no_store_link', 2)).toBe('/dashboard/reports/securityassistant/uir/mcdo/held?reason=no_store_link&page=2')
  })

  it('keep every parameter the caller passes (the Overview list) and drop empty ones', () => {
    expect(pagerHref(MCDO_ADMIN_PATHS.overview, { list: 'failed', other: '' }, 2)).toBe('/dashboard/admin/mcdo-uir-stats?list=failed&page=2')
  })

  it('the Franchise pager stays on the viewer\'s route and keeps post and month', () => {
    const post = '11111111-1111-4111-8111-111111111111'
    expect(pagerHref(MCDO_ADMIN_PATHS.franchise, { post, month: '2026-11' }, 2)).toBe(`/dashboard/admin/mcdo-uir-stats/franchise?post=${post}&month=2026-11&page=2`)
    expect(pagerHref(MCDO_SA_PATHS.franchise, { post: null, month: '2026-11' }, 1)).toBe('/dashboard/reports/securityassistant/uir/mcdo/franchise?month=2026-11')
  })

  it('reads a bad page as page 1', () => {
    expect(['2', '0', '-1', 'abc', '1.5', undefined].map((v) => parsePageParam(v))).toEqual([2, 1, 1, 1, 1, 1])
  })
})
