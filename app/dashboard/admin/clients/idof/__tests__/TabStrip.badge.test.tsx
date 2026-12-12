/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, it, expect, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { NavBadgeProvider } from '@/components/nav/NavBadgeContext'
import type { NavBadgeCounts } from '@/lib/nav/nav-badges'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/admin/clients/idof',
  useRouter: () => ({ push: vi.fn() }),
}))

import { TabStrip } from '../TabStrip'
import { IDOF_TABS } from '../tabs'

afterEach(cleanup)

const counts = (over: Partial<NavBadgeCounts>): NavBadgeCounts => ({
  pendingUsers: 0, unreadInbox: 0, pendingMovements: 0, pendingRequests: 0, openNcTags: 0, newWebsiteLeads: 0,
  pendingDailyReports: 0, pendingSaPayroll: 0, overdueAccessibility: 0, trashed: 0, pendingPostProposals: 0,
  likelySoundoffDuplicates: 0, pendingIdofHub: 0, shiftChangesToReview: 0, shiftChangesToReviewCapped: 0, pendingIdofHubCapped: 0,
  idofWaitingOnAccounting: 0, ...over,
})

async function renderStrip(c: NavBadgeCounts) {
  const promise = Promise.resolve(c)
  await act(async () => {
    render(
      <NavBadgeProvider promise={promise}>
        <TabStrip tabs={IDOF_TABS} />
      </NavBadgeProvider>,
    )
    await promise
  })
}

describe('IDOF TabStrip — Waiting on Accounting tab badge', () => {
  it('shows the count on the Waiting on Accounting tab (not History Log) with an accessible label', async () => {
    await renderStrip(counts({ idofWaitingOnAccounting: 6 }))
    const pill = await screen.findByLabelText('6 waiting on Accounting')
    expect(pill.textContent).toBe('6')
    const tab = screen.getByRole('tab', { name: /Waiting on Accounting/ })
    // A sibling of the tab link, never inside it (a nested <a> is invalid HTML).
    expect(tab.contains(pill)).toBe(false)
    expect(screen.getByRole('tab', { name: /Yearly Summary/ }).querySelector('[aria-label]')).toBeNull()
    expect(document.querySelectorAll('[data-tab-badge="history"]').length).toBe(0)
    expect(document.querySelectorAll('[data-tab-badge="accounting"]').length).toBe(1)
  })

  it('the count is a keyboard-reachable link to the Waiting on Accounting page; the tab goes there too', async () => {
    await renderStrip(counts({ idofWaitingOnAccounting: 6 }))
    const link = await screen.findByRole('link', { name: '6 waiting on Accounting — show them' })
    expect(link.getAttribute('href')).toBe('/dashboard/admin/clients/idof/waiting-on-accounting')
    expect(link.querySelector('a')).toBeNull()
    expect(link.closest('a') === link).toBe(true)
    expect(link.parentElement?.closest('a')).toBeNull()
    expect(link.getAttribute('tabindex')).not.toBe('-1')
    expect(screen.getByRole('tab', { name: /Waiting on Accounting/ }).getAttribute('href')).toBe('/dashboard/admin/clients/idof/waiting-on-accounting')
    expect(screen.getByRole('tab', { name: /History Log/ }).getAttribute('href')).toBe('/dashboard/admin/clients/idof')
  })

  it('renders no pill for a real zero', async () => {
    await renderStrip(counts({}))
    expect(screen.queryByLabelText(/waiting on Accounting/)).toBeNull()
  })

  it('a lost read shows the "?" pill, not a hidden zero', async () => {
    await renderStrip(counts({ unknown: ['idofWaitingOnAccounting'] }))
    const pill = await screen.findByTitle("Couldn't check")
    expect(pill.querySelector('.sr-only')?.textContent).toBe("Couldn't check waiting on Accounting count")
    expect(screen.getByRole('tab', { name: /Waiting on Accounting/ }).contains(pill)).toBe(false)
    // The "?" pill has no filter to open: plain, not a link.
    expect(pill.closest('a')).toBeNull()
  })
})

