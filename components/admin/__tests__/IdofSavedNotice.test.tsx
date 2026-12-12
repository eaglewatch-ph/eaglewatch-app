// components/admin/__tests__/IdofSavedNotice.test.tsx — Task 8 Step 3.
// Pattern mirrors ProposalEditor.match.test.tsx (vi.hoisted nav object over
// next/navigation, __resetUrlParamsOptimistic, window.history spy for the
// shallow param strip).
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IdofSavedNotice } from '../IdofSavedNotice'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import type { IdofMatchSummary } from '@/lib/post-proposals/match-summary-action'

const { getIdofMatchSummary } = vi.hoisted(() => ({ getIdofMatchSummary: vi.fn() }))
vi.mock('@/lib/post-proposals/match-summary-action', () => ({ getIdofMatchSummary }))

const nav = vi.hoisted(() => ({ searchParams: new URLSearchParams(), pathname: '/dashboard/admin/clients/detachments/site' }))
const PATHNAME = nav.pathname
const OTHER_PATHNAME = '/dashboard/admin/clients/detachments/site/posts'
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => nav.searchParams,
  usePathname: () => nav.pathname,
}))

function summary(overrides: Partial<IdofMatchSummary> = {}): IdofMatchSummary {
  return {
    mismatch: false, DS: '✓', NS: '✓', hasPosts: true, inactiveOnly: false, idofInForce: true, openProposal: false,
    ...overrides,
  }
}

