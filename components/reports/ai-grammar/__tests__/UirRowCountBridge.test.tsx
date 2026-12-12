import { describe, it, expect, vi } from 'vitest'
import { render, act } from '@testing-library/react'
import { ReportTextProvider, useReportText, publishView, nextStamp, notifyReviews, type ReviewCache } from '../ReportTextProvider'
import UirRowCountBridge, { type PublishRowCount } from '../UirRowCountBridge'

const ready = (rev: number, n: number) => ({ status: 'ready', rev, current: {}, checkedFields: 2, uncheckedFields: 0, paused: false, items: Array.from({ length: n }, (_, i) => ({ checkId: `c${i}` })) }) as never
function Grab({ out }: { out: { cache?: ReviewCache } }) { out.cache = useReportText()?.reviewCache; return null }
const mount = (publish: PublishRowCount) => {
  const out: { cache?: ReviewCache } = {}
  const view = render(<ReportTextProvider initialRev={3} initialValues={{}}><Grab out={out} /><UirRowCountBridge id="u1" publish={publish} /></ReportTextProvider>)
  return { out, view }
}

describe('UirRowCountBridge', () => {
  it('publishes nothing until a view exists, then the item count of the newest ready view — with no panel mounted at all', async () => {
    const publish = vi.fn()
    const { out } = mount(publish)
    expect(publish).not.toHaveBeenCalled()
    await act(async () => { publishView(out.cache!, 'uir:u1:3:pending', nextStamp(out.cache!), ready(3, 2)) })
    expect(publish).toHaveBeenLastCalledWith('u1', 2, true, 'ready')
    await act(async () => { publishView(out.cache!, 'uir:u1:4:pending', nextStamp(out.cache!), ready(4, 0)) })   // a decision finished later
    expect(publish).toHaveBeenLastCalledWith('u1', 0, true, 'ready')
  })
  it('a view published BEFORE the bridge mounted is picked up on mount', () => {
    const publish = vi.fn()
    const out: { cache?: ReviewCache } = {}
    function Pre() { const t = useReportText(); if (t && out.cache !== t.reviewCache) { out.cache = t.reviewCache; publishView(t.reviewCache, 'uir:u1:3:pending', nextStamp(t.reviewCache), ready(3, 1)) } return null }
    render(<ReportTextProvider initialRev={3} initialValues={{}}><Pre /><UirRowCountBridge id="u1" publish={publish} /></ReportTextProvider>)
    expect(publish).toHaveBeenCalledWith('u1', 1, true, 'ready')
  })
  // MUTATION: pass 'ready' from the denial branch -> a denial reads as a resolution (and the queue would drop the row) -> red.
  it('a denial (access lost / switch Off) publishes 0 so the chip goes away, marked source \'denied\' (3d-2: never a resolution)', async () => {
    const publish = vi.fn()
    const { out } = mount(publish)
    await act(async () => { publishView(out.cache!, 'uir:u1:3:pending', nextStamp(out.cache!), { status: 'hidden' } as never) })
    expect(publish).toHaveBeenLastCalledWith('u1', 0, true, 'denied')
  })
  // MUTATION: hard-code settled = true -> the in-flight push reads as settled -> red.
  it('settled is false while a decision is in flight on the cache and true once nothing is', async () => {
    const publish = vi.fn()
    const { out } = mount(publish)
    const cache = out.cache!
    cache.inFlight = 1
    await act(async () => { publishView(cache, 'uir:u1:3:pending', nextStamp(cache), ready(3, 0)) })
    expect(publish).toHaveBeenLastCalledWith('u1', 0, false, 'ready')
    cache.inFlight = 0
    await act(async () => { notifyReviews(cache) })
    expect(publish).toHaveBeenLastCalledWith('u1', 0, true, 'ready')
  })
  it('stops listening on unmount', async () => {
    const publish = vi.fn()
    const { out, view } = mount(publish)
    view.unmount()
    publish.mockClear()
    await act(async () => { publishView(out.cache!, 'uir:u1:3:pending', nextStamp(out.cache!), ready(3, 5)) })
    expect(publish).not.toHaveBeenCalled()
  })
  it('with a decision IN FLIGHT at unmount the bridge keeps carrying counts, and lets go once the decision settles (table ↔ cards, Codex review 1 P2)', async () => {
    const publish = vi.fn()
    const { out, view } = mount(publish)
    const cache = out.cache!
    cache.inFlight = 1                               // an apply/reject started on this cache and has not settled
    view.unmount()                                   // the view switch drops the row's provider + bridge
    await act(async () => { publishView(cache, 'uir:u1:3:pending', nextStamp(cache), ready(3, 1)) })   // the late reply
    expect(publish).toHaveBeenLastCalledWith('u1', 1, false, 'ready')   // late reply, decision still counted in flight
    cache.inFlight = 0                               // settled
    await act(async () => { notifyReviews(cache) })
    publish.mockClear()
    await act(async () => { publishView(cache, 'uir:u1:4:pending', nextStamp(cache), ready(4, 7)) })
    expect(publish).not.toHaveBeenCalled()           // unsubscribed
  })
  it('with NOTHING in flight at unmount a later view is not forwarded', async () => {
    const publish = vi.fn()
    const { out, view } = mount(publish)
    const cache = out.cache!
    expect(cache.inFlight).toBe(0)
    view.unmount()
    await act(async () => { publishView(cache, 'uir:u1:3:pending', nextStamp(cache), ready(3, 1)) })
    expect(publish).not.toHaveBeenCalled()
  })
})
