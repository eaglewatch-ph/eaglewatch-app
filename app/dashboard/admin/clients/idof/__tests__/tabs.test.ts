import { describe, expect, it } from 'vitest'
import { IDOF_TABS, visibleTabs, tabForPath, qs } from '../tabs'

describe('IDOF hub tabs', () => {
  it('is ordered by the workflow with group separators', () => {
    expect(IDOF_TABS.map((t) => t.id)).toEqual([
      'history',
      'accounting',
      'yearly',
      'posts-vs-idof',
      'sheet-vs-idof',
      'post-proposals',
      'augmentation',
      'shift-changes',
    ])
    expect(IDOF_TABS.filter((t) => t.groupStart).map((t) => t.id)).toEqual(['posts-vs-idof', 'post-proposals', 'shift-changes'])
  })

  it('hides tabs whose section the admin cannot view', () => {
    expect(visibleTabs({ clients: false, 'reports-admin': true }).map((t) => t.id)).toEqual(['augmentation'])
    expect(visibleTabs({ clients: true, 'reports-admin': false }).map((t) => t.id)).not.toContain('augmentation')
  })

  it('maps paths to tabs', () => {
    expect(tabForPath('/dashboard/admin/clients/idof')).toBe('history')
    expect(tabForPath('/dashboard/admin/clients/idof/augmentation')).toBe('augmentation')
    expect(tabForPath('/dashboard/admin/clients/idof/yearly')).toBe('yearly')
    expect(tabForPath('/dashboard/admin/clients/idof/post-proposals/guide')).toBe('post-proposals')
    expect(tabForPath('/dashboard/admin/clients/idof/posts-vs-idof')).toBe('posts-vs-idof')
    expect(tabForPath('/dashboard/admin/clients/idof/sheet-vs-idof')).toBe('sheet-vs-idof')
    expect(tabForPath('/dashboard/admin/clients/idof/waiting-on-accounting')).toBe('accounting')
    expect(tabForPath('/dashboard/admin/clients/idof/shift-changes')).toBe('shift-changes')
  })

  it('Shift-Time Changes is the last tab: clients-section, "to review" pill that honours the scan cap', () => {
    expect(IDOF_TABS[IDOF_TABS.length - 1]).toMatchObject({
      id: 'shift-changes',
      label: 'Shift-Time Changes',
      href: '/dashboard/admin/clients/idof/shift-changes',
      section: 'clients',
      groupStart: true,
      badge: 'shiftChangesToReview',
      badgeCappedSource: 'shiftChangesToReviewCapped',
      badgeNoun: 'to review',
    })
    // Same permission the old page needed: a clients viewer sees it, a reports-admin-only viewer does not.
    expect(visibleTabs({ clients: true, 'reports-admin': false }).map((t) => t.id)).toContain('shift-changes')
    expect(visibleTabs({ clients: false, 'reports-admin': true }).map((t) => t.id)).not.toContain('shift-changes')
  })

  it('Waiting on Accounting is the 2nd tab (right after History Log), a clients-section tab with the one waiting count pill (History Log has none)', () => {
    expect(IDOF_TABS[1]).toMatchObject({
      id: 'accounting',
      label: 'Waiting on Accounting',
      href: '/dashboard/admin/clients/idof/waiting-on-accounting',
      section: 'clients',
      badge: 'idofWaitingOnAccounting',
      badgeNoun: 'waiting on Accounting',
      badgeHref: '/dashboard/admin/clients/idof/waiting-on-accounting',
    })
    const history = IDOF_TABS.find((t) => t.id === 'history')!
    expect(history.badge).toBeUndefined()
    expect(history.badgeHref).toBeUndefined()
    expect(visibleTabs({ clients: true, 'reports-admin': false }).map((t) => t.id)).toContain('accounting')
    expect(visibleTabs({ clients: false, 'reports-admin': true }).map((t) => t.id)).not.toContain('accounting')
  })
})

describe('qs', () => {
  it('drops the omitted key', () => {
    expect(qs({ tab: 'yearly', year: '2026' }, ['tab'])).toBe('?year=2026')
  })

  it('preserves every other key, including repeated keys', () => {
    const result = qs({ tab: 'history', client: ['a', 'b'], det: 'x' }, ['tab'])
    const params = new URLSearchParams(result.slice(1))
    expect(params.getAll('client')).toEqual(['a', 'b'])
    expect(params.get('det')).toBe('x')
    expect(params.has('tab')).toBe(false)
  })

  it('returns an empty string when nothing is left', () => {
    expect(qs({ tab: 'yearly' }, ['tab'])).toBe('')
    expect(qs({})).toBe('')
  })

  it('includes a leading "?" when non-empty', () => {
    expect(qs({ page: '2' })).toMatch(/^\?/)
  })

  it('skips undefined values', () => {
    expect(qs({ tab: undefined, page: '1' })).toBe('?page=1')
  })
})
