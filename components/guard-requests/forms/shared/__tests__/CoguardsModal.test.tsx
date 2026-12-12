// CoguardsModal failure handling (#2269 + Codex P2): a load failure shows a guard-safe sentence (no "reload") with a Try again button that
// re-runs the modal's own load; a REJECTED vote call is caught (fixed text, action.rejected breadcrumb, one re-read of the votes); a reply
// that says the outcome is unknown re-reads too.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'

const RAW = 'Failed to find Server Action "40abc"'

const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const getVoteDetails = vi.fn()
vi.mock('@/lib/guard-requests/vote-queries', () => ({ getVoteDetails: (...a: unknown[]) => getVoteDetails(...a) }))
const voteOnRequest = vi.fn()
vi.mock('@/lib/guard-requests/actions', () => ({ voteOnRequest: (...a: unknown[]) => voteOnRequest(...a) }))

import CoguardsModal from '../CoguardsModal'

const details = {
  counts: { agree: 0, disagree: 0, no_response: 1, total: 1 },
  votes: [],
  myCoguardId: 'c1',
  myVote: { vote: 'no_response', voted_at: null },
  viewerIsAdmin: false,
  supervisor: null,
} as never

beforeEach(() => { getVoteDetails.mockResolvedValue(details) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('CoguardsModal load failure (#2269)', () => {
  it('shows the guard-safe sentence (no "reload", never the caught text) and a Try again that re-runs the load', async () => {
    getVoteDetails.mockReset()
    getVoteDetails.mockRejectedValueOnce(new Error(RAW)).mockResolvedValueOnce(details)
    render(<CoguardsModal requestId="r1" open embedded nowMs={0} />)
    const text = await screen.findByText("Couldn't load the votes — check your connection, then tap Try again.")
    expect(text.textContent).not.toMatch(/reload/i)
    expect(screen.queryByText(RAW)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('load.failed', 'coguards:votes')
    const retry = screen.getByRole('button', { name: 'Try again' })
    expect(retry).toHaveAttribute('type', 'button')
    fireEvent.click(retry)
    expect(await screen.findByRole('button', { name: 'Agree' })).toBeInTheDocument()
    expect(getVoteDetails).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/Couldn't load the votes/)).toBeNull()
  })
})

describe('CoguardsModal vote failures', () => {
  const castAgree = async () => {
    render(<CoguardsModal requestId="r1" open embedded nowMs={0} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Agree' }))
  }

  it('a REJECTED voteOnRequest is caught: fixed "may already be saved" text, an action.rejected breadcrumb, one re-read of the votes', async () => {
    voteOnRequest.mockRejectedValueOnce(new Error(RAW))
    await castAgree()
    expect(await screen.findByText('Saving your vote failed — check your connection and try again. It may already be saved.')).toBeInTheDocument()
    expect(screen.queryByText(RAW)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'coguards:vote')
    await waitFor(() => expect(getVoteDetails).toHaveBeenCalledTimes(2))   // the initial load + ONE recovery re-read
  })

  it('a signed-out redirect during the vote is quiet (no sentence, no breadcrumb)', async () => {
    voteOnRequest.mockRejectedValueOnce(nextRedirect())
    await castAgree()
    await waitFor(() => expect(voteOnRequest).toHaveBeenCalled())
    expect(screen.queryByText(/Saving your vote failed/)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('an { ok:false, outcomeUnknown } reply shows its sentence and re-reads the votes', async () => {
    voteOnRequest.mockResolvedValueOnce({ ok: false, error: 'Your vote may already be saved — check the votes below before voting again.', outcomeUnknown: true })
    await castAgree()
    expect(await screen.findByText('Your vote may already be saved — check the votes below before voting again.')).toBeInTheDocument()
    await waitFor(() => expect(getVoteDetails).toHaveBeenCalledTimes(2))
  })

  it('an ordinary { ok:false } reply (nothing was changed) shows its sentence and does NOT re-read', async () => {
    voteOnRequest.mockResolvedValueOnce({ ok: false, error: 'Voting is closed for this request, or you are not one of its co-guards.' })
    await castAgree()
    expect(await screen.findByText(/Voting is closed/)).toBeInTheDocument()
    expect(getVoteDetails).toHaveBeenCalledTimes(1)
  })
})
