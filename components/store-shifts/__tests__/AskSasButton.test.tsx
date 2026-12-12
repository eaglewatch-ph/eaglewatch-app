// components/store-shifts/__tests__/AskSasButton.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

const { bulk, refresh, breadcrumb } = vi.hoisted(() => ({ bulk: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
vi.mock('@/app/dashboard/admin/master-lists/stores/dq-fix-actions', () => ({ notifySaAboutDqBulk: bulk }))

import AskSasButton from '../AskSasButton'
import { ASK_SA_CAP, type AskSaTarget } from '@/lib/store-shifts/ask-sa-eligibility'

let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

const T = (detId: string, shift: 'day' | 'night' = 'day'): AskSaTarget => ({ detId, shift })
const THREE = [T('a'), T('b'), T('c')]
const empty: Record<'already_sent' | 'no_login' | 'other' | 'not_started', string[]> = { already_sent: [], no_login: [], other: [], not_started: [] }
const sentStores = (...names: string[]) => names.map((store) => ({ detId: store, store, shifts: ['day' as const] }))
const ok = (sent: string[], buckets: Partial<typeof empty> = {}) => ({
  ok: true as const, sent: sentStores(...sent), skipped: [], buckets: { ...empty, ...buckets },
})
const mainBtn = (name: RegExp | string) => screen.getByRole('button', { name })
const open = async () => {
  fireEvent.click(mainBtn(/Ask SAs about/))
  await dialog()
}
const status = () => screen.getByRole('status')

describe('AskSasButton', () => {
  it('counts distinct stores in the label and singularises one', () => {
    render(<AskSasButton client="ps" targets={[T('a', 'day'), T('a', 'night'), T('b')]} />)
    expect(mainBtn('Ask SAs about 2 stores with no sound-offs')).toBeEnabled()
    cleanup()
    render(<AskSasButton client="ps" targets={[T('a')]} />)
    expect(mainBtn('Ask SAs about 1 store with no sound-offs')).toBeEnabled()
  })

  it('one target: the confirm is singular (this store, one message)', async () => {
    render(<AskSasButton client="ps" targets={[T('a')]} />)
    await open()
    expect(await dialog()).toHaveTextContent('Ask the SAs of this store? Each SA gets one message.')
  })

  it('click opens the confirm (count = distinct stores) without calling the action; Cancel returns to idle', async () => {
    render(<AskSasButton client="ps" targets={[T('a', 'day'), T('a', 'night'), T('b')]} />)
    await open()
    expect(await dialog()).toHaveTextContent('Ask the SAs of 2 stores? Each SA gets one message listing their stores.')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(bulk).not.toHaveBeenCalled()
    expect(mainBtn(/Ask SAs about 2 stores/)).toBeEnabled()
  })

  it('Send calls the bulk action with the client and targets, shows the result and refreshes once', async () => {
    bulk.mockResolvedValue(ok(['A', 'B'], { already_sent: ['Store A'], no_login: ['Store B'] }))
    render(<AskSasButton client="mcdo" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent(
      'Sent to SAs of 2 stores · 2 skipped (already asked this week: Store A; no SA login: Store B)',
    ))
    expect(bulk).toHaveBeenCalledTimes(1)
    expect(bulk).toHaveBeenCalledWith({ client: 'mcdo', targets: THREE })
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('with nothing skipped the line has no parenthesis', async () => {
    bulk.mockResolvedValue(ok(['A', 'B']))
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent(/^Sent to SAs of 2 stores$/))
  })

  it('a partly-sent store is counted as sent AND named under not-started (Y from the buckets, not skipped)', async () => {
    bulk.mockResolvedValue({
      ok: true, sent: sentStores('Half', 'Whole'), skipped: [],
      buckets: { ...empty, not_started: ['Half'] },
    })
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent(
      'Sent to SAs of 2 stores · 1 skipped (not asked yet — ran out of time, press again: Half)',
    ))
  })

  it('shows every bucket, other and not-started included, so no store is dropped', async () => {
    bulk.mockResolvedValue(ok(['A'], { already_sent: ['S1'], no_login: ['S2'], other: ['S3'], not_started: ['S4'] }))
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent(
      'Sent to SAs of 1 store · 4 skipped (already asked this week: S1; no SA login: S2; other: S3; '
      + 'not asked yet — ran out of time, press again: S4)',
    ))
  })

  it('nothing sent means no refresh', async () => {
    bulk.mockResolvedValue(ok([], { already_sent: ['S1'] }))
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent('Sent to SAs of 0 stores · 1 skipped'))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('shows the busy state while the action runs and blocks a second send', async () => {
    const d = deferred<ReturnType<typeof ok>>()
    bulk.mockReturnValue(d.promise)
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(mainBtn('Sending…')).toBeDisabled())
    await waitFor(() => expect(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Sending…' })).toBeDisabled())
    fireEvent.click(confirmBtn('Sending…')())
    expect(bulk).toHaveBeenCalledTimes(1)
    d.resolve(ok(['A']))
    await waitFor(() => expect(status()).toHaveTextContent('Sent to SAs of 1 store'))
    expect(mainBtn(/Ask SAs about/)).toBeEnabled()
  })

  it('an { ok:false } result shows its error, does not refresh and returns to idle', async () => {
    bulk.mockResolvedValue({ ok: false, error: 'No stores selected.' })
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent('No stores selected.'))
    expect(refresh).not.toHaveBeenCalled()
    expect(mainBtn(/Ask SAs about/)).toBeEnabled()
  })

  it('a rate-limit result shows its fixed message', async () => {
    bulk.mockResolvedValue({ error: 'rate_limit_exceeded', message: 'Too many bulk asks. Try again later.', retryAfter: 120 })
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent('Too many bulk asks. Try again later.'))
    expect(status()).not.toHaveTextContent('rate_limit_exceeded')
  })

  it('a rejected call says it failed (never the raw text), leaves a breadcrumb and refreshes once', async () => {
    bulk.mockRejectedValue(new Error('SECRET db password leaked'))
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent('Sending failed — check your connection and try again.'))
    expect(document.body).not.toHaveTextContent('SECRET')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'store-shifts:ask-sas')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mainBtn(/Ask SAs about/)).toBeEnabled()
  })

  it('a rejected call with the server unreachable: fixed text stays, connection toast shown, NO refresh', async () => {
    ping.setReachable(false)
    bulk.mockRejectedValue(new Error('SECRET db password leaked'))
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent('Sending failed — check your connection and try again.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(document.body).not.toHaveTextContent('SECRET')
  })

  it('an { ok:false } result after an unreachable rejection repaints once (the refresh was owed)', async () => {
    ping.setReachable(false)
    bulk.mockRejectedValueOnce(new Error('x'))
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent('Sending failed'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    bulk.mockResolvedValueOnce({ ok: false, error: 'Not allowed' })
    await waitFor(() => expect(mainBtn(/Ask SAs about/)).toBeEnabled())
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent('Not allowed'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a thrown redirect is silent (navigating away)', async () => {
    bulk.mockRejectedValue(nextRedirect())
    render(<AskSasButton client="ps" targets={THREE} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(status()).toBeEmptyDOMElement()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('over the cap: asks only the first ASK_SA_CAP, says so in the confirm, and the next press moves on to the rest', async () => {
    const many = Array.from({ length: ASK_SA_CAP + 5 }, (_, i) => T(`s${i}`))
    bulk.mockImplementation(async ({ targets }: { targets: AskSaTarget[] }) => ({
      ok: true, skipped: [], buckets: empty,
      sent: targets.map((t) => ({ detId: t.detId, store: t.detId, shifts: [t.shift] })),
    }))
    render(<AskSasButton client="ps" targets={many} />)
    expect(mainBtn(`Ask SAs about ${ASK_SA_CAP + 5} stores with no sound-offs`)).toBeEnabled()
    await open()
    expect(await dialog()).toHaveTextContent(
      `Ask the SAs of ${ASK_SA_CAP} stores? Each SA gets one message listing their stores. Asking the first ${ASK_SA_CAP} stores; press again for the rest.`,
    )
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(status()).toHaveTextContent(`Sent to SAs of ${ASK_SA_CAP} stores`))
    expect(bulk).toHaveBeenCalledTimes(1)
    expect(bulk.mock.calls[0][0].targets).toHaveLength(ASK_SA_CAP)
    expect(bulk.mock.calls[0][0].targets[0]).toEqual(T('s0'))
    // Second press: only the 5 left, no "first 100" wording.
    await waitFor(() => expect(mainBtn('Ask SAs about 5 stores with no sound-offs')).toBeEnabled())
    await open()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Ask the SAs of 5 stores? Each SA gets one message listing their stores.')
    expect(dlg).not.toHaveTextContent('Asking the first')
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(2))
    expect(bulk.mock.calls[1][0].targets.map((t: AskSaTarget) => t.detId)).toEqual(['s100', 's101', 's102', 's103', 's104'])
    // Everything asked: the button is gone, the last result stays.
    await waitFor(() => expect(screen.queryByRole('button', { name: /Ask SAs about/ })).toBeNull())
    expect(status()).toHaveTextContent('Sent to SAs of 5 stores')
  })

  it('persistently-unaskable targets ahead of valid ones do not starve them: the second press sends exactly the valid 5', async () => {
    const dead = Array.from({ length: ASK_SA_CAP }, (_, i) => T(`dead${i}`))
    const valid = Array.from({ length: 5 }, (_, i) => T(`ok${i}`))
    bulk.mockImplementation(async ({ targets }: { targets: AskSaTarget[] }) => {
      const sent = targets.filter((t) => t.detId.startsWith('ok'))
      const skipped = targets.filter((t) => t.detId.startsWith('dead'))
      return {
        ok: true,
        sent: sent.map((t) => ({ detId: t.detId, store: t.detId, shifts: [t.shift] })),
        skipped: skipped.map((t) => ({ detId: t.detId, store: t.detId, shifts: [t.shift], reason: 'no_login', bucket: 'no_login' })),
        buckets: { ...empty, no_login: skipped.map((t) => t.detId) },
      }
    })
    render(<AskSasButton client="ps" targets={[...dead, ...valid]} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1))
    expect(bulk.mock.calls[0][0].targets).toEqual(dead)   // first press: the first ASK_SA_CAP, all unaskable
    await waitFor(() => expect(mainBtn('Ask SAs about 5 stores with no sound-offs')).toBeEnabled())
    await open()
    expect(await dialog()).toHaveTextContent('Ask the SAs of 5 stores? Each SA gets one message listing their stores.')
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(2))
    expect(bulk.mock.calls[1][0].targets).toEqual(valid)
  })

  it('failed (error) and not-started targets are retried, but behind the never-attempted ones', async () => {
    const first = Array.from({ length: ASK_SA_CAP }, (_, i) => T(`e${i}`))
    const later = [T('n1'), T('n2')]
    const skippedRow = (t: AskSaTarget, reason: string, bucket: string) =>
      ({ detId: t.detId, store: t.detId, shifts: [t.shift], reason, bucket })
    bulk
      .mockResolvedValueOnce({
        ok: true, sent: [],
        skipped: [...first.slice(0, 50).map((t) => skippedRow(t, 'error', 'other')), ...first.slice(50).map((t) => skippedRow(t, 'not_started', 'not_started'))],
        buckets: { ...empty, other: first.slice(0, 50).map((t) => t.detId), not_started: first.slice(50).map((t) => t.detId) },
      })
      .mockImplementation(async ({ targets }: { targets: AskSaTarget[] }) => ({
        ok: true, skipped: [], buckets: empty,
        sent: targets.map((t) => ({ detId: t.detId, store: t.detId, shifts: [t.shift] })),
      }))
    render(<AskSasButton client="ps" targets={[...first, ...later]} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mainBtn(`Ask SAs about ${ASK_SA_CAP + 2} stores with no sound-offs`)).toBeEnabled())
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(2))
    // Never-attempted n1, n2 first, then the retries in their original order.
    expect(bulk.mock.calls[1][0].targets.slice(0, 3)).toEqual([T('n1'), T('n2'), T('e0')])
    expect(bulk.mock.calls[1][0].targets).toHaveLength(ASK_SA_CAP)
  })

  it('a store-level not_eligible on one shift does not finish the sibling shift that failed: the night shift is retried', async () => {
    const targets = [T('a', 'day'), T('a', 'night')]
    bulk
      .mockResolvedValueOnce({
        ok: true, sent: [], buckets: { ...empty, other: ['a'] },
        // what the server's askSaBuckets returns: one entry, worst reason first, each shift's own reason alongside
        skipped: [{ detId: 'a', store: 'a', shifts: ['day', 'night'], reason: 'not_eligible', bucket: 'other',
          shiftReasons: { day: 'not_eligible', night: 'error' } }],
      })
      .mockResolvedValue(ok(['a']))
    render(<AskSasButton client="ps" targets={targets} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1))
    // the day shift is finished (persistently not eligible); only the failed night shift is still offered
    await waitFor(() => expect(mainBtn('Ask SAs about 1 store with no sound-offs')).toBeEnabled())
    await open()
    expect(await dialog()).toHaveTextContent('Ask the SAs of this store? Each SA gets one message.')
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(2))
    expect(bulk.mock.calls[1][0].targets).toEqual([T('a', 'night')])
  })

  it('a store skipped as already asked this week is not offered again either', async () => {
    bulk.mockResolvedValue({
      ok: true, sent: [], buckets: { ...empty, already_sent: ['a'] },
      skipped: [{ detId: 'a', store: 'a', shifts: ['day'], reason: 'already_sent', bucket: 'already_sent' }],
    })
    render(<AskSasButton client="ps" targets={[T('a'), T('b')]} />)
    await open()
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(mainBtn('Ask SAs about 1 store with no sound-offs')).toBeEnabled())
  })

  it('renders nothing at all when there is nothing to ask and nothing to report', () => {
    const { container } = render(<AskSasButton client="ps" targets={[]} />)
    expect(container).toBeEmptyDOMElement()
  })

  describe('already asked this week', () => {
    it('shows a muted note beside the button when some stores were left out', () => {
      render(<AskSasButton client="ps" targets={[T('a')]} alreadyAsked={2} />)
      expect(screen.getByText('2 already asked this week')).toBeInTheDocument()
      expect(mainBtn(/Ask SAs about 1 store/)).toBeInTheDocument()
    })
    it('keeps the note (and no button) when EVERY store was already asked', () => {
      render(<AskSasButton client="ps" targets={[]} alreadyAsked={3} />)
      expect(screen.getByText('3 already asked this week')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Ask SAs about/ })).toBeNull()
    })
    it('no note when nothing was left out', () => {
      render(<AskSasButton client="ps" targets={[T('a')]} />)
      expect(screen.queryByText(/already asked this week/)).toBeNull()
    })
  })

  describe('with onRefreshNeeded (inside the Fill dialog)', () => {
    it('defers the refresh to the owner after a send and never calls router.refresh itself', async () => {
      const later = vi.fn()
      bulk.mockResolvedValue(ok(['A']))
      render(<AskSasButton client="ps" targets={THREE} onRefreshNeeded={later} />)
      await open()
      fireEvent.click(await dialogBtn('Send'))
      await waitFor(() => expect(status()).toHaveTextContent('Sent to SAs of 1 store'))
      expect(later).toHaveBeenCalledTimes(1)
      expect(refresh).not.toHaveBeenCalled()
    })
    it('defers it after a rejected call too, and asks nothing when nothing was sent', async () => {
      const later = vi.fn()
      bulk.mockRejectedValueOnce(new Error('x'))
      render(<AskSasButton client="ps" targets={THREE} onRefreshNeeded={later} />)
      await open()
      fireEvent.click(await dialogBtn('Send'))
      await waitFor(() => expect(status()).toHaveTextContent('Sending failed'))
      expect(later).toHaveBeenCalledTimes(1)
      expect(refresh).not.toHaveBeenCalled()
      bulk.mockResolvedValueOnce(ok([], { already_sent: ['S1'] }))
      await open()
      fireEvent.click(await dialogBtn('Send'))
      await waitFor(() => expect(status()).toHaveTextContent('Sent to SAs of 0 stores'))
      expect(later).toHaveBeenCalledTimes(1)
    })
  })

  it(`exactly ${ASK_SA_CAP} targets is allowed`, async () => {
    bulk.mockResolvedValue(ok(['A']))
    const exact = Array.from({ length: ASK_SA_CAP }, (_, i) => T(`s${i}`))
    render(<AskSasButton client="ps" targets={exact} />)
    await open()
    await clickWhenEnabled(confirmBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1))
  })
})
