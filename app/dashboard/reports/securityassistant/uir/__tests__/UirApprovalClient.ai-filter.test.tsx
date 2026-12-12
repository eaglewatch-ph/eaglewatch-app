// app/dashboard/reports/securityassistant/uir/__tests__/UirApprovalClient.ai-filter.test.tsx
// 3d-2 Task 6b: the "AI suggestions" chip and the filtered Pending list's membership on the UIR queue. The bridge is the
// REAL one, driven by the REAL row provider's review cache (the sheet mock only hands the cache out), so publishView on
// that cache reaches the queue exactly as an apply / reject reply does. router.refresh is a spy: a "landed" refresh is a
// rerender with new server props.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, act, fireEvent, within, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const fetchCounts = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/grammar-fetch', () => ({ fetchGrammarPendingCounts: (...a: unknown[]) => fetchCounts(...a), fetchGrammarReview: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteUirs: vi.fn() }))
const getIds = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({
  approveUirAction: vi.fn(), reviseUirAction: vi.fn(), rejectUirAction: vi.fn(), returnToPendingUirAction: vi.fn(),
  setUirStatusBulk: vi.fn(), getUirSectionIds: (...a: unknown[]) => getIds(...a), reassignUirs: vi.fn(),
}))
const nav = vi.hoisted(() => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn(), search: '' }))
const router = vi.hoisted(() => ({ push: (...a: unknown[]) => nav.push(...a), refresh: () => nav.refresh(), replace: (...a: unknown[]) => nav.replace(...a) }))
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/dashboard/reports/securityassistant/uir',
  useSearchParams: () => new URLSearchParams(nav.search),
}))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
const sheets = vi.hoisted(() => ({ caches: new Map<string, unknown>() }))
vi.mock('../UirViewSheet', async () => {
  const { useReportText } = await import('@/components/reports/ai-grammar/ReportTextProvider')
  return {
    default: function SheetMock({ row }: { row: { id: string } }) {
      const t = useReportText()
      if (t) sheets.caches.set(row.id, t.reviewCache)
      return null
    },
  }
})
vi.mock('../UirShareLinkDialog', () => ({ UirShareLinkDialog: () => null }))
vi.mock('../UirLiveLinkChip', () => ({ UirLiveLinkChip: () => null }))

import UirApprovalClient from '../UirApprovalClient'
import { publishView, nextStamp, notifyReviews, type ReviewCache } from '@/components/reports/ai-grammar/ReportTextProvider'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

const uir = (id: string, status = 'pending') => ({
  id, uir_ref: id.toUpperCase(), incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z',
  incident_type: 'theft', risk_category: 'blue', review_status: status, store_id: 's1', store_name: 'Store 1',
  detachment_id: 'd1', detachment_name: 'Det 1', guard_id: 'g1', guard_name: 'Guard One',
  reviewed_at: null, reviewer_id: null, reviewer_name: null, reviewer_notes: null,
  approved_at: null, approved_by: null, approved_by_name: null,
  rejected_at: null, rejected_by: null, rejected_by_name: null, rejection_reason: null, revised_at: null,
})
type Row = ReturnType<typeof uir>
type Opts = { hint?: boolean; aiFilter?: boolean; aiFilterUnavailable?: boolean; total?: number }
const tree = (pending: Row[], o: Opts = {}) => (
  <UirApprovalClient
    pending={pending} forRevision={[]} rejected={[]} approved={[]}
    counts={{ pending: o.total ?? pending.length, for_revision: 0, rejected: 0, approved: 0, total: o.total ?? pending.length }}
    pageSize={25} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
    filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
    sort={{ key: null, dir: 'asc' }} shortfalls={[]} shortfallError={false} shortWindow={{ from: '2026-10-01', to: '2026-10-05', isDefault: true, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }} guardNamesById={{}} detachmentNamesById={{}}
    isAdmin isSuperAdmin canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{}}
    liveShareIds={[]} sectionKey={'mcdonalds' as never} today="2026-10-06"
    aiReviewHint={o.hint ?? true} aiFilter={o.aiFilter ?? false} aiFilterUnavailable={o.aiFilterUnavailable ?? false}
  />
)
const mount = (pending: Row[], o: Opts = {}) => {
  const view = render(tree(pending, o))
  return { ...view, land: (next: Row[], over: Opts = o) => view.rerender(tree(next, over)) }
}
const ready = (rev: number, n: number) => ({ status: 'ready', rev, current: {}, checkedFields: 2, uncheckedFields: 0, paused: false, items: Array.from({ length: n }, (_, i) => ({ checkId: `c${i}` })) }) as never
const cacheOf = (id: string) => sheets.caches.get(id) as ReviewCache
let rev = 10
/** A decision reply for row `id`: `n` suggestions left, `inFlight` decisions still counted on its cache. */
const reply = async (id: string, n: number, inFlight = 0) => {
  const c = cacheOf(id)
  c.inFlight = inFlight
  await act(async () => { publishView(c, `uir:${id}:${++rev}:pending`, nextStamp(c), ready(rev, n)) })
}
const heading = (n: number) => screen.queryByText(`Pending (${n})`)

