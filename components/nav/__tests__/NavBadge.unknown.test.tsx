/**
 * @vitest-environment jsdom
 */
import { Suspense } from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, cleanup, act } from '@testing-library/react'
import { NavBadge } from '../NavBadge'
import { NavBadgeProvider } from '../NavBadgeContext'
import type { NavBadgeCounts } from '@/lib/nav/nav-badges'

const counts = (over: Partial<NavBadgeCounts>): NavBadgeCounts => ({
  pendingUsers: 0, unreadInbox: 0, pendingMovements: 0, pendingRequests: 0, openNcTags: 0, newWebsiteLeads: 0,
  pendingDailyReports: 0, pendingSaPayroll: 0, overdueAccessibility: 0, trashed: 0, pendingPostProposals: 0,
  likelySoundoffDuplicates: 0, pendingIdofHub: 0, shiftChangesToReview: 0, shiftChangesToReviewCapped: 0, pendingIdofHubCapped: 0, idofWaitingOnAccounting: 0, ...over,
})

async function renderBadge(c: NavBadgeCounts, source: 'pendingSaPayroll' | 'openNcTags' = 'pendingSaPayroll') {
  const promise = Promise.resolve(c)
  await act(async () => {
    render(
      <NavBadgeProvider promise={promise}>
        <Suspense fallback={null}><NavBadge source={source} noun="pending" /></Suspense>
      </NavBadgeProvider>,
    )
    await promise
  })
}
afterEach(cleanup)

describe('NavBadge unknown state (FU-8c)', () => {
  it('unknown → "?" pill titled "Couldn\'t check" whose accessible text says so (not only a "?")', async () => {
    await renderBadge(counts({ unknown: ['pendingSaPayroll'] }))
    const pill = await screen.findByTitle("Couldn't check")
    expect(pill.textContent).toContain('?')
    expect(pill.querySelector('.sr-only')?.textContent).toBe("Couldn't check pending count")
    expect(pill.querySelector('[aria-hidden="true"]')?.textContent).toBe('?')
  })
  it('a real zero still renders nothing', async () => {
    await renderBadge(counts({}))
    await Promise.resolve()
    expect(screen.queryByTitle("Couldn't check")).toBeNull()
    expect(document.body.textContent).toBe('')
  })
  it('a real count still renders the number', async () => {
    await renderBadge(counts({ pendingSaPayroll: 4 }))
    expect((await screen.findByLabelText('4 pending')).textContent).toBe('4')
  })
  it('unknown applies only to the listed key', async () => {
    await renderBadge(counts({ unknown: ['pendingSaPayroll'], openNcTags: 2 }), 'openNcTags')
    expect((await screen.findByLabelText('2 pending')).textContent).toBe('2')
    expect(screen.queryByTitle("Couldn't check")).toBeNull()
  })
})
