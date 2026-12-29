// app/dashboard/reports/securityassistant/uir/__tests__/UirViewSheet.ai.test.tsx
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

const getGrammarReview = vi.hoisted(() => vi.fn())
const fetchMock = vi.hoisted(() => vi.fn())
const applyGrammar = vi.hoisted(() => vi.fn())
const rejectGrammar = vi.hoisted(() => vi.fn())
const getGrammarHistory = vi.hoisted(() => vi.fn())
const copy = vi.hoisted(() => ({ getUir: null as null | (() => Promise<Record<string, unknown>>) }))
let rowResult: { data: Record<string, unknown> | null; error: null | { message: string } } | Promise<never>

vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({ applyGrammar, rejectGrammar, getGrammarHistory }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => { const c: Record<string, unknown> = {}; for (const m of ['select', 'eq', 'is']) c[m] = () => c; c.maybeSingle = async () => rowResult; return c },
    storage: { from: () => ({ getPublicUrl: (p: string) => ({ data: { publicUrl: p } }) }) },
  }),
}))
vi.mock('@/lib/uir/use-uir-copy', () => ({
  useUirCopy: (o: { getUir: () => Promise<Record<string, unknown>> }) => { copy.getUir = o.getUir; return { copyText: vi.fn(), copyEmail: vi.fn(), copyLink: vi.fn(), busy: false } },
}))
vi.mock('../UirShareLinkDialog', () => ({ UirShareLinkDialog: () => null }))
vi.mock('../UirLiveLinkChip', () => ({ UirLiveLinkChip: () => null }))
vi.mock('@/components/PhotoLightbox', () => ({
  default: ({ src, children }: { src: string; children: React.ReactNode }) => <a data-testid="lightbox" href={src}>{children}</a>,
}))

import UirViewSheet, { NARRATIVE } from '../UirViewSheet'
import { UIR_NARRATIVE_FIELDS } from '@/lib/reports/narrative-fields'
import { ReportTextProvider, useReportText } from '@/components/reports/ai-grammar/ReportTextProvider'
import UirRowCountBridge from '@/components/reports/ai-grammar/UirRowCountBridge'

const K1 = '11111111-1111-4111-8111-111111111111'
const ROW = {
  id: 'u1', uir_ref: 'UIR-1', incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z', risk_category: 'blue', incident_type: 'theft',
  who_text: 'Guard A', what_text: 'guard seen sleep', when_text: null, where_text: 'Gate', why_text: null, how_text: null, actions_taken: null,
  agency_notified: false, guard_controllable: null, photo_urls: [], email_recipients: null, latitude: null, longitude: null, narrative_rev: 3,
}
const READY = {
  status: 'ready', rev: 3, current: { what_text: 'guard seen sleep' }, checkedFields: 1, uncheckedFields: 0, paused: false,
  items: [{ checkId: K1, field: 'what_text', label: 'WHAT', original: 'guard seen sleep', suggested: 'The guard was seen sleeping.', categories: ['grammar'], writerKept: false, driftFlags: [], missingNumbers: [], missingNames: [] }],
}
const triggerRow = (status = 'pending') => ({
  id: 'u1', uir_ref: 'UIR-1', guard_name: 'Guard A', detachment_name: 'Det', store_name: 'Store', review_status: status,
  reviewer_name: null, reviewed_at: null, approved_by_name: null, approved_at: null, rejected_by_name: null, rejected_at: null, rejection_reason: null, reviewer_notes: null,
})
const reviewPosts = () => fetchMock.mock.calls.filter((c) => c[0] === '/api/ai-grammar/review').length

const publish = vi.fn()
function Host({ open = true, status = 'pending', hint = true, provider = true, canEdit = true }: { open?: boolean; status?: string; hint?: boolean; provider?: boolean; canEdit?: boolean }) {
  const sheet = <UirViewSheet row={triggerRow(status)} open={open} onOpenChange={() => {}} canEdit={canEdit} aiReviewHint={hint} />
  // The queue's per-row shape: the bridge sits NEXT TO the sheet (not inside its Radix content), so it outlives a close.
  return provider ? <ReportTextProvider initialRev={-1} initialValues={{}}><UirRowCountBridge id="u1" publish={publish} />{sheet}</ReportTextProvider> : sheet
}

