import { describe, expect, it } from 'vitest'
import { sanitizePinnedPages, MOVED_PINNED_HREFS, PINNABLE_HREFS } from './pinned-pages'

describe('pinned pages that moved into the IDOF hub', () => {
  it('every alias target is a real pinnable page', () => {
    for (const to of Object.values(MOVED_PINNED_HREFS)) expect(PINNABLE_HREFS.has(to)).toBe(true)
  })
  it('an old Waiting on Accounting pin and an old Shift-Time Changes pin carry over, in place', () => {
    expect(sanitizePinnedPages(['/dashboard/admin/clients/idof?waiting=1', '/dashboard/admin/manhour', '/dashboard/admin/clients/detachments/shift-changes']))
      .toEqual(['/dashboard/admin/clients/idof/waiting-on-accounting', '/dashboard/admin/manhour', '/dashboard/admin/clients/idof/shift-changes'])
  })
  it('maps then dedupes: old and new pinned together collapse to one', () => {
    expect(sanitizePinnedPages(['/dashboard/admin/clients/idof/shift-changes', '/dashboard/admin/clients/detachments/shift-changes']))
      .toEqual(['/dashboard/admin/clients/idof/shift-changes'])
  })
  it('unknown hrefs are still dropped', () => {
    expect(sanitizePinnedPages(['/nope'])).toEqual([])
  })
})
