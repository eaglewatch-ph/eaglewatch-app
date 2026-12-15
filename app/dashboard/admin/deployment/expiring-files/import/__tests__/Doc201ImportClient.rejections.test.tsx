// @vitest-environment jsdom
// Doc201ImportClient: upload, confirm and re-dating settle a rejected call (fixed text, breadcrumb, one probed refresh, none when signed out, redirects
// quiet); an ok confirm / finish is repainted by commitDoc201Import's own revalidate (no client refresh); finish / discard redirects no longer throw.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const h = vi.hoisted(() => ({ parse: vi.fn(), commit: vi.fn(), discard: vi.fn(), redate: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../actions', () => ({
  parseDoc201Import: h.parse, commitDoc201Import: h.commit, discardDoc201Import: h.discard, setDoc201PreviewAsOfDate: h.redate,
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.breadcrumb(...a) }))

import Doc201ImportClient from '../Doc201ImportClient'

// Synthetic data only.
const stats = {
  rowsRead: 400, matchedByCode: 390, matchedByName: 5, skippedTerminal: 0, unmatched: 0, unmatchedRows: [],
  recordsCreated: 12, recordsUpdated: 345, licensesCreated: 0, licensesUpdated: 0,
  renewed: 3, newlyExpired: 1, wentBlank: 2, totalExpiredActiveScope: 7, renewalConflicts: 0,
}
const preview = {
  importId: 'new-1', stats, fileDate: '2026-10-30', sourceFilename: 'new.xls', renewalConflicts: [], datesMovedEarlier: [],
  absentOptionalColumns: [], ignoredDateColumns: [], fileDateConflict: null, inferredAsOf: null, asOfStaleness: null,
}
const SIGNED_OUT = [
  ['the middleware 401 text', () => new Error(SIGNED_OUT_BODY)],
  ['a signed-out digest', () => Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })],
] as const
const UPLOAD_TEXT = 'Upload failed — check your connection and try again. It may already be staged.'
const CONFIRM_TEXT = 'Import failed — check your connection and try again. It may already be saved.'
const REDATE_TEXT = 'Changing the date failed — check your connection and try again. It may already be applied.'

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  for (const k of ['parse', 'commit', 'discard', 'redate'] as const) h[k].mockReset()
  ping = stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const upload = () => fireEvent.submit(screen.getByRole('button', { name: 'Preview import' }).closest('form')!)
