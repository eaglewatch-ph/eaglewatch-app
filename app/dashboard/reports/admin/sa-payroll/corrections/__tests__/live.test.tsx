import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor, cleanup } from '@testing-library/react'
import { useState } from 'react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const h = vi.hoisted(() => ({ read: vi.fn(), approve: vi.fn(), run: null as null | (() => Promise<void>), stop: vi.fn(), opts: null as null | Record<string, unknown> }))
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('../../correction-actions', () => ({ readWaitingRequestIds: h.read, previewWaitingCorrection: vi.fn(), refreshCorrectionsLists: vi.fn(async () => ({ ok: true })), cancelWaitingCorrection: vi.fn() }))
vi.mock('@/components/reports/sa-payroll/SoundoffFixDialog', () => ({ default: () => null }))
vi.mock('../../correction-review-actions', () => ({ approveCorrectionRequest: h.approve, rejectCorrectionRequest: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy: vi.fn(), addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/ui/backoff-poll', () => ({
  startBackoffPoll: (o: { run: () => Promise<void> } & Record<string, unknown>) => { h.run = o.run; h.opts = o; return h.stop },
}))

import { toast } from 'sonner'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import CorrectionsLive, { useHoldAutoRefresh, useNoteDecided } from '../CorrectionsLive'
import CorrectionRequests from '../CorrectionRequests'
import CorrectionsWaiting from '../CorrectionsWaiting'
import type { CorrectionListItem, RequestCard } from '@/lib/sa-payroll/corrections/history'

function Probe() {
  const [open, setOpen] = useState(false)
  useHoldAutoRefresh(open)
  const noteDecided = useNoteDecided()
  return (
    <>
      <button onClick={() => setOpen(true)}>open-form</button>
      <button onClick={() => setOpen(false)}>close-form</button>
      <button onClick={() => noteDecided('b')}>decide-b</button>
    </>
  )
}
/** Owes a recovery refresh: a non-silent refresh while the server is down arms the connection toast + online retry (what a rejected card action leaves). */
function Owe() {
  const safeRefresh = useSafeRefresh()
  return <button onClick={() => { void safeRefresh() }}>owe-refresh</button>
}
const poll = (ids: string[]) => act(async () => { h.read.mockResolvedValue({ ids }); await h.run!() })
const mount = (initialIds: string[] | null = ['a', 'b']) => render(<CorrectionsLive initialIds={initialIds}><Probe /></CorrectionsLive>)

