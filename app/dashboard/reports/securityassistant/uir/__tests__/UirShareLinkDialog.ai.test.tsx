// app/dashboard/reports/securityassistant/uir/__tests__/UirShareLinkDialog.ai.test.tsx
// 3d-1 Task 8 (U9): the share dialog tells a reviewer how many AI grammar suggestions on this UIR are still undecided. It is
// information only — the lookup goes through the read-only counts route and may never change what the dialog lets you do.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, act, waitFor } from '@testing-library/react'

const fetchCounts = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/grammar-fetch', () => ({ fetchGrammarPendingCounts: (...a: unknown[]) => fetchCounts(...a), fetchGrammarReview: vi.fn() }))
const getActive = vi.hoisted(() => vi.fn())
vi.mock('../share-actions', () => ({
  getActiveUirShareLink: getActive, generateUirShareLink: vi.fn(), revokeUirShareLink: vi.fn(), emailUirShareLink: vi.fn(), extendUirShareLink: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-06' }))

import { UirShareLinkDialog } from '../UirShareLinkDialog'

const LINK = { token: 'tok', url: 'https://example.test/share/tok', expires_at: '2026-12-01T00:00:00Z', last_seen_at: null }
const hang = (_k: string, _ids: string[], signal?: AbortSignal) =>
  new Promise((_res, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted'))))

function Dlg({ hint = true, canEdit = true, open = true, status = 'pending' }: { hint?: boolean; canEdit?: boolean; open?: boolean; status?: string | null }) {
  return <UirShareLinkDialog uirId="u1" open={open} onOpenChange={() => {}} canEdit={canEdit} aiReviewHint={hint} reviewStatus={status} />
}
const line = () => screen.queryByTestId('share-ai-pending')
/** Every control the dialog offers, with its disabled state: the thing a grammar lookup must never change. */
const controls = () => Array.from(document.querySelectorAll('[role="dialog"] button, [role="dialog"] input, [role="dialog"] select'))
  .map((el) => `${el.tagName}|${el.getAttribute('type') ?? ''}|${el.getAttribute('aria-label') ?? el.textContent ?? ''}|${(el as HTMLButtonElement).disabled}`)

beforeEach(() => {
  fetchCounts.mockReset()
  fetchCounts.mockResolvedValue({ ok: true, data: { u1: 2 } })
  getActive.mockReset()
  getActive.mockResolvedValue({ ok: true, data: null })
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('UirShareLinkDialog — pending AI suggestions line (U9)', () => {
  // MUTATION: drop the `n !== null` gate and always render the line -> the "no line" cases are red.
  it('hint on + 2 undecided ⇒ the plural line, a status region, under the header; no paid route involved', async () => {
    render(<Dlg />)
    const p = await screen.findByTestId('share-ai-pending')
    expect(p.textContent).toBe("2 AI grammar suggestions on this UIR haven't been reviewed yet. You can still share the link.")
    expect(p.getAttribute('role')).toBe('status')
    expect(fetchCounts).toHaveBeenCalledTimes(1)
    expect(fetchCounts).toHaveBeenCalledWith('uir', ['u1'], expect.anything())
  })
  it('exactly one undecided ⇒ singular wording', async () => {
    fetchCounts.mockResolvedValue({ ok: true, data: { u1: 1 } })
    render(<Dlg />)
    expect((await screen.findByTestId('share-ai-pending')).textContent).toBe("1 AI grammar suggestion on this UIR hasn't been reviewed yet. You can still share the link.")
  })
  it.each([
    ['count 0', () => fetchCounts.mockResolvedValue({ ok: true, data: {} })],
    ['a refusal', () => fetchCounts.mockResolvedValue({ ok: false, error: 'denied' })],
    ['a rejected call', () => fetchCounts.mockRejectedValue(new Error('net'))],
  ])('%s ⇒ no line', async (_n, arrange) => {
    arrange()
    render(<Dlg />)
    await waitFor(() => expect(fetchCounts).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(line()).toBeNull()
  })
  it('a lookup that hangs past the 4 s timeout ⇒ no line', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    fetchCounts.mockImplementation(hang)
    render(<Dlg />)
    await act(async () => { await vi.advanceTimersByTimeAsync(4100) })
    expect(line()).toBeNull()
  })
  // MUTATION: drop `canEdit` from the hook's enabled argument -> a request is made for a view-only user -> red.
  it('canEdit=false ⇒ no line and NO counts request', async () => {
    render(<Dlg canEdit={false} />)
    await act(async () => { await Promise.resolve() })
    expect(line()).toBeNull()
    expect(fetchCounts).not.toHaveBeenCalled()
  })
  // MUTATION: drop `aiReviewHint` from the enabled argument -> a request is made with the switch off -> red.
  it('hint off ⇒ no line and no request', async () => {
    render(<Dlg hint={false} />)
    await act(async () => { await Promise.resolve() })
    expect(line()).toBeNull()
    expect(fetchCounts).not.toHaveBeenCalled()
  })
  // MUTATION: drop `reviewStatus === 'pending'` from the enabled argument -> every non-pending status makes a counts call -> red.
  it.each(['approved', 'for_revision', 'rejected', null])('a %s UIR ⇒ ZERO counts calls and no line (only a pending UIR can carry suggestions)', async (status) => {
    render(<Dlg status={status} />)
    await act(async () => { await Promise.resolve() })
    await act(async () => { await Promise.resolve() })
    expect(fetchCounts).not.toHaveBeenCalled()
    expect(line()).toBeNull()
  })
  it('the pending control still makes exactly one counts call and shows the line', async () => {
    render(<Dlg status="pending" />)
    expect(await screen.findByTestId('share-ai-pending')).toBeTruthy()
    expect(fetchCounts).toHaveBeenCalledTimes(1)
  })
  // MUTATION: drop `open` from the enabled argument -> a request is made for a closed dialog -> red.
  it('dialog closed ⇒ no line and no request', async () => {
    render(<Dlg open={false} />)
    await act(async () => { await Promise.resolve() })
    expect(line()).toBeNull()
    expect(fetchCounts).not.toHaveBeenCalled()
  })
})

describe('UirShareLinkDialog — the grammar lookup never changes what the dialog offers', () => {
  // The SAME dialog rendered with the feature absent (hint off ⇒ no lookup at all) is the baseline. With the lookup pending,
  // resolved with a count, rejected and timed out, the set of controls and each one's disabled state is identical.
  // MUTATION: make any control depend on the lookup (e.g. `disabled={pending || !active.settled || n !== null}` on Create/Copy) -> red.
  const states: [string, () => void][] = [
    ['pending', () => fetchCounts.mockImplementation(hang)],
    ['resolved with a count', () => fetchCounts.mockResolvedValue({ ok: true, data: { u1: 3 } })],
    ['rejected', () => fetchCounts.mockRejectedValue(new Error('net'))],
    ['timed out', () => fetchCounts.mockImplementation(hang)],
  ]
  describe.each([
    ['no existing link (create form)', null],
    ['an existing link', LINK],
  ])('%s', (_label, link) => {
    it.each(states)('lookup %s ⇒ identical controls to the dialog without the feature', async (state, arrange) => {
      getActive.mockResolvedValue({ ok: true, data: link })
      // baseline: hint off
      const base = render(<Dlg hint={false} />)
      await waitFor(() => expect(screen.queryByText(/Checking for an existing link/)).toBeNull())
      const baseline = controls()
      expect(baseline.length).toBeGreaterThan(0)
      base.unmount()
      cleanup()

      if (state === 'timed out') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      arrange()
      render(<Dlg hint />)
      if (state === 'timed out') {
        await act(async () => { await vi.advanceTimersByTimeAsync(4100) })   // fake timers: waitFor would never tick
        expect(fetchCounts.mock.calls[0][2].aborted).toBe(true)
        expect(screen.queryByText(/Checking for an existing link/)).toBeNull()
      } else {
        await waitFor(() => expect(fetchCounts).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(screen.queryByText(/Checking for an existing link/)).toBeNull())
      }
      if (state === 'resolved with a count') await screen.findByTestId('share-ai-pending')
      expect(controls()).toEqual(baseline)
    })
  })
})