async function toPreview() {
  h.parse.mockResolvedValueOnce({ ok: true, preview })
  render(<Doc201ImportClient unfinished={[]} />)
  upload()
  await screen.findByRole('heading', { name: 'Preview import' })
  // The preview is set inside the upload transition, which stays unsettled (Confirm reads "Importing…", disabled) until its async body returns:
  // wait for the settled button, or the click below races the transition and finds no "Confirm import".
  await screen.findByRole('button', { name: 'Confirm import' })
}
const confirm = () => fireEvent.click(screen.getByRole('button', { name: 'Confirm import' }))
async function redate() {
  fireEvent.click(screen.getByRole('button', { name: 'Change as-of date' }))
  fireEvent.change(screen.getByLabelText('As of'), { target: { value: '2026-10-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
}

describe('Doc201ImportClient upload (parse)', () => {
  const mountUpload = () => render(<Doc201ImportClient unfinished={[]} />)

  it('a rejection shows the fixed text (never the exception), leaves a breadcrumb and refreshes once through the probe', async () => {
    h.parse.mockRejectedValue(new Error('boom: internal detail'))
    mountUpload(); upload()
    expect(await screen.findByText(UPLOAD_TEXT)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'doc201-import:upload')
    await expectRefreshed(h.refresh, 1)
  })

  it('with the server unreachable: the text stays, nothing is refreshed', async () => {
    ping.setReachable(false)
    h.parse.mockRejectedValue(new TypeError('Failed to fetch'))
    mountUpload(); upload()
    expect(await screen.findByText(UPLOAD_TEXT)).toBeTruthy()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note, no probe, no refresh', async (_n, make) => {
    h.parse.mockRejectedValue(make())
    mountUpload(); upload()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(ping.pings()).toBe(0)
  })

  it('a redirect shows nothing, records nothing, refreshes nothing', async () => {
    h.parse.mockRejectedValue(nextRedirect())
    mountUpload(); upload()
    await waitFor(() => expect(h.parse).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(h.refresh)
    expect(h.breadcrumb).not.toHaveBeenCalled()
    expect(screen.queryByText(UPLOAD_TEXT)).toBeNull()
  })
})

describe('Doc201ImportClient confirm', () => {
  const ok = { ok: true, stats, renewalConflicts: [], datesMovedEarlier: [] }

  it('ok: the server revalidated, so NO client refresh and no probe (also when unreachable)', async () => {
    ping.setReachable(false)
    h.commit.mockResolvedValue(ok)
    await toPreview(); confirm()
    expect(await screen.findByText(/Import committed/)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a rejection keeps the preview, shows the fixed text, leaves a breadcrumb and refreshes once', async () => {
    h.commit.mockRejectedValue(new Error('boom: internal detail'))
    await toPreview(); confirm()
    expect(await screen.findByText(CONFIRM_TEXT)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(await screen.findByRole('button', { name: 'Confirm import' })).toBeTruthy() // findBy: as below, the transition may still be pending
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'doc201-import:confirm')
    await expectRefreshed(h.refresh, 1)
  })

  it('a rejection with the server unreachable: nothing is refreshed', async () => {
    await toPreview()
    ping.setReachable(false)
    h.commit.mockRejectedValue(new TypeError('Failed to fetch'))
    confirm()
    expect(await screen.findByText(CONFIRM_TEXT)).toBeTruthy()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note, the preview stays, no refresh', async (_n, make) => {
    h.commit.mockRejectedValue(make())
    await toPreview(); confirm()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Confirm import' })).toBeTruthy() // findBy: the transition is still unsettled (button reads "Importing…") when the text lands
    await expectNotRefreshed(h.refresh)
    expect(ping.pings()).toBe(0)
  })

  it('a redirect shows nothing and refreshes nothing', async () => {
    h.commit.mockRejectedValue(nextRedirect())
    await toPreview(); confirm()
    await waitFor(() => expect(h.commit).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(h.refresh)
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })

  it('rejection -> unreachable -> a returned error: the owed refresh runs once', async () => {
    await toPreview()
    ping.setReachable(false)
    h.commit.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    confirm()
    expect(await screen.findByText(CONFIRM_TEXT)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm import' })).toBeEnabled())
    ping.setReachable(true)
    h.commit.mockResolvedValueOnce({ error: 'The file changed.' })
    confirm()
    expect(await screen.findByText('The file changed.')).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
  })
})

describe('Doc201ImportClient set as-of date', () => {
  it('a rejection keeps the preview, shows the fixed text, leaves a breadcrumb and refreshes once', async () => {
    h.redate.mockRejectedValue(new Error('boom: internal detail'))
    await toPreview(); await redate()
    expect(await screen.findByText(REDATE_TEXT)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'doc201-import:set-as-of-date')
    await expectRefreshed(h.refresh, 1)
  })

  it('with the server unreachable: nothing is refreshed', async () => {
    ping.setReachable(false)
    h.redate.mockRejectedValue(new TypeError('Failed to fetch'))
    await toPreview(); await redate()
    expect(await screen.findByText(REDATE_TEXT)).toBeTruthy()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note, no refresh', async (_n, make) => {
    h.redate.mockRejectedValue(make())
    await toPreview(); await redate()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(ping.pings()).toBe(0)
  })

  it('a redirect is quiet', async () => {
    h.redate.mockRejectedValue(nextRedirect())
    await toPreview(); await redate()
    await waitFor(() => expect(h.redate).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(h.refresh)
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })
})

describe('Doc201ImportClient finish / discard redirects', () => {
  const item = {
    importId: 'batch-1', sourceFilename: 'Masterlist.xls', fileDate: '2026-10-27', startedAt: '2026-10-29T01:30:00.000Z',
    unfinishedSince: '2026-10-29T01:30:00.000Z', recordsCreated: 12, recordsUpdated: 345, state: 'stopped',
  }

  it('a redirect from Finish is quiet: no text, no breadcrumb, no refresh, and nothing thrown to the error boundary', async () => {
    h.commit.mockRejectedValue(nextRedirect())
    render(<Doc201ImportClient unfinished={[item as never]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Finish import' }))
    await waitFor(() => expect(h.commit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Finish import' })).toBeEnabled())
    await expectNotRefreshed(h.refresh)
    expect(h.breadcrumb).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'An import didn’t finish' })).toBeTruthy()
  })
})