beforeEach(() => { stubPing(); vi.mocked(toast.error).mockClear(); router.refresh.mockReset(); h.read.mockReset(); h.approve.mockReset(); h.stop.mockReset(); h.run = null })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('CorrectionsLive', () => {
  it('no change -> no refresh', async () => {
    mount(); await poll(['b', 'a'])
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
  })
  it('a new request -> exactly one refresh, even if the same change is polled again', async () => {
    mount(); await poll(['a', 'b', 'c']); await poll(['a', 'b', 'c'])
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
  it("the reviewer's own decision does not refresh (the page is deliberately not re-rendered by Approve / Reject)", async () => {
    mount()
    fireEvent.click(screen.getByText('decide-b'))
    await poll(['a'])
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
  })
  it('a request decided elsewhere (not by this tab) refreshes', async () => {
    mount(); await poll(['a'])
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
  it('a change while the server is unreachable (h34): the silent poll refresh never calls router.refresh and shows no connection toast', async () => {
    stubPing({ reachable: false })
    mount(); await poll(['a', 'b', 'c'])
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })
  it('recovers (h34): a silent refresh that found the server down is retried by the next poll with the same ids once it is back', async () => {
    const ping = stubPing({ reachable: false })
    mount(); await poll(['a', 'b', 'c'])
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    await poll(['a', 'b', 'c'])
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
    await poll(['a', 'b', 'c'])
    await settleProbes()
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })
  it('a poll that returns an error keeps the recovery owed by a rejected card action: it runs the owed refresh before throwing', async () => {
    const ping = stubPing({ reachable: false })
    render(<CorrectionsLive initialIds={['a', 'b']}><Owe /></CorrectionsLive>)
    await act(async () => { fireEvent.click(screen.getByText('owe-refresh')) })
    await settleProbes()
    expect(toast.error).toHaveBeenCalledTimes(1)
    ping.setReachable(true)
    h.read.mockResolvedValue({ error: "Couldn't check for new requests." })
    await expect(act(async () => { await h.run!() })).rejects.toThrow('waiting-requests poll failed')
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
  it('a poll answer that lands after unmount does not consume the recovery owed by another mounted instance', async () => {
    const ping = stubPing({ reachable: false })
    render(<Owe />)
    await act(async () => { fireEvent.click(screen.getByText('owe-refresh')) })
    await settleProbes()
    ping.setReachable(true)
    const live = render(<CorrectionsLive initialIds={['a']}><span /></CorrectionsLive>)
    let release: (v: { ids: string[] }) => void = () => {}
    h.read.mockReturnValue(new Promise((res) => { release = res }))
    const running = h.run!()
    live.unmount()
    await act(async () => { release({ ids: ['a'] }); await running })
    expect(noteServerReached()).toBe(true)   // still owed: the late answer did not clear it
  })
  it('PAUSES while a form is open, then refreshes once when it closes', async () => {
    mount()
    fireEvent.click(screen.getByText('open-form'))
    await poll(['a', 'b', 'c'])
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('close-form'))
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
  it('a form closed with nothing changed does not refresh', async () => {
    mount()
    fireEvent.click(screen.getByText('open-form')); fireEvent.click(screen.getByText('close-form'))
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
  })
  it('a failed poll (error result) throws into the backoff loop and never refreshes', async () => {
    mount()
    h.read.mockResolvedValue({ error: "Couldn't check for new requests." })
    await expect(act(async () => { await h.run!() })).rejects.toThrow('waiting-requests poll failed')
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
  })
  it('a page whose own read failed (initialIds null) adopts the first poll silently, then reacts to later changes', async () => {
    mount(null)
    await poll(['a', 'b'])
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    await poll(['a', 'b', 'z'])
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
  it('stops polling on unmount', () => {
    const { unmount } = mount(); unmount()
    expect(h.stop).toHaveBeenCalled()
  })
  it('unmounted while a hold is active and a change is remembered: the late release does NOT refresh the route the reviewer moved to', async () => {
    const { unmount } = mount()
    fireEvent.click(screen.getByText('open-form'))
    await poll(['a', 'b', 'c'])
    unmount()
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
  })
  it('hooks are no-ops outside the provider', () => {
    expect(() => render(<Probe />)).not.toThrow()
    fireEvent.click(screen.getByText('open-form'))
  })
})

const CARD_C1: RequestCard = {
  controls: true,
  item: {
    id: 'c1', saId: 'sa1', saName: 'Maria Cruz', soundoffId: 'so1', kind: 'add_end', status: 'requested', reason: 'forgot to sound off',
    requestedAt: '2026-10-05T01:00:00.000Z', proposedAt: '2026-10-04T12:00:00.000Z', reviewerProposedAt: null, decidedAt: null, decisionNote: null, decidedByName: null,
    revertedAt: null, revertedByName: null, revertReason: null, fromAt: null, toAt: '2026-10-04T12:00:00.000Z', targetInTrash: false, createdInTrash: false,
    isLatestForRows: true, blockedByCorrectionId: null, requestedByOwnLogin: true, ownLoginUnknown: false,
    targetAt: '2026-10-04T00:00:00.000Z', targetType: 'start', targetSnapshot: null,
  },
  preview: { ok: true, preview: { fingerprint: 'fp-1', saId: 'sa1', saName: 'Maria Cruz', kind: 'add_end', target: { id: 'so1', submittedAt: '2026-10-04T00:00:00.000Z', type: 'start', shift: 'DS' }, proposedAt: '2026-10-04T12:00:00.000Z', cells: [] } },
}

describe('CorrectionsLive + CorrectionRequests', () => {
  it('opening the Approve form holds the refresh; Not now releases it', async () => {
    render(<CorrectionsLive initialIds={['c1']}><CorrectionRequests cards={[CARD_C1]} /></CorrectionsLive>)
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }))
    await poll(['c1', 'new'])
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
  it('a decision made here (Approve and apply) is reported to the poll: the next poll without that id does NOT refresh', async () => {
    h.approve.mockResolvedValue({ ok: true, notified: true })
    render(<CorrectionsLive initialIds={['c1']}><CorrectionRequests cards={[CARD_C1]} /></CorrectionsLive>)
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' })) })
    await poll([])
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
  })
})

const WAITING: CorrectionListItem = {
  id: 'w1', saId: 'sa1', saName: 'Maria Cruz', soundoffId: 'so1', kind: 'add_end', status: 'requested', reason: 'forgot to sound off',
  requestedAt: '2026-05-09T01:00:00.000Z', proposedAt: null, decisionNote: null, reviewerProposedAt: null, targetSnapshot: null, decidedAt: null, decidedByName: null, revertedAt: null, revertedByName: null, revertReason: null,
  fromAt: null, toAt: '2026-05-05T11:00:00.000Z', createdInTrash: false, ownLoginUnknown: false, targetInTrash: false, isLatestForRows: true, blockedByCorrectionId: null,
  requestedByOwnLogin: false, targetAt: '2026-05-05T00:00:00.000Z', targetType: 'start',
}

describe('CorrectionsLive + CorrectionsWaiting', () => {
  it('opening the Cancel confirm holds the refresh; dismissing it releases it', async () => {
    render(<CorrectionsLive initialIds={['w1']}><CorrectionsWaiting items={[WAITING]} controls={{ w1: true }} nowMs={Date.parse('2026-05-10T00:00:00Z')} /></CorrectionsLive>)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request' }))
    await dialog()
    await poll(['w1', 'new'])
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
})