beforeEach(() => {
  sheets.caches.clear(); rev = 10
  nav.refresh.mockReset(); nav.replace.mockReset(); nav.push.mockReset(); nav.search = ''
  getIds.mockReset(); fetchCounts.mockReset()
  fetchCounts.mockResolvedValue({ ok: true, data: {} })
  Object.values(toast).forEach((f) => f.mockReset())
  stubPing()
  __resetUrlParamsOptimistic()
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
})

const P = [uir('p1'), uir('p2')]
const rowBox = (ref: string) => screen.getByLabelText(`Select UIR ${ref}`) as HTMLInputElement

describe('AI suggestions chip — wiring', () => {
  it('aiReviewHint false ⇒ no chip', () => {
    mount(P, { hint: false })
    expect(screen.queryByRole('button', { name: 'AI suggestions' })).toBeNull()
  })
  // MUTATION: render the chip without the aiReviewHint gate -> red.
  it('aiReviewHint true ⇒ a chip beside the Pending heading, no number on it', () => {
    mount(P)
    const chip = screen.getByRole('button', { name: 'AI suggestions' })
    expect(chip.getAttribute('aria-pressed')).toBe('false')
    expect(chip.textContent).toBe('AI suggestions')
  })
  // MUTATION: write the param shallow, or keep p_pending -> red.
  it('click writes ai=1 by navigation and drops p_pending', () => {
    nav.search = 'p_pending=3&size=10'
    mount(P)
    fireEvent.click(screen.getByRole('button', { name: 'AI suggestions' }))
    expect(nav.replace).toHaveBeenCalledTimes(1)
    const href = String(nav.replace.mock.calls[0][0])
    expect(href).toContain('ai=1')
    expect(href).toContain('size=10')
    expect(href).not.toContain('p_pending')
  })
  it('active ⇒ aria-pressed and a click removes ai (and p_pending)', () => {
    nav.search = 'ai=1&p_pending=2'
    mount(P, { aiFilter: true })
    const chip = screen.getByRole('button', { name: 'AI suggestions' })
    expect(chip.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(chip)
    const href = String(nav.replace.mock.calls[0][0])
    expect(href).not.toContain('ai=')
    expect(href).not.toContain('p_pending')
  })
  // MUTATION: leave 'ai' out of clearFilters' key list -> red.
  it('Clear filters removes ai too (it is a filter)', () => {
    nav.search = 'ai=1&store=s1'
    mount(P, { aiFilter: true })
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    const href = String(nav.replace.mock.calls[0][0])
    expect(href).not.toContain('ai=')
    expect(href).not.toContain('store=')
  })
  it('aiFilterUnavailable ⇒ exactly one muted line, and the list stays unfiltered', () => {
    nav.search = 'ai=1'
    mount(P, { aiFilter: true, aiFilterUnavailable: true })
    expect(screen.getAllByText('AI filter is unavailable right now — showing all pending UIRs.')).toHaveLength(1)
    expect(screen.queryByText('No pending UIRs with unreviewed AI suggestions.')).toBeNull()
    expect(rowBox('P1')).toBeTruthy()
  })
  it('active and empty ⇒ the filtered empty text; inactive and empty ⇒ the usual one', () => {
    const { land } = mount([], { aiFilter: true })
    expect(screen.getByText('No pending UIRs with unreviewed AI suggestions.')).toBeTruthy()
    land([], { aiFilter: false })
    expect(screen.queryByText('No pending UIRs with unreviewed AI suggestions.')).toBeNull()
    expect(screen.getAllByText('No entries.').length).toBeGreaterThan(0)
  })
})

describe('AI suggestions filter — "Select all N matching"', () => {
  const selectAllMatching = async () => {
    fireEvent.click(screen.getByLabelText('Select all Pending on this page'))
    const bar = await screen.findByText('Select all 5 matching')
    await act(async () => { fireEvent.click(bar) })
  }
  // MUTATION: drop `ai:` from the getUirSectionIds filters -> red.
  it('passes ai: true to the matching-ids action while the filter is effective', async () => {
    getIds.mockResolvedValue({ ids: ['p1', 'p2', 'p9'], capped: false, total: 3 })
    mount(P, { aiFilter: true, total: 5 })
    await selectAllMatching()
    expect(getIds.mock.calls[0][1]).toMatchObject({ ai: true })
  })
  it('passes ai: false when the filter is unavailable (the list is unfiltered)', async () => {
    getIds.mockResolvedValue({ ids: ['p1', 'p2', 'p9'], capped: false, total: 3 })
    mount(P, { aiFilter: true, aiFilterUnavailable: true, total: 5 })
    await selectAllMatching()
    expect(getIds.mock.calls[0][1]).toMatchObject({ ai: false })
  })
  // MUTATION: ignore `error` and call sel.setAll(ids) anyway -> red.
  it('a filter failure shows the error toast and selects nothing', async () => {
    getIds.mockResolvedValue({ ids: [], capped: false, total: 0, error: "Couldn't load the AI suggestions filter. Try again." })
    mount(P, { aiFilter: true, total: 5 })
    await selectAllMatching()
    expect(toast.error).toHaveBeenCalledWith("Couldn't load the AI suggestions filter. Try again.")
    // nothing was added beyond what the user had: the two page rows, not five
    expect(screen.getByText(/^2\s*selected$/)).toBeTruthy()
    expect(screen.queryByText(/^5\s*selected$/)).toBeNull()
  })
})

describe('AI suggestions filter — membership while active (Codex P2 5 / R2 #3 / Fable)', () => {
  const active: Opts = { aiFilter: true }

  // MUTATION: drop the selection pruning (feed useRowSelection the raw pending ids) -> R stays selected -> red.
  it('(i) applying the last suggestion removes the row from list, selection and total, with exactly one refresh', async () => {
    mount(P, active)
    fireEvent.click(rowBox('P1'))
    expect(rowBox('P1').checked).toBe(true)
    expect(heading(2)).toBeTruthy()
    await reply('p1', 0)
    expect(screen.queryByLabelText('Select UIR P1')).toBeNull()
    expect(screen.getByLabelText('Select UIR P2')).toBeTruthy()
    expect(heading(1)).toBeTruthy()
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
    // the bulk bar can no longer act on the vanished row
    expect(screen.queryByText(/^\d+\s*selected$/)).toBeNull()
  })
  it('(ii) rejecting the last suggestion does the same', async () => {
    mount(P, active)
    fireEvent.click(rowBox('P2'))
    await reply('p2', 0)
    expect(screen.queryByLabelText('Select UIR P2')).toBeNull()
    expect(heading(1)).toBeTruthy()
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
  })
  // MUTATION: ignore `settled` (treat every n === 0 push as a resolution) -> the in-flight reply already drops the row -> red.
  it('(iii) a reply landing after the sheet closed (decision in flight, then settled) drops the row once', async () => {
    mount(P, active)
    await reply('p1', 0, 1)                                  // the reply is in, but the decision still counts as in flight
    expect(screen.getByLabelText('Select UIR P1')).toBeTruthy()
    expect(nav.refresh).not.toHaveBeenCalled()
    cacheOf('p1').inFlight = 0
    await act(async () => { notifyReviews(cacheOf('p1')) })  // settled
    expect(screen.queryByLabelText('Select UIR P1')).toBeNull()
    expect(heading(1)).toBeTruthy()
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
  })
  it('(iv) 2 → 1 suggestions keeps the row and starts no refresh', async () => {
    mount(P, active)
    await reply('p1', 1)
    expect(screen.getByLabelText('Select UIR P1')).toBeTruthy()
    expect(heading(2)).toBeTruthy()
    expect(nav.refresh).not.toHaveBeenCalled()
  })
  // MUTATION: drop the `active` gate in the membership hook -> the row vanishes / refresh fires -> red.
  it('(v) filter inactive ⇒ the row stays and no refresh starts', async () => {
    mount(P, { aiFilter: false })
    await reply('p1', 0)
    expect(screen.getByLabelText('Select UIR P1')).toBeTruthy()
    expect(heading(2)).toBeTruthy()
    expect(nav.refresh).not.toHaveBeenCalled()
  })
  // MUTATION: start the refresh synchronously per push (no microtask coalescing) -> two refreshes -> red.
  it('(vi) two rows resolved in the same tick share ONE refresh', async () => {
    const { land } = mount([...P, uir('p3')], active)
    const a = cacheOf('p1'), b = cacheOf('p2')
    await act(async () => {
      publishView(a, 'uir:p1:20:pending', nextStamp(a), ready(20, 0))
      publishView(b, 'uir:p2:21:pending', nextStamp(b), ready(21, 0))
    })
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
    expect(heading(1)).toBeTruthy()
    land([uir('p3')])                                        // the one refresh covered both: no trailing refresh follows
    await settleProbes()
    expect(nav.refresh).toHaveBeenCalledTimes(1)
  })
  it('(vii) once the refresh delivers new props the removal is retired, and a row that regained a suggestion reappears', async () => {
    const { land } = mount(P, active)
    await reply('p1', 0)
    expect(screen.queryByLabelText('Select UIR P1')).toBeNull()
    land([uir('p1'), uir('p2')])                             // fresh props: the server list contains p1 again (new suggestion)
    expect(screen.getByLabelText('Select UIR P1')).toBeTruthy()
    expect(heading(2)).toBeTruthy()
    await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
  })
  // MUTATION: ignore `source` (treat a denied push as a resolution) -> the row vanishes and a refresh starts -> red.
  it('denial push leaves membership unchanged (switch flipped Off mid-session): no hide, no refresh, selection kept', async () => {
    mount(P, active)
    fireEvent.click(rowBox('P1'))
    const c = cacheOf('p1')
    await act(async () => { publishView(c, 'uir:p1:30:pending', nextStamp(c), { status: 'hidden' } as never) })
    expect(rowBox('P1').checked).toBe(true)
    expect(heading(2)).toBeTruthy()
    expect(nav.refresh).not.toHaveBeenCalled()
  })

  describe('staggered settlements with a HELD refresh', () => {
    // MUTATION: reset `gone` wholesale on new props -> B reappears while the trailing refresh is pending -> red;
    //           no trailing refresh -> the refresh count / final state assertions -> red.
    it('A settles → refresh R starts; B settles while R is held; R returns still containing B ⇒ B stays hidden, ONE trailing refresh, then empty', async () => {
      const { land } = mount([uir('p1'), uir('p2'), uir('p3')], active)
      await reply('p1', 0)                                   // A: starts refresh R (held: the spy never returns by itself)
      await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(1))
      fireEvent.click(rowBox('P3'))
      await reply('p2', 0)                                   // B settles while R is in flight
      await settleProbes()
      expect(nav.refresh).toHaveBeenCalledTimes(1)           // not a second one yet
      expect(heading(1)).toBeTruthy()
      // R lands: the server list (read before B's decision) lacks A but still holds B
      land([uir('p2'), uir('p3')])
      expect(screen.queryByLabelText('Select UIR P2')).toBeNull()   // B stays hidden
      expect(screen.getByLabelText('Select UIR P3')).toBeTruthy()
      expect(heading(1)).toBeTruthy()                        // total still excludes B (server total 2 − 1 hidden)
      await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(2))           // exactly ONE trailing refresh
      // the trailing refresh lands without B: nothing left to hide
      land([uir('p3')])
      expect(screen.getByLabelText('Select UIR P3')).toBeTruthy()
      expect(heading(1)).toBeTruthy()
      await settleProbes()
      expect(nav.refresh).toHaveBeenCalledTimes(2)
    })
    it('B is not selectable while hidden: "select all on page" covers only the visible rows', async () => {
      const { land } = mount([uir('p1'), uir('p2'), uir('p3')], active)
      await reply('p1', 0)
      await reply('p2', 0)
      land([uir('p2'), uir('p3')])                           // R lands with B still present
      fireEvent.click(screen.getByLabelText('Select all Pending on this page'))
      expect(rowBox('P3').checked).toBe(true)
      expect(screen.queryByLabelText('Select UIR P2')).toBeNull()
    })
    it('a lingering bridge after the row/view unmounted delivers its late settle during a held refresh ⇒ hidden, one trailing refresh', async () => {
      const { land } = mount([uir('p1'), uir('p2'), uir('p3')], active)
      await reply('p1', 0)                                   // R held
      const c = cacheOf('p2')
      c.inFlight = 1                                         // p2 has a decision in flight …
      await act(async () => { publishView(c, 'uir:p2:40:pending', nextStamp(c), ready(40, 1)) })
      land([uir('p2'), uir('p3')])                           // … R lands (p2 still has one suggestion) …
      await act(async () => { publishView(c, 'uir:p2:41:pending', nextStamp(c), ready(41, 0)) })   // … the late reply settles it to 0
      c.inFlight = 0
      await act(async () => { notifyReviews(c) })
      expect(screen.queryByLabelText('Select UIR P2')).toBeNull()
      await waitFor(() => expect(nav.refresh).toHaveBeenCalledTimes(2))
      land([uir('p3')])
      expect(screen.getByLabelText('Select UIR P3')).toBeTruthy()
    })
  })
})

describe('chip counts are unaffected (the membership path adds to, never replaces, the existing publish)', () => {
  it('a denial still zeroes the row chip', async () => {
    fetchCounts.mockResolvedValue({ ok: true, data: { p1: 2 } })
    mount(P, { aiFilter: true })
    await act(async () => { await Promise.resolve() })
    const c = cacheOf('p1')
    await act(async () => { publishView(c, 'uir:p1:50:pending', nextStamp(c), { status: 'hidden' } as never) })
    expect(within(document.body).queryByText('2 AI suggestions')).toBeNull()
  })
})