beforeEach(() => {
  // resetAllMocks (not clearAllMocks): a queued mockResolvedValueOnce left
  // unconsumed by a failing/short-circuited test must not leak its value
  // into the next test's first call.
  vi.resetAllMocks()
  __resetUrlParamsOptimistic()
  nav.searchParams = new URLSearchParams('idofSaved=site')
  nav.pathname = PATHNAME
  window.history.pushState({}, '', `${PATHNAME}?idofSaved=site`)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('IdofSavedNotice', () => {
  it('mismatch, no open proposal, in force: shows the DS/NS summary and the draft-to-match link', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: true, DS: '+1 every day', NS: '✓' }) })
    render(<IdofSavedNotice />)
    await screen.findByText("Authorized Manhour saved — posts don't match it")
    expect(screen.getByText('Day shift +1 every day · Night shift ✓')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Draft a proposal to match →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts?match=idof')
    expect(screen.queryByRole('link', { name: /Proposal waiting/ })).not.toBeInTheDocument()
  })

  it('mismatch + open proposal: "Proposal waiting" link wins over the draft link', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: true, openProposal: true, idofInForce: true }) })
    render(<IdofSavedNotice />)
    await screen.findByText("Authorized Manhour saved — posts don't match it")
    const link = screen.getByRole('link', { name: 'Proposal waiting →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts')
    expect(screen.queryByRole('link', { name: /Draft a proposal to match/ })).not.toBeInTheDocument()
  })

  it('mismatch + !idofInForce + no open proposal: plain text, no link', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: true, idofInForce: false, openProposal: false }) })
    render(<IdofSavedNotice />)
    await screen.findByText("Authorized Manhour saved — posts don't match it")
    expect(screen.getByText('No permanent IDOF in force over the next 7 days.')).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('open proposal wins over !idofInForce too (full precedence order)', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: true, idofInForce: false, openProposal: true }) })
    render(<IdofSavedNotice />)
    const link = await screen.findByRole('link', { name: 'Proposal waiting →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts')
    expect(screen.queryByText('No permanent IDOF in force over the next 7 days.')).not.toBeInTheDocument()
  })

  it('match: shows the ✓ text and no DS/NS summary or link', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: false }) })
    render(<IdofSavedNotice />)
    await screen.findByText('Authorized Manhour saved — posts match it ✓')
    expect(screen.queryByText(/Day shift/)).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('hasPosts: false renders nothing, even on a mismatch payload', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: true, hasPosts: false }) })
    const { container } = render(<IdofSavedNotice />)
    await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('hasPosts: false, inactiveOnly true, but no IDOF in force still renders nothing', async () => {
    getIdofMatchSummary.mockResolvedValue({
      ok: true,
      data: summary({ mismatch: false, DS: '✓', NS: '✓', hasPosts: false, inactiveOnly: true, idofInForce: false, openProposal: false }),
    })
    const { container } = render(<IdofSavedNotice />)
    await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  // Codex P3 (recheck): an all-inactive site with NO permanent IDOF in force
  // compares 0 posts vs 0 authorised in every cell, so the server really
  // returns mismatch: false — the notice must still show its own inactive
  // variant with "Proposal waiting →", not "posts match ✓".
  it('inactive-only + no IDOF in force + open proposal (real summary: mismatch false) shows "Proposal waiting"', async () => {
    getIdofMatchSummary.mockResolvedValue({
      ok: true,
      data: summary({ mismatch: false, DS: '✓', NS: '✓', hasPosts: false, inactiveOnly: true, idofInForce: false, openProposal: true }),
    })
    render(<IdofSavedNotice />)
    await screen.findByText('Authorized Manhour saved — all posts at this site are inactive')
    const link = screen.getByRole('link', { name: 'Proposal waiting →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts')
    expect(screen.queryByText('Authorized Manhour saved — posts match it ✓')).not.toBeInTheDocument()
    expect(screen.queryByText('No permanent IDOF in force over the next 7 days.')).not.toBeInTheDocument()
  })

  it('inactive-only + IDOF in force + no proposal (real summary: mismatch true) shows the draft link', async () => {
    getIdofMatchSummary.mockResolvedValue({
      ok: true,
      data: summary({ mismatch: true, DS: '−2 every day', NS: '✓', hasPosts: false, inactiveOnly: true, idofInForce: true, openProposal: false }),
    })
    render(<IdofSavedNotice />)
    await screen.findByText('Authorized Manhour saved — all posts at this site are inactive')
    expect(screen.getByRole('link', { name: 'Draft a proposal to match →' }))
      .toHaveAttribute('href', '/dashboard/admin/clients/detachments/site/posts?match=idof')
  })

  it('an action error renders nothing (and never throws)', async () => {
    getIdofMatchSummary.mockResolvedValue({ error: 'Could not load the IDOF comparison' })
    const { container } = render(<IdofSavedNotice />)
    await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it('a rejected action promise renders nothing and does not throw an unhandled rejection', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      getIdofMatchSummary.mockRejectedValue(new Error('network error'))
      const { container } = render(<IdofSavedNotice />)
      await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalled())
      await waitFor(() => expect(container).toBeEmptyDOMElement())
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('strips idofSaved from the URL via a shallow write', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: false }) })
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    render(<IdofSavedNotice />)
    await screen.findByText('Authorized Manhour saved — posts match it ✓')
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled())
    const [, , urlArg] = replaceSpy.mock.calls[0]
    const url = new URL(String(urlArg), window.location.origin)
    expect(url.searchParams.has('idofSaved')).toBe(false)
  })

  it('Dismiss hides the notice', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: false }) })
    render(<IdofSavedNotice />)
    await screen.findByText('Authorized Manhour saved — posts match it ✓')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Authorized Manhour saved — posts match it ✓')).not.toBeInTheDocument()
  })

  it('calls the action exactly once per id, even across a rerender with the same URL', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: false }) })
    const { rerender } = render(<IdofSavedNotice />)
    await screen.findByText('Authorized Manhour saved — posts match it ✓')
    rerender(<IdofSavedNotice />)
    await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalledTimes(1))
  })

  it('renders nothing at all when there is no idofSaved param', () => {
    nav.searchParams = new URLSearchParams()
    const { container } = render(<IdofSavedNotice />)
    expect(container).toBeEmptyDOMElement()
    expect(getIdofMatchSummary).not.toHaveBeenCalled()
  })
})

