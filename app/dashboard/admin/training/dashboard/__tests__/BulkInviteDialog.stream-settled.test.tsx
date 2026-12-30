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
const sendInvites = vi.hoisted(() => vi.fn())
vi.mock('../bulk-invite-actions', () => ({
  sendBulkTrainingInvites: sendInvites,
  fetchBulkInviteCandidates: fetchCandidates,
}))

import BulkInviteDialog from '../BulkInviteDialog'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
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

const guard = (employeeId: string, fullName: string) => ({
  employeeId, fullName, guardCode: null, status: 'on_duty', email: `${employeeId}@example.test`,
  detachmentName: null, clientName: null, positions: [], trackNames: [], adminLink: false,
})
const oldList = { ...initial, candidates: [guard('g1', 'Sample Guard One')] }
const click = async (name: RegExp | string) => {
  fireEvent.click(screen.getByRole('button', { name }))
  await tick()
}
const tickGuard = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name: `Select ${name}` }))

describe('<BulkInviteDialog> a list that did not load', () => {
  beforeEach(() => { nav.search = '' })

  it('after a send whose reload does not load, the old list is not offered again until Retry loads', async () => {
    sendInvites.mockResolvedValue({ ok: true, results: [{ employeeId: 'g1', email: 'g1@example.test', ok: true }] })
    fetchCandidates.mockResolvedValueOnce({ ok: false, error: "Couldn't load the people to invite. Please try again." })
    render(<BulkInviteDialog initial={oldList} />)
    await click(/bulk invite/i)
    tickGuard('Sample Guard One')
    await click('Send 1 invite')
    await click('Done')
    await click(/bulk invite/i)

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the people to invite.")
    expect(screen.queryByRole('checkbox', { name: 'Select Sample Guard One' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Send \d/ })).toBeDisabled()

    fetchCandidates.mockResolvedValueOnce({
      ok: true, data: { ...initial, candidates: [guard('g2', 'Sample Guard Two')] },
    })
    await click('Retry')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Select Sample Guard Two' })).toBeInTheDocument()
  })

  it('a cohort switch that rejects says so and cannot send from the group left on screen', async () => {
    fetchCandidates.mockRejectedValueOnce(new Error('network down'))
    render(<BulkInviteDialog initial={oldList} />)
    await click(/bulk invite/i)
    tickGuard('Sample Guard One')
    await click(new RegExp(BULK_INVITE_COHORT_LABELS.in_process))

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the people to invite.")
    expect(screen.getByRole('button', { name: /^Send \d/ })).toBeDisabled()
    expect(screen.queryByText(/network down/)).not.toBeInTheDocument()
  })

  // The failure caught: a refusal the action answered with is shown as a connection problem, so Retry is pressed in vain.
  it('shows the reason a load was refused, and says signed out when that is the reason', async () => {
    fetchCandidates.mockResolvedValueOnce({ ok: false, error: 'Read-only access for your classification' })
    render(<BulkInviteDialog initial={oldList} />)
    await click(/bulk invite/i)
    await click(new RegExp(BULK_INVITE_COHORT_LABELS.in_process))
    expect(screen.getByRole('alert')).toHaveTextContent('Read-only access for your classification')

    fetchCandidates.mockResolvedValueOnce({ ok: false, error: 'Not signed in' })
    await click('Retry')
    expect(screen.getByRole('alert')).toHaveTextContent(SIGNED_OUT_NOTE)
  })
})