describe('IDOF TabStrip — Shift-Time Changes tab badge', () => {
  it('shows the count on the last tab', async () => {
    await renderStrip(counts({ shiftChangesToReview: 12 }))
    const pill = await screen.findByLabelText('12 to review')
    expect(pill.textContent).toBe('12')
    expect(pill.closest('[data-tab-badge]')?.getAttribute('data-tab-badge')).toBe('shift-changes')
  })
  it('a capped scan reads "N+" (a floor), like the sidebar pill did', async () => {
    await renderStrip(counts({ shiftChangesToReview: 40, shiftChangesToReviewCapped: 1 }))
    const pill = await screen.findByLabelText('at least 40 to review')
    expect(pill.textContent).toBe('40+')
  })
  it('a capped zero shows no pill', async () => {
    await renderStrip(counts({ shiftChangesToReviewCapped: 1 }))
    expect(screen.queryByLabelText(/to review/)).toBeNull()
  })
})

describe('IDOF TabStrip — phone dropdown carries the counts', () => {
  const optionTexts = () => Array.from(screen.getByLabelText('Select tab').querySelectorAll('option')).map((o) => o.textContent)
  it('shows each tab\'s count, incl. a capped "N+" and a "?" for a lost read', async () => {
    await renderStrip(counts({ idofWaitingOnAccounting: 6, shiftChangesToReview: 40, shiftChangesToReviewCapped: 1, unknown: ['pendingPostProposals'] }))
    await screen.findByLabelText('6 waiting on Accounting')
    const t = optionTexts()
    expect(t).toContain('Waiting on Accounting (6)')
    expect(t).toContain('Shift-Time Changes (40+)')
    expect(t).toContain('Post Proposals (?)')
    expect(t).toContain('History Log')
    expect(t).toContain('Augmentation')
  })
  it('real zeros add no suffix', async () => {
    await renderStrip(counts({}))
    await screen.findByLabelText('Select tab')
    expect(optionTexts()).toEqual(IDOF_TABS.map((x) => x.label))
  })
})

describe('IDOF TabStrip — tablist structure (aria-required-children)', () => {
  it('every non-hidden child of the tablist is a tab; count pills live outside it', async () => {
    await renderStrip(counts({ idofWaitingOnAccounting: 6, pendingPostProposals: 2, pendingDailyReports: 3 }))
    await screen.findByLabelText('6 waiting on Accounting')
    const tablist = screen.getByRole('tablist')
    const kids = Array.from(tablist.children).filter((c) => c.getAttribute('aria-hidden') !== 'true')
    expect(kids.length).toBe(IDOF_TABS.length)
    for (const k of kids) expect(k.getAttribute('role')).toBe('tab')
    // No focusable non-tab (the pill links) anywhere inside the tablist.
    expect(tablist.querySelectorAll('a:not([role="tab"])').length).toBe(0)
    expect(tablist.querySelector('[aria-label$="waiting on Accounting"]')).toBeNull()
    // The pill link still exists, outside the tablist.
    expect(screen.getByRole('link', { name: '6 waiting on Accounting — show them' })).toBeTruthy()
  })

  it('each pill is placed in the grid column right after its own tab', async () => {
    await renderStrip(counts({ idofWaitingOnAccounting: 6 }))
    const link = await screen.findByRole('link', { name: '6 waiting on Accounting — show them' })
    const col = (el: Element | null) => Number((el as HTMLElement | null)?.style.gridColumnStart)
    const pillCol = col(link.closest('[data-tab-badge]'))
    const tabCol = col(screen.getByRole('tab', { name: /Waiting on Accounting/ }))
    expect(tabCol).toBeGreaterThan(0)
    expect(pillCol).toBe(tabCol + 1)
  })
})