// deferred() gives test bodies control over WHEN a mocked action resolves, so
// they can assert on the state in between "fetch started" and "fetch landed"
// — needed for the unmount / stale-response / re-arm races below.
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('IdofSavedNotice — re-arm, visible lifetime, and stale-response guards', () => {
  it('re-arms for a second save on the same site — even after Dismiss on the first — and shows the NEW summary', async () => {
    getIdofMatchSummary
      .mockResolvedValueOnce({ ok: true, data: summary({ mismatch: false }) })
      .mockResolvedValueOnce({ ok: true, data: summary({ mismatch: true, DS: '+2 every day', NS: '✓' }) })
    const { rerender } = render(<IdofSavedNotice />)
    await screen.findByText('Authorized Manhour saved — posts match it ✓')

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Authorized Manhour saved — posts match it ✓')).not.toBeInTheDocument()

    // The real app strips idofSaved right after the fetch starts — simulate
    // that landing (same page, param gone) before the second save arrives.
    nav.searchParams = new URLSearchParams()
    rerender(<IdofSavedNotice />)

    // A second save on the SAME site puts idofSaved back on the URL.
    nav.searchParams = new URLSearchParams('idofSaved=site')
    rerender(<IdofSavedNotice />)

    await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalledTimes(2))
    await screen.findByText("Authorized Manhour saved — posts don't match it")
    expect(screen.getByText('Day shift +2 every day · Night shift ✓')).toBeInTheDocument()
  })

  it('stays visible when the fetch resolves BEFORE the strip lands (best case — never at risk, kept as a baseline)', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: false }) })
    const { rerender } = render(<IdofSavedNotice />)
    await screen.findByText('Authorized Manhour saved — posts match it ✓')

    nav.searchParams = new URLSearchParams() // the strip landing, same page
    rerender(<IdofSavedNotice />)

    expect(screen.getByText('Authorized Manhour saved — posts match it ✓')).toBeInTheDocument()
  })

  it('stays visible when the strip lands BEFORE the fetch resolves — the REAL browser order (Next re-syncs useSearchParams from the shallow history write well before the network response arrives, re-running the effect with detachmentId===null in between)', async () => {
    const d = deferred<{ ok: true; data: IdofMatchSummary }>()
    getIdofMatchSummary.mockReturnValue(d.promise)
    const { rerender } = render(<IdofSavedNotice />)
    await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalledTimes(1))

    // The strip lands WHILE the fetch is still in flight — nothing has
    // resolved yet.
    nav.searchParams = new URLSearchParams()
    rerender(<IdofSavedNotice />)

    // Only NOW does the network response arrive.
    d.resolve({ ok: true, data: summary({ mismatch: false }) })
    await screen.findByText('Authorized Manhour saved — posts match it ✓')
  })

  it('clears when the admin navigates to a different page', async () => {
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: false }) })
    const { rerender } = render(<IdofSavedNotice />)
    await screen.findByText('Authorized Manhour saved — posts match it ✓')

    nav.searchParams = new URLSearchParams() // stripped, as it would be by then
    nav.pathname = OTHER_PATHNAME // admin clicked through to a different page
    rerender(<IdofSavedNotice />)

    expect(screen.queryByText('Authorized Manhour saved — posts match it ✓')).not.toBeInTheDocument()
  })

  it('does not set state after unmount when the fetch resolves late', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const d = deferred<{ ok: true; data: IdofMatchSummary }>()
      getIdofMatchSummary.mockReturnValue(d.promise)
      const { unmount } = render(<IdofSavedNotice />)
      await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalled())
      unmount()
      d.resolve({ ok: true, data: summary({ mismatch: false }) })
      // Flush the resolved promise's microtask queue.
      await Promise.resolve()
      await Promise.resolve()
      const calls = consoleErrorSpy.mock.calls.map((args) => String(args[0]))
      expect(calls.some((msg) => msg.includes("Can't perform a React state update on an unmounted component"))).toBe(false)
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })

  it('ignores a stale response when a second save (a different site) supersedes the first before it resolves', async () => {
    const first = deferred<{ ok: true; data: IdofMatchSummary }>()
    const second = deferred<{ ok: true; data: IdofMatchSummary }>()
    getIdofMatchSummary.mockImplementation((id: string) => (id === 'site' ? first.promise : second.promise))

    const { rerender } = render(<IdofSavedNotice />)
    await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalledWith('site'))

    // A second save lands for a DIFFERENT site before the first fetch settles.
    nav.searchParams = new URLSearchParams('idofSaved=other-site')
    rerender(<IdofSavedNotice />)
    await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalledWith('other-site'))

    // Resolve the SECOND (current) request first, then the stale first one.
    second.resolve({ ok: true, data: summary({ mismatch: true, DS: '+3 every day', NS: '✓' }) })
    await screen.findByText("Authorized Manhour saved — posts don't match it")
    first.resolve({ ok: true, data: summary({ mismatch: false }) })
    await Promise.resolve()
    await Promise.resolve()

    // Still showing the SECOND (current) request's data, not clobbered by the
    // late-arriving first one.
    expect(screen.getByText("Authorized Manhour saved — posts don't match it")).toBeInTheDocument()
    expect(screen.getByText('Day shift +3 every day · Night shift ✓')).toBeInTheDocument()
  })
})