describe('<BulkInviteDialog> a list that is not current', () => {
  beforeEach(() => {
    nav.search = ''
    sendInvites.mockReset()
    sendInvites.mockResolvedValue({ ok: true, results: [{ employeeId: 'g1', email: 'g1@example.test', ok: true }] })
  })
  const send = () => screen.getByRole('button', { name: /^Send \d/ })

  it('cannot send the old selection while a picked group is still loading', async () => {
    let land!: (r: unknown) => void
    fetchCandidates.mockReturnValueOnce(new Promise((r) => { land = r }))
    render(<BulkInviteDialog initial={oldList} />)
    await click(/bulk invite/i)
    tickGuard('Sample Guard One')
    expect(send()).toBeEnabled()
    await click(new RegExp(BULK_INVITE_COHORT_LABELS.in_process))

    expect(screen.getByText('Loading…')).toBeInTheDocument()
    expect(send()).toBeDisabled()
    // A transition left open would hold back every later test's updates.
    await act(async () => { land({ ok: false, error: 'nope' }) })
  })

  it('cannot send the old selection while a deep-linked group waits for the page', async () => {
    const view = render(<BulkInviteDialog initial={oldList} />)
    await click(/bulk invite/i)
    tickGuard('Sample Guard One')
    nav.search = 'invite=in_process'
    view.rerender(<BulkInviteDialog initial={oldList} />)
    await tick()

    expect(screen.getByText('Loading…')).toBeInTheDocument()
    expect(send()).toBeDisabled()
  })

  it('closing the results with the X reloads the list, so the invited guard is not offered again', async () => {
    render(<BulkInviteDialog initial={oldList} />)
    await click(/bulk invite/i)
    tickGuard('Sample Guard One')
    await click('Send 1 invite')
    await click(/close/i)
    await click(/bulk invite/i)

    expect(fetchCandidates.mock.calls).toEqual([['assigned_track']])
    expect(screen.queryByRole('checkbox', { name: 'Select Sample Guard One' })).not.toBeInTheDocument()
    expect(screen.getByText(/Nobody in this cohort/)).toBeInTheDocument()
  })
})

