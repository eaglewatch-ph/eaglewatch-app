// components/admin/__tests__/IdofMismatchWidget.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { loadIdofMatchState, type IdofMatchState } from '@/lib/post-proposals/match-state'
import { comparePostsToIdof } from '@/lib/post-proposals/compare'
import { livePost, idofLine } from '@/lib/post-proposals/test-fixtures'
import { IdofMismatchWidget } from '../IdofMismatchWidget'

// Keep buildIdofMatchState REAL (it's a pure function the `preloaded` path
// exercises directly) and mock only loadIdofMatchState, which every
// non-preloaded test below drives via mockMatchState.
vi.mock('@/lib/post-proposals/match-state', async () => {
  const actual = await vi.importActual<typeof import('@/lib/post-proposals/match-state')>('@/lib/post-proposals/match-state')
  return { ...actual, loadIdofMatchState: vi.fn() }
})

const TODAY = '2026-09-24' // a Thursday — same anchor as compare.test.ts

beforeEach(() => {
  vi.clearAllMocks()
})

function mockMatchState(state: IdofMatchState) {
  vi.mocked(loadIdofMatchState).mockResolvedValue(state)
}

describe('IdofMismatchWidget', () => {
  it('shows the no-posts empty state when there are no posts at all', async () => {
    const idofs = [idofLine({ ds: 1 })]
    mockMatchState({
      cmp: comparePostsToIdof([], idofs, TODAY),
      hasPermanentPosts: false, hasInactivePostsOnly: false, idofInForce: true, hasIdofRows: true, openProposal: false,
      live: [], idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText('No posts configured yet — set up the pool first.')).toBeInTheDocument()
  })

  // Relies on the pre-computed state.hasInactivePostsOnly flag rather than
  // re-deriving it from `live` itself — see the "all posts inactive" describe
  // block below for the real (hasInactivePostsOnly: true) behavior on this
  // exact same live/idofs fixture.
  it('trusts state.hasInactivePostsOnly (not a local recompute from live) for the empty-state branch', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS', is_active: false })]
    const idofs = [idofLine({ ds: 1 })]
    mockMatchState({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      hasPermanentPosts: false, hasInactivePostsOnly: false, idofInForce: true, hasIdofRows: true, openProposal: false,
      live, idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText('No posts configured yet — set up the pool first.')).toBeInTheDocument()
  })

  it('shows the no-idof empty state', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS' })]
    mockMatchState({
      cmp: comparePostsToIdof(live, [], TODAY),
      hasPermanentPosts: true, hasInactivePostsOnly: false, idofInForce: false, hasIdofRows: false, openProposal: false,
      live, idofs: [], today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText('No IDOF entries on file — file an IDOF to see pool vs authorized counts.')).toBeInTheDocument()
  })

  it('matching posts vs IDOF: no banner', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS' })]
    const idofs = [idofLine({ ds: 1 })]
    mockMatchState({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      hasPermanentPosts: true, hasInactivePostsOnly: false, idofInForce: true, hasIdofRows: true, openProposal: false,
      live, idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.queryByText("Posts don't match the IDOF")).not.toBeInTheDocument()
  })

  it('mismatch + no open proposal: draft-to-match link with the DS/NS summary', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS' }), livePost({ post_code: 'DS-2', shift_filter: 'DS' })]
    const idofs = [idofLine({ ds: 1 })]
    mockMatchState({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      hasPermanentPosts: true, hasInactivePostsOnly: false, idofInForce: true, hasIdofRows: true, openProposal: false,
      live, idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText("Posts don't match the IDOF")).toBeInTheDocument()
    expect(screen.getByText('Day shift +1 every day · Night shift ✓')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Draft a proposal to match →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts?match=idof')
  })

  it('mismatch + open proposal: "Proposal waiting" link to /posts, no match param', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS' }), livePost({ post_code: 'DS-2', shift_filter: 'DS' })]
    const idofs = [idofLine({ ds: 1 })]
    mockMatchState({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      hasPermanentPosts: true, hasInactivePostsOnly: false, idofInForce: true, hasIdofRows: true, openProposal: true,
      live, idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    const link = screen.getByRole('link', { name: 'Proposal waiting →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts')
    expect(screen.queryByRole('link', { name: /Draft a proposal to match/ })).not.toBeInTheDocument()
  })

  it('!idofInForce: no draft link, shows "No permanent IDOF in force" text', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS' }), livePost({ post_code: 'DS-2', shift_filter: 'DS' })]
    const idofs = [idofLine({ ds: 0, ns: 0 })] // a row exists, but authorizes nothing permanent
    mockMatchState({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      hasPermanentPosts: true, hasInactivePostsOnly: false, idofInForce: false, hasIdofRows: true, openProposal: false,
      live, idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText("Posts don't match the IDOF")).toBeInTheDocument()
    expect(screen.getByText('No permanent IDOF in force over the next 7 days.')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Draft a proposal to match/ })).not.toBeInTheDocument()
  })

  it('open proposal wins over !idofInForce: still "Proposal waiting", no "No permanent IDOF" text', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS' }), livePost({ post_code: 'DS-2', shift_filter: 'DS' })]
    const idofs = [idofLine({ ds: 0, ns: 0 })] // a row exists, but authorizes nothing permanent
    mockMatchState({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      hasPermanentPosts: true, hasInactivePostsOnly: false, idofInForce: false, hasIdofRows: true, openProposal: true,
      live, idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText("Posts don't match the IDOF")).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Proposal waiting →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts')
    expect(screen.queryByText('No permanent IDOF in force over the next 7 days.')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Draft a proposal to match/ })).not.toBeInTheDocument()
  })

  it('degrades to a small card instead of blanking the page when loadIdofMatchState throws', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      vi.mocked(loadIdofMatchState).mockRejectedValue(new Error('loadIdofMatchState: could not read posts for site: unavailable'))
      render(await IdofMismatchWidget({ detachmentId: 'site' }))
      expect(screen.getByText("Couldn't load the IDOF comparison — try refreshing the page.")).toBeInTheDocument()
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[IdofMismatchWidget] failed to load match state', { detachmentId: 'site', error: expect.any(Error) },
      )
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })
})