describe('IdofSavedNotice — the real redirect-landing order', () => {
  it('starts on the idofs detail page with no flag, then lands on the detachment page WITH the flag in one rerender — the action fires once and the summary renders', async () => {
    const IDOFS_DETAIL_PATHNAME = '/dashboard/admin/clients/detachments/site/idofs/idof-1'
    nav.pathname = IDOFS_DETAIL_PATHNAME
    nav.searchParams = new URLSearchParams() // no flag yet — this is the page BEFORE the save
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: false }) })

    const { rerender } = render(<IdofSavedNotice />)
    expect(getIdofMatchSummary).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    // The real thing a save's redirect() does: pathname AND searchParams land
    // together, in the SAME render — not as two separate renders (one for the
    // navigation, one for the param). Both effects (the fetch effect and the
    // navigate-away-clears effect) see the change in the same commit.
    nav.pathname = PATHNAME // '/dashboard/admin/clients/detachments/site'
    nav.searchParams = new URLSearchParams('idofSaved=site')
    rerender(<IdofSavedNotice />)

    await waitFor(() => expect(getIdofMatchSummary).toHaveBeenCalledTimes(1))
    await screen.findByText('Authorized Manhour saved — posts match it ✓')
  })
})

// The save redirect adds ?idofStoreClosed=<date> when the store was already closed (auto-close won the race): the admin is told, and
// that line stands on its own - it does not depend on the match summary having anything to show.
describe('IdofSavedNotice — the closed-store line (idofStoreClosed)', () => {
  const land = (query: string) => {
    nav.searchParams = new URLSearchParams(query)
    window.history.pushState({}, '', `${PATHNAME}?${query}`)
  }

  it('says the store was closed, with the plan wording, even when the match summary shows nothing; strips the param shallow', async () => {
    land('idofSaved=site&idofStoreClosed=2026-11-01')
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ hasPosts: false, inactiveOnly: false }) })
    render(<IdofSavedNotice />)
    const line = await screen.findByText(/Saved\. This store was closed on/)
    expect(line).toHaveTextContent('Saved. This store was closed on November 1, 2026. If this line starts a new contract, reactivate the store from its page.')
    await waitFor(() => expect(window.location.search).not.toContain('idofStoreClosed'))
  })

  it('shows beside the match verdict when there is one', async () => {
    land('idofSaved=site&idofStoreClosed=2026-11-01')
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ mismatch: false }) })
    render(<IdofSavedNotice />)
    await screen.findByText('Authorized Manhour saved — posts match it ✓')
    expect(screen.getByText(/Saved\. This store was closed on/)).toBeInTheDocument()
  })

  it('an invalid value shows nothing (and is still stripped)', async () => {
    land('idofSaved=site&idofStoreClosed=garbage')
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ hasPosts: false }) })
    render(<IdofSavedNotice />)
    await waitFor(() => expect(window.location.search).not.toContain('idofStoreClosed'))
    expect(screen.queryByText(/This store was closed on/)).not.toBeInTheDocument()
  })

  it('moving to another page clears it', async () => {
    land('idofSaved=site&idofStoreClosed=2026-11-01')
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ hasPosts: false }) })
    const { rerender } = render(<IdofSavedNotice />)
    await screen.findByText(/This store was closed on/)
    nav.searchParams = new URLSearchParams()
    nav.pathname = OTHER_PATHNAME
    rerender(<IdofSavedNotice />)
    await waitFor(() => expect(screen.queryByText(/This store was closed on/)).not.toBeInTheDocument())
  })

  it('Dismiss hides it', async () => {
    land('idofSaved=site&idofStoreClosed=2026-11-01')
    getIdofMatchSummary.mockResolvedValue({ ok: true, data: summary({ hasPosts: false }) })
    render(<IdofSavedNotice />)
    await screen.findByText(/This store was closed on/)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText(/This store was closed on/)).not.toBeInTheDocument()
  })
})
