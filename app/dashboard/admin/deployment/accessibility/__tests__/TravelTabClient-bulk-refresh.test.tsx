import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { dialog, dialogBtn, clickWhenEnabled } from '@/__tests__/helpers/confirm-dialog'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { TRAVEL_TAXONOMY } from '@/lib/accessibility/config'

// askToReconfirm no longer revalidatePath()s, so TravelTabClient's bulk "Ask selected to re-confirm" owns the repaint: one router.refresh() when the
// call succeeds, none when it was refused, and a rejected call comes back as an error on the bar (never a rejection into it). A rejection needs no
// refresh: the action only writes notifications, which the Travel tab never reads. The bar asks first (page-owned confirm); Cancel runs nothing.

const refresh = vi.fn()
const askToReconfirm = vi.fn()
const push = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push, replace: push }),
  usePathname: () => '/dashboard/admin/deployment/accessibility',
  // A grade filter is already on, as in the detachment test below.
  useSearchParams: () => new URLSearchParams('tab=travel&grade=D'),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() } }))
vi.mock('../travel-actions', () => ({
  acceptComputedGrade: vi.fn(),
  askToReconfirm: (...a: unknown[]) => askToReconfirm(...a),
  geocodeTravelRow: vi.fn(),
  geocodeUngraded: vi.fn(),
  recomputeTravelRoute: vi.fn(),
}))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => null }))
vi.mock('../TravelStatsBlock', () => ({ default: () => null }))
// The real picker loads detachments; this one just reports a pick.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange: (d: { id: string } | null) => void }) => <button onClick={() => onChange({ id: 'd1' })}>Pick detachment</button>,
}))

import TravelTabClient from '../TravelTabClient'
import { travelRow } from './travel-fixtures'

const ROWS = [
  travelRow({ id: 'e1', guardName: 'A', guardCode: 'G-1', accountIds: ['u1', 'u2'] }),
  travelRow({ id: 'e2', guardName: 'B', guardCode: 'G-2', accountIds: ['u3'] }),
  travelRow({ id: 'e3', guardName: 'C', guardCode: 'G-3', accountIds: [] }),
]

function mount(over: Record<string, unknown> = {}) {
  render(
    <TravelTabClient
      {...({
        sections: [{ taxonomy: TRAVEL_TAXONOMY[2], rows: ROWS, totalRows: 3, page: 1, perPage: 25, prevHref: null, nextHref: null }],
        stats: { ungradedCount: 0, addressFixCounts: {} },
        canEdit: true, canViewEmployees: true, q: '', activeGrade: 'D', activeDetachment: null, activeDetachmentName: null,
        activeEmpStatus: null, grandTotal: 3, allVisibleRows: ROWS, trend: {}, sortRaw: null,
        atSiteSince: {}, today: '2026-10-05', ...over,
      } as unknown as Parameters<typeof TravelTabClient>[0])}
    />,
  )
}
/** Select mode on, the named guards ticked. */
function tick(...names: string[]) {
  fireEvent.click(screen.getByRole('button', { name: 'Select' }))
  for (const n of names) fireEvent.click(screen.getAllByRole('checkbox', { name: `Select ${n}` })[0])
}
const bar = () => screen.getByRole('button', { name: 'Ask selected to re-confirm' })
/** Click the bar's button and answer the confirm. */
async function askAndConfirm() {
  fireEvent.click(bar())
  await dialog()
  fireEvent.click(await dialogBtn('Ask to re-confirm'))
}

beforeEach(() => {
  refresh.mockReset(); askToReconfirm.mockReset(); push.mockReset(); __resetUrlParamsOptimistic()
  stubPing() // the repaint goes through useSafeRefresh: the server answers its probe
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('TravelTabClient bulk "Ask selected to re-confirm"', () => {
  it('ok: asks every selected guard\'s accounts, refreshes exactly once', async () => {
    askToReconfirm.mockResolvedValue({ ok: true, applied: 3, message: 'Asked 3 accounts to re-confirm.' })
    mount(); tick('A', 'B'); await askAndConfirm()
    await waitFor(() => expect(askToReconfirm).toHaveBeenCalledTimes(1))
    expect(askToReconfirm).toHaveBeenCalledWith(['u1', 'u2', 'u3'])
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // Failure caught: a reminder to every ticked guard went out with no question asked, and Cancel on the question must send nothing.
  it('asks first: Cancel calls nothing and keeps the selection', async () => {
    mount(); tick('A')
    fireEvent.click(bar())
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    expect(askToReconfirm).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    await clickWhenEnabled(bar) // the bar is usable again, the selection is still there
    await dialog()
  })

  it('refused ({ ok:false }): error shown on the bar, no refresh', async () => {
    askToReconfirm.mockResolvedValue({ ok: false, error: 'Nudges are disabled.' })
    mount(); tick('A'); await askAndConfirm()
    expect(await screen.findByText('Nudges are disabled.')).toBeTruthy()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('no linked accounts among the selection: refused before the question and the action, no refresh', async () => {
    mount(); tick('C')
    fireEvent.click(bar())
    expect(await screen.findByText('None of the selected guards has a linked account.')).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(askToReconfirm).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  // Failure caught: "Ask 2 guards to re-confirm?" over a request that reaches one (a ticked guard with no linked account is dropped).
  it('the question counts only the guards it reaches, and names the ones left out', async () => {
    askToReconfirm.mockResolvedValue({ ok: true, applied: 2, message: 'Asked 2 accounts to re-confirm.' })
    mount(); tick('A', 'C')
    fireEvent.click(bar())
    const d = await dialog()
    expect(d.textContent).toContain('Ask 1 guard to re-confirm?')
    expect(d.textContent).toContain('C (no linked account)')
    fireEvent.click(await dialogBtn('Ask to re-confirm'))
    await waitFor(() => expect(askToReconfirm).toHaveBeenCalledWith(['u1', 'u2']))
  })

  it('the call REJECTS: a short message on the bar instead of a rejection; no refresh (notifications only)', async () => {
    askToReconfirm.mockRejectedValue(new Error('Failed to find Server Action'))
    mount(); tick('A'); await askAndConfirm()
    expect(await screen.findByText('Re-confirm request failed — check your connection and try again.')).toBeTruthy()
    expect(screen.queryByText(/Server Action/)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// Failure caught: the Travel grades list had no detachment dropdown, so staff who wanted one detachment's guards had to find it in the leaderboard
// below the stats. It reuses the Overdue tab's picker and the ?detachment= param the page already honours.
describe('TravelTabClient detachment filter', () => {
  it('offers a detachment picker, and picking one keeps the grade filter and restarts the sections at page 1', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Pick detachment' }))
    const q = new URLSearchParams(String(push.mock.calls.at(-1)?.[0]).split('?')[1])
    expect(q.get('detachment')).toBe('d1')
    expect(q.get('grade')).toBe('D')
    expect(q.get('tab')).toBe('travel')
    expect(q.has('flagged_page')).toBe(false)
  })
})