beforeEach(() => {
  vi.clearAllMocks()
  rowResult = { data: ROW, error: null }
  getGrammarReview.mockResolvedValue(READY)
  fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
    const { kind, id } = JSON.parse(init.body)
    return new Response(JSON.stringify(await getGrammarReview(kind, id)), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
})

describe('UirViewSheet — narrative lookup is computed once (3d-1, D)', () => {
  // MUTATION: inline the field list again (remove the module-level export) -> red.
  it('NARRATIVE is a module-level constant: the shared field list itself, not a per-render copy', () => {
    expect(NARRATIVE).toBe(UIR_NARRATIVE_FIELDS)
  })
  it('the Actions row shows the narrative once and a re-render with the same props is identical', async () => {
    rowResult = { data: { ...ROW, actions_taken: 'Called the supervisor.' }, error: null }
    const { rerender } = render(<Host />)
    await screen.findByText('Called the supervisor.')
    await screen.findByText(/AI grammar check/)
    expect(screen.getAllByText('Called the supervisor.')).toHaveLength(1)
    const before = screen.getByRole('dialog').textContent
    rerender(<Host />)
    expect(screen.getByRole('dialog').textContent).toBe(before)
  })
})

describe('UirViewSheet — AI panel', () => {
  it('mounts the panel above 5W + H once the row is loaded, with ONE review request', async () => {
    render(<Host />)
    expect(await screen.findByText(/AI grammar check · 1 of 1 fields have suggestions/)).toBeTruthy()
    expect(reviewPosts()).toBe(1)
    const panel = document.querySelector('[data-ai-grammar-panel]')!
    const fiveWH = screen.getByText('5W + H')
    expect(panel.compareDocumentPosition(fiveWH) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
  it('with the first reply still in flight there is exactly ONE request (a panel keyed to the placeholder rev −1 would add a second one when the real rev lands)', async () => {
    let release!: (v: unknown) => void
    getGrammarReview.mockImplementation(() => new Promise((r) => { release = r }))
    render(<Host />)
    await screen.findByText('5W + H')
    await act(async () => { await Promise.resolve() })
    expect(reviewPosts()).toBe(1)
    await act(async () => { release(READY) })
    await screen.findByText(/AI grammar check/)
    expect(reviewPosts()).toBe(1)
  })
  it('close → re-open reuses the row provider: still ONE request', async () => {
    const { rerender } = render(<Host open />)
    await screen.findByText(/AI grammar check/)
    rerender(<Host open={false} />)
    await waitFor(() => expect(document.querySelector('[data-ai-grammar-panel]')).toBeNull())
    rerender(<Host open />)
    await screen.findByText(/AI grammar check/)
    expect(reviewPosts()).toBe(1)
  })
  it("the panel's count reaches the queue through the bridge: published on load and after every decision", async () => {
    applyGrammar.mockResolvedValue({ ok: true, data: { receipt: { newRev: 4, appliedAt: 'x' }, view: { ...READY, rev: 4, current: { what_text: 'The guard was seen sleeping.' }, items: [] } } })
    render(<Host />)
    await waitFor(() => expect(publish).toHaveBeenLastCalledWith('u1', 1, true, 'ready'))
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(publish).toHaveBeenLastCalledWith('u1', 0, true, 'ready'))
  })
  it('a decision that completes AFTER the sheet was closed still updates the queue count (Codex review 1, finding 4)', async () => {
    let release!: (v: unknown) => void
    applyGrammar.mockImplementation(() => new Promise((r) => { release = r }))
    const { rerender } = render(<Host open />)
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    rerender(<Host open={false} />)
    await waitFor(() => expect(document.querySelector('[data-ai-grammar-panel]')).toBeNull())
    publish.mockClear()
    await act(async () => { release({ ok: true, data: { receipt: { newRev: 4, appliedAt: 'x' }, view: { ...READY, rev: 4, current: { what_text: 'The guard was seen sleeping.' }, items: [] } } }) })
    expect(publish).toHaveBeenLastCalledWith('u1', 0, true, 'ready')
  })
  it.each([
    ['not pending', { status: 'approved' }],
    ['hint off', { hint: false }],
    ['view-only admin (canEdit false)', { canEdit: false }],
  ])('%s ⇒ no panel and NO request', async (_n, props) => {
    render(<Host {...props} />)
    await screen.findByText('5W + H')
    expect(document.querySelector('[data-ai-grammar-panel]')).toBeNull()
    expect(reviewPosts()).toBe(0)
  })
  it('tolerates a missing provider: renders the row, no panel, no request, no crash', async () => {
    render(<Host provider={false} />)
    expect(await screen.findByText('guard seen sleep')).toBeTruthy()
    expect(reviewPosts()).toBe(0)
  })
  it('an applied suggestion shows in 5W + H AND in the Copy payload without a reload', async () => {
    applyGrammar.mockResolvedValue({ ok: true, data: { receipt: { newRev: 4, appliedAt: '2026-10-08T00:00:00Z' }, view: { ...READY, rev: 4, current: { what_text: 'The guard was seen sleeping.' }, items: [] } } })
    render(<Host />)
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    expect(await screen.findAllByText('The guard was seen sleeping.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByText('guard seen sleep')).toBeNull())
    expect((await copy.getUir!()).what_text).toBe('The guard was seen sleeping.')
  })
  it('CRLF narrative: the sheet shows the text and the panel still mounts', async () => {
    rowResult = { data: { ...ROW, what_text: 'Line one\r\nline two' }, error: null }
    render(<Host />)
    expect(await screen.findByText(/AI grammar check/)).toBeTruthy()
    expect(document.body.textContent).toContain('Line one')
  })
})

// U10 in the compact (queue sheet) host. Server side: lib/ai-grammar/__tests__/review.paused.test.ts.
describe('UirViewSheet — Check again while the AI panel is paused (U10)', () => {
  // MUTATION: leave `!view.paused` in AiGrammarPanel's canRecheck -> no button in the sheet either -> red.
  it('a paused panel in the sheet offers Check again; still paused says so and never claims clean', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, items: [], paused: true, uncheckedFields: 1 })
    render(<Host />)
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    expect(await screen.findByText('Checked just now — still paused (monthly AI budget reached).')).toBeTruthy()
    expect(reviewPosts()).toBe(2)
    expect(document.body.textContent).not.toMatch(/no corrections needed/)
  })
})

// Real renders: the visible Actions / 5W+H text must follow the shared provider. Drift guards for `narrativeText` /
// `actionsText` (3d-2; the 3d-1 tests only re-rendered with identical props, which any caching passes).
describe('UirViewSheet — the visible narrative follows the provider (recompute + no drift)', () => {
  type Update = (values: Record<string, string>, rev: number) => void
  const push: { current: Update | null } = { current: null }
  function Pusher() {
    const t = useReportText()
    push.current = t ? (v, rev) => t.applyServerUpdate(v, rev) : null
    return null
  }
  const mountWithPusher = () => render(
    <ReportTextProvider initialRev={-1} initialValues={{}}>
      <Pusher />
      <UirViewSheet row={triggerRow('approved')} open onOpenChange={() => {}} canEdit={false} aiReviewHint={false} />
    </ReportTextProvider>,
  )

  // MUTATION (performed once, reverted): freeze the lookup on the loaded row — `const actionsText = useMemo(() => ..., [data])`
  // — or make narrativeText read `n[key]` instead of `text.values[key]` -> the "later provider update" assertions go red.
  it('Actions and WHAT recompute on every provider text change; the old text never lingers', async () => {
    rowResult = { data: { ...ROW, actions_taken: 'Called the supervisor.' }, error: null }
    mountWithPusher()
    await screen.findByText('Called the supervisor.')

    await act(async () => { push.current!({ actions_taken: 'The supervisor was called.', what_text: 'The guard was seen sleeping.' }, 4) })
    expect(await screen.findByText('The supervisor was called.')).toBeTruthy()
    expect(screen.getByText('The guard was seen sleeping.')).toBeTruthy()
    expect(screen.queryByText('Called the supervisor.')).toBeNull()
    expect(screen.queryByText('guard seen sleep')).toBeNull()

    await act(async () => { push.current!({ actions_taken: 'Supervisor and agency were called.' }, 5) })
    expect(await screen.findByText('Supervisor and agency were called.')).toBeTruthy()
    expect(screen.queryByText('The supervisor was called.')).toBeNull()
    // untouched field keeps the previous provider value
    expect(screen.getByText('The guard was seen sleeping.')).toBeTruthy()
  })

  // MUTATION (performed once, reverted): compute actionsText from the loaded row (`data.actions_taken`) -> red.
  it('Actions text and the Copy payload agree with the provider after an update (no drift)', async () => {
    rowResult = { data: { ...ROW, actions_taken: 'Called the supervisor.' }, error: null }
    mountWithPusher()
    await screen.findByText('Called the supervisor.')
    await act(async () => { push.current!({ actions_taken: 'Reported to the client.' }, 4) })
    const shown = (await screen.findByText('Reported to the client.')).textContent
    expect(shown).toBe((await copy.getUir!()).actions_taken)
  })

  it('an update with an older rev is ignored: the visible text keeps the newer provider value', async () => {
    rowResult = { data: { ...ROW, actions_taken: 'Called the supervisor.' }, error: null }
    mountWithPusher()
    await screen.findByText('Called the supervisor.')
    await act(async () => { push.current!({ actions_taken: 'Newer text.' }, 6) })
    await screen.findByText('Newer text.')
    await act(async () => { push.current!({ actions_taken: 'Stale text.' }, 5) })
    expect(screen.getByText('Newer text.')).toBeTruthy()
    expect(screen.queryByText('Stale text.')).toBeNull()
  })

  it('with the AI panel: an applied suggestion on Actions replaces the Actions row text', async () => {
    rowResult = { data: { ...ROW, actions_taken: 'Called the supervisor.' }, error: null }
    getGrammarReview.mockResolvedValue({
      ...READY, current: { actions_taken: 'Called the supervisor.' },
      items: [{ ...READY.items[0], field: 'actions_taken', label: 'ACTIONS', original: 'Called the supervisor.', suggested: 'The supervisor was called.' }],
    })
    applyGrammar.mockResolvedValue({ ok: true, data: { receipt: { newRev: 4, appliedAt: 'x' }, view: { ...READY, rev: 4, current: { actions_taken: 'The supervisor was called.' }, items: [] } } })
    render(<Host />)
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(screen.queryByText('Called the supervisor.')).toBeNull())
    expect(screen.getAllByText('The supervisor was called.').length).toBeGreaterThan(0)
    expect((await copy.getUir!()).actions_taken).toBe('The supervisor was called.')
  })
})

describe('UirViewSheet — a stored app link that names another host', () => {
  // Catches: the thumbnail or the full view loading whatever host is stored in the row instead of this app's own route.
  it('shows the relative local route in both the thumbnail and the full view', async () => {
    rowResult = { data: { ...ROW, photo_urls: ['https://other.example.test/media/photos/uir/x/a.jpg'] }, error: null }
    render(<Host />)
    expect(await screen.findByRole('img', { name: 'Photo 1' })).toHaveAttribute('src', '/media/photos/uir/x/a.jpg')
    expect(screen.getByTestId('lightbox')).toHaveAttribute('href', '/media/photos/uir/x/a.jpg')
  })
})
