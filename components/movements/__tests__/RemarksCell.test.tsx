import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

// #2108: the reviewer-remarks cell shows a refused save as refused (it used to show it as saved), a lost response and a rejected action
// repaint once through the safe refresh, and no database text is ever shown.

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), message: vi.fn(), dismiss: vi.fn() } }))

const crumbs = vi.hoisted(() => ({ add: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: crumbs.add }))

const mocks = vi.hoisted(() => ({ updateReviewerNotes: vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({ updateReviewerNotes: mocks.updateReviewerNotes }))

import { RemarksCell } from '../RemarksCell'

const REFUSED = 'Could not save the remarks — nothing was changed. Try again.'

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  refresh.mockReset()
  crumbs.add.mockReset()
  mocks.updateReviewerNotes.mockReset().mockResolvedValue({ ok: true })
})
afterEach(() => { cleanup(); resetSafeRefresh() })

async function typeAndSave(text = 'checked') {
  render(<RemarksCell rowId="mv-1" initial={null} />)
  const box = screen.getByPlaceholderText('Add remarks…') as HTMLTextAreaElement
  await act(async () => { fireEvent.change(box, { target: { value: text } }) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
  return box
}

describe('RemarksCell', () => {
  it('success: saved, no error text, no refresh (the action revalidates)', async () => {
    await typeAndSave()
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
    expect(mocks.updateReviewerNotes).toHaveBeenCalledWith('mv-1', 'checked')
  })

  it('a refused save stays unsaved and shows the returned fixed text under the box', async () => {
    mocks.updateReviewerNotes.mockResolvedValue({ ok: false, error: REFUSED })
    await typeAndSave()
    expect((await screen.findByRole('alert')).textContent).toBe(REFUSED)
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy() // still unsaved
    expect(refresh).not.toHaveBeenCalled() // nothing owed
  })

  it('a refused save that settles an owed refresh runs it', async () => {
    // A rejected save with the server unreachable leaves a refresh owed (toast up); the next save is refused by the server: it must run the owed refresh.
    ping.setReachable(false)
    mocks.updateReviewerNotes.mockRejectedValueOnce(new Error('network down'))
    await typeAndSave()
    await screen.findByRole('alert')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    mocks.updateReviewerNotes.mockResolvedValue({ ok: false, error: REFUSED })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(REFUSED))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('an uncertain save stays unsaved, shows the text and repaints once', async () => {
    mocks.updateReviewerNotes.mockResolvedValue({ ok: false, uncertain: true, error: "We couldn't confirm your remarks were saved. Refresh the page to check before saving again." })
    await typeAndSave()
    expect((await screen.findByRole('alert')).textContent).toMatch(/couldn't confirm your remarks were saved/)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('a rejected action: fixed text (never the exception text), breadcrumb, stays unsaved, ONE refresh', async () => {
    mocks.updateReviewerNotes.mockRejectedValue(new Error('network down'))
    await typeAndSave()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/Remarks failed — check your connection and try again\. It may already be saved\./)
    expect(alert.textContent).not.toContain('network down')
    expect(crumbs.add).toHaveBeenCalledWith('action.rejected', 'movements:remarks')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('a later successful save clears the error', async () => {
    mocks.updateReviewerNotes.mockResolvedValueOnce({ ok: false, error: REFUSED })
    await typeAndSave()
    await screen.findByRole('alert')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })
})

// #2066: a server-action call rejected as signed out (the middleware's 401) shows the signed-out note, writes nothing and must NOT re-read
// (a signed-out page GET redirects to /login, which would throw the typed remarks away).
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

describe('RemarksCell signed out', () => {
  it('shows the signed-out note, keeps the text unsaved and does not refresh', async () => {
    mocks.updateReviewerNotes.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    await typeAndSave()
    expect((await screen.findByRole('alert')).textContent).toBe(SIGNED_OUT_NOTE)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })
})