describe('IdofMismatchWidget — all posts inactive', () => {
  it('idofInForce, no open proposal: "All posts at this site are inactive." + draft link + muted note', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS', is_active: false })]
    const idofs = [idofLine({ ds: 1 })]
    mockMatchState({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      hasPermanentPosts: false, hasInactivePostsOnly: true, idofInForce: true, hasIdofRows: true,
      openProposal: false, live, idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText('All posts at this site are inactive.')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Draft a proposal to match →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts?match=idof')
    expect(screen.getByText(/Inactive posts can.t be reactivated/)).toBeInTheDocument()
  })

  it('idofInForce + open proposal: "Proposal waiting →" link, no muted note', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS', is_active: false })]
    const idofs = [idofLine({ ds: 1 })]
    mockMatchState({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      hasPermanentPosts: false, hasInactivePostsOnly: true, idofInForce: true, hasIdofRows: true,
      openProposal: true, live, idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText('All posts at this site are inactive.')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Proposal waiting →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts')
    expect(screen.queryByRole('link', { name: /Draft a proposal to match/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/Inactive posts can.t be reactivated/)).not.toBeInTheDocument()
  })

  it('!idofInForce: plain inactive message, no link', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS', is_active: false })]
    const idofs = [idofLine({ ds: 0, ns: 0 })]
    mockMatchState({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      hasPermanentPosts: false, hasInactivePostsOnly: true, idofInForce: false, hasIdofRows: true,
      openProposal: false, live, idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText('All posts at this site are inactive.')).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  // P3 review fix: an open proposal must win regardless of idofInForce — the
  // old `!idofInForce ? <plain text> : <openProposal ? … : …>` structure hid
  // "Proposal waiting →" whenever idofInForce was false, even with an open
  // proposal on file. Required precedence everywhere in this feature: open
  // proposal > IDOF in force > plain text.
  it('open proposal wins even when !idofInForce: "Proposal waiting →", not the plain inactive message alone', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS', is_active: false })]
    const idofs = [idofLine({ ds: 0, ns: 0 })] // a row exists, but authorizes nothing permanent
    mockMatchState({
      cmp: comparePostsToIdof(live, idofs, TODAY),
      hasPermanentPosts: false, hasInactivePostsOnly: true, idofInForce: false, hasIdofRows: true,
      openProposal: true, live, idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText('All posts at this site are inactive.')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Proposal waiting →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts')
    expect(screen.queryByRole('link', { name: /Draft a proposal to match/ })).not.toBeInTheDocument()
  })

  it('truly no posts at all (hasInactivePostsOnly false) keeps the original empty-state text, not the new inactive message', async () => {
    const idofs = [idofLine({ ds: 1 })]
    mockMatchState({
      cmp: comparePostsToIdof([], idofs, TODAY),
      hasPermanentPosts: false, hasInactivePostsOnly: false, idofInForce: true, hasIdofRows: true,
      openProposal: false, live: [], idofs, today: TODAY,
    })
    render(await IdofMismatchWidget({ detachmentId: 'site' }))
    expect(screen.getByText('No posts configured yet — set up the pool first.')).toBeInTheDocument()
    expect(screen.queryByText('All posts at this site are inactive.')).not.toBeInTheDocument()
  })
})

describe('IdofMismatchWidget — preloaded (no DB reads)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-24T04:00:00Z')) // 12:00 PHT, still the 24th — pins todayPHT()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('builds state from preloaded rows with zero calls to loadIdofMatchState', async () => {
    render(await IdofMismatchWidget({ detachmentId: 'site', preloaded: { live: [], idofs: [], openProposal: false } }))
    expect(loadIdofMatchState).not.toHaveBeenCalled()
    expect(screen.getByText('No posts configured yet — set up the pool first.')).toBeInTheDocument()
  })

  it('preloaded + mismatch + open proposal shows "Proposal waiting", still zero loadIdofMatchState calls', async () => {
    const live = [livePost({ post_code: 'DS-1', shift_filter: 'DS' }), livePost({ post_code: 'DS-2', shift_filter: 'DS' })]
    const idofs = [idofLine({ ds: 1 })]
    render(await IdofMismatchWidget({ detachmentId: 'site', preloaded: { live, idofs, openProposal: true } }))
    expect(loadIdofMatchState).not.toHaveBeenCalled()
    const link = screen.getByRole('link', { name: 'Proposal waiting →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts')
  })
})
