// @vitest-environment jsdom
// The ?invite= deep link is a page-load request: it waits for the streamed page to
// settle (lib/ui/stream-settled.ts), OUTSIDE the transition (a held async transition
// keeps every other router update entangled behind it), with the cohort buttons still
// live. A cohort the user picks never waits and supersedes it, as does closing the
// dialog, so a stale deep-link request can never overwrite a later choice.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const nav = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/training/dashboard',
  useSearchParams: () => new URLSearchParams(nav.search),
}))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    writeParams: (fn: (sp: URLSearchParams) => void) => {
      const sp = new URLSearchParams(nav.search); fn(sp); nav.search = sp.toString()
    },
  }),
}))

const stream = vi.hoisted(() => ({ wait: null as Promise<void> | null }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => stream.wait ?? Promise.resolve() }))

const fetchCandidates = vi.hoisted(() => vi.fn())
vi.mock('../bulk-invite-actions', () => ({
  sendBulkTrainingInvites: vi.fn(),
  fetchBulkInviteCandidates: fetchCandidates,
}))

import BulkInviteDialog from '../BulkInviteDialog'
import { BULK_INVITE_COHORT_LABELS, OPEN_BULK_INVITE_EVENT, type BulkInviteCohort } from '@/lib/training/bulk-invite'

const COUNTS = { assigned_track: 1, in_process: 2, all_unprovisioned: 3 }
const initial = { cohort: 'assigned_track' as BulkInviteCohort, candidates: [], counts: COUNTS }

const cohortButton = (c: BulkInviteCohort) =>
  screen.getByRole('button', { name: new RegExp(BULK_INVITE_COHORT_LABELS[c]) })
const pressed = (c: BulkInviteCohort) => cohortButton(c).getAttribute('aria-pressed') === 'true'
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 10)) })

let release!: () => void

beforeEach(() => {
  nav.search = 'invite=in_process'
  fetchCandidates.mockReset()
  fetchCandidates.mockImplementation(async (cohort: BulkInviteCohort) => ({
    ok: true, data: { cohort, candidates: [], counts: COUNTS },
  }))
  stream.wait = new Promise<void>((r) => { release = r })
})
afterEach(() => { cleanup(); stream.wait = null })

describe('<BulkInviteDialog> ?invite= deferral', () => {
  it('holds the deep-link request for the stream, with Loading shown and the cohort buttons enabled', async () => {
    render(<BulkInviteDialog initial={initial} />)
    await tick()
    expect(fetchCandidates).not.toHaveBeenCalled()
    expect(screen.getByText('Loading…')).toBeInTheDocument()
    for (const c of ['assigned_track', 'in_process', 'all_unprovisioned'] as const) {
      expect(cohortButton(c)).not.toBeDisabled()
    }
    await act(async () => { release() })
    expect(fetchCandidates.mock.calls).toEqual([['in_process']])
    expect(pressed('in_process')).toBe(true)
  })

  it('a cohort picked during the deferral wins and the deep-link request is never sent', async () => {
    render(<BulkInviteDialog initial={initial} />)
    await tick()
    fireEvent.click(cohortButton('all_unprovisioned'))
    await tick()
    expect(fetchCandidates.mock.calls).toEqual([['all_unprovisioned']])
    await act(async () => { release() })
    expect(fetchCandidates.mock.calls).toEqual([['all_unprovisioned']])
    expect(pressed('all_unprovisioned')).toBe(true)
    expect(pressed('in_process')).toBe(false)
  })

  it('re-picking the cohort already shown still cancels the deferred deep-link request', async () => {
    render(<BulkInviteDialog initial={initial} />)
    await tick()
    fireEvent.click(cohortButton('assigned_track'))
    await act(async () => { release() })
    expect(fetchCandidates).not.toHaveBeenCalled()
    expect(pressed('assigned_track')).toBe(true)
  })

  it('closing then reopening via the in-page shortcut invalidates the stale deep-link request', async () => {
    render(<BulkInviteDialog initial={initial} />)
    await tick()
    fireEvent.click(screen.getByRole('button', { name: /close/i }))
    await tick()
    await act(async () => {
      window.dispatchEvent(new CustomEvent(OPEN_BULK_INVITE_EVENT, { detail: 'all_unprovisioned' }))
    })
    await tick()
    expect(fetchCandidates.mock.calls).toEqual([['all_unprovisioned']])
    await act(async () => { release() })
    expect(fetchCandidates.mock.calls).toEqual([['all_unprovisioned']])
    expect(pressed('all_unprovisioned')).toBe(true)
  })

  it('closing the dialog drops the deferred request even when it is reopened by hand', async () => {
    render(<BulkInviteDialog initial={initial} />)
    await tick()
    fireEvent.click(screen.getByRole('button', { name: /close/i }))
    await tick()
    fireEvent.click(screen.getByRole('button', { name: /bulk invite/i }))
    await act(async () => { release() })
    expect(fetchCandidates).not.toHaveBeenCalled()
    expect(pressed('assigned_track')).toBe(true)
  })
})