describe('<BulkInviteDialog> a run that loses a call', () => {
  beforeEach(() => {
    nav.search = ''
    sendInvites.mockReset()
  })

  // The failures caught: the box stuck on "Sending…" for good with the sent results lost; the lost batch offered
  // for a retry (those people could be mailed twice); the people never tried not mentioned anywhere.
  it('shows what was sent, says what is not confirmed and not sent, retries only the failed, and can be closed', async () => {
    const many = Array.from({ length: 60 }, (_, i) => guard(`g${i + 1}`, `Sample Guard ${i + 1}`))
    type Target = { employeeId: string; email: string }
    sendInvites
      .mockImplementationOnce(async (batch: Target[]) => ({
        ok: true,
        results: batch.map((t, i) => ({ employeeId: t.employeeId, email: t.email, ok: i !== 0, ...(i === 0 ? { error: 'Refused' } : {}) })),
      }))
      .mockRejectedValueOnce(new Error('dropped'))
    render(<BulkInviteDialog initial={{ ...initial, candidates: many }} />)
    await click(/bulk invite/i)
    fireEvent.click(screen.getByRole('checkbox', { name: /^Select all/ }))
    await click('Send 60 invites')

    expect(screen.getByText('24 sent · 1 failed · 25 not confirmed · 10 not sent')).toBeInTheDocument()
    expect(screen.queryByText(/dropped/)).not.toBeInTheDocument()

    sendInvites.mockImplementationOnce(async (batch: Target[]) => ({
      ok: true, results: batch.map((t) => ({ employeeId: t.employeeId, email: t.email, ok: true })),
    }))
    await click('Retry 1 failed')
    expect(sendInvites.mock.calls[2][0].map((t: Target) => t.employeeId)).toEqual(['g1'])
    // The people the first run left behind are still counted after the retry.
    expect(screen.getByText('25 sent · 0 failed · 25 not confirmed · 10 not sent')).toBeInTheDocument()

    await click('Done')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  // The failure caught: a call turned away for no session never ran, yet the list and CSV say the invite may have gone out.
  it('lists a signed-out batch as not sent, not as not confirmed', async () => {
    sendInvites.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(<BulkInviteDialog initial={oldList} />)
    await click(/bulk invite/i)
    tickGuard('Sample Guard One')
    await click('Send 1 invite')

    expect(screen.getByText('0 sent · 0 failed · 1 not sent')).toBeInTheDocument()
    expect(screen.queryByText(/Not confirmed means/)).not.toBeInTheDocument()
  })

  // The failure caught: a send the provider never answered reads "Failed", is offered for a retry and is then refused.
  it('shows an unknown outcome as not confirmed and a definite failure as failed', async () => {
    sendInvites.mockResolvedValueOnce({
      ok: true,
      results: [
        { employeeId: 'g1', email: 'g1@example.test', ok: false, error: 'This operation was aborted', indeterminate: true },
        { employeeId: 'g2', email: 'g2@example.test', ok: false, error: 'Refused' },
      ],
    })
    render(<BulkInviteDialog initial={{ ...initial, candidates: [guard('g1', 'Sample Guard One'), guard('g2', 'Sample Guard Two')] }} />)
    await click(/bulk invite/i)
    fireEvent.click(screen.getByRole('checkbox', { name: /^Select all/ }))
    await click('Send 2 invites')

    expect(screen.getByText('0 sent · 1 failed · 1 not confirmed')).toBeInTheDocument()
    expect(screen.getByText('Not confirmed')).toBeInTheDocument()
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.getByText(/the invite may have gone out/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry 1 failed' })).toBeInTheDocument()
  })

  // The failure caught: retrying the failed ones of a complete run drops the sent rows and their notes from the result and CSV.
  it('keeps the sent rows and their notes when a retry after a complete run loses its call', async () => {
    sendInvites
      .mockResolvedValueOnce({
        ok: true,
        results: [
          { employeeId: 'g1', email: 'g1@example.test', ok: true, note: 'The new address was not saved on the profile.' },
          { employeeId: 'g2', email: 'g2@example.test', ok: false, error: 'Refused' },
        ],
      })
      .mockRejectedValueOnce(new Error('dropped'))
    render(<BulkInviteDialog initial={{ ...initial, candidates: [guard('g1', 'Sample Guard One'), guard('g2', 'Sample Guard Two')] }} />)
    await click(/bulk invite/i)
    fireEvent.click(screen.getByRole('checkbox', { name: /^Select all/ }))
    await click('Send 2 invites')
    await click('Retry 1 failed')

    expect(screen.getByText('1 sent · 0 failed · 1 not confirmed')).toBeInTheDocument()
    expect(screen.getByText('The new address was not saved on the profile.')).toBeInTheDocument()
  })
})

describe('<BulkInviteDialog> people an admin still has to link (#616)', () => {
  beforeEach(() => { nav.search = '' })

  // Without the count the sender believes a supervisor's login works once the invite is opened.
  it('counts only the ticked supervisors and SAs, before the send and after it', async () => {
    sendInvites.mockResolvedValue({ ok: true, results: ['g1', 's1'].map((id) => ({ employeeId: id, email: `${id}@example.test`, ok: true })) })
    const sup = { ...guard('s1', 'Sample Supervisor One'), adminLink: true }
    render(<BulkInviteDialog initial={{ ...initial, candidates: [guard('g1', 'Sample Guard One'), sup] }} />)
    await click(/bulk invite/i)
    expect(screen.getAllByText('Link in Manage Users after they sign up')).toHaveLength(1)
    tickGuard('Sample Guard One')
    expect(screen.queryByText(/an admin still has to link/)).not.toBeInTheDocument()
    tickGuard('Sample Supervisor One')
    expect(screen.getByText(/^1 of these is a supervisor or SA/)).toBeInTheDocument()
    await click('Send 2 invites')
    expect(screen.getByText('2 sent · 0 failed')).toBeInTheDocument()
    expect(screen.getByText(/^1 of these is a supervisor or SA/)).toBeInTheDocument()
  })
})
