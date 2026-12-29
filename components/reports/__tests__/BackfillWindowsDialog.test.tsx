// components/reports/__tests__/BackfillWindowsDialog.test.tsx
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import userEvent from '@testing-library/user-event'

const { backfill, undo, refresh, toastApi, bulk, breadcrumb } = vi.hoisted(() => ({
  breadcrumb: vi.fn(),
  backfill: vi.fn(),
  bulk: vi.fn(),
  undo: vi.fn(),
  refresh: vi.fn(),
  toastApi: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', () => ({ toast: toastApi }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('@/app/dashboard/admin/master-lists/stores/backfill-window-actions', () => ({
  backfillDutyWindows: backfill,
  undoBackfillDutyWindows: undo,
}))

vi.mock('@/app/dashboard/admin/master-lists/stores/dq-fix-actions', () => ({ notifySaAboutDqBulk: bulk }))

import { useEffect } from 'react'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import BackfillWindowsDialog from '../BackfillWindowsDialog'
import { SafeRefreshSettler } from '@/components/offline/SafeRefreshSettler'
import type { ShiftConfidence } from '@/lib/store-shifts/evidence-strength'

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })

const conf = (): ShiftConfidence => ({ starts: 20, startShare: 0.9, ends: 0, endShare: null, lastDate: '2026-10-04', endBasis: 'rate', tier: 'strong', lateShare: 0, weekendStartHour: null })

const SITES = [
  {
    detId: 'nlex', store: 'McDo Shell NLEX T4', region: 'Region 3',
    suggestion: { detId: 'nlex', missing: { day: true, night: true }, day: { start: '06:00', end: '18:00' }, night: { start: '18:00', end: '06:00' }, evidence: { day: conf(), night: conf() }, strength: 'strong' as const },
  },
  {
    detId: 'gap', store: 'McDo Gapan', region: 'Region 3',
    suggestion: { detId: 'gap', missing: { day: false, night: true }, day: null, night: { start: '18:00', end: '06:00' }, evidence: { night: conf() }, strength: 'strong' as const },
  },
]

async function openReviewApply() {
  await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
  await userEvent.click(screen.getByRole('button', { name: /Review/ }))
  await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
}

describe('BackfillWindowsDialog — evidence-prefilled', () => {
  it('prefills each site from its suggestion and only shows the missing shift', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, failed: [] })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    expect((screen.getByLabelText('McDo Shell NLEX T4 day start') as HTMLInputElement).value).toBe('06:00')
    expect(screen.queryByLabelText('McDo Gapan day start')).toBeNull()
    expect((screen.getByLabelText('McDo Gapan night start') as HTMLInputElement).value).toBe('18:00')
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
    expect(backfill).toHaveBeenCalledWith({ dayOnly: false, items: [
      { detId: 'nlex', dsStart: '06:00', dsEnd: '18:00', nsStart: '18:00', nsEnd: '06:00' },
      { detId: 'gap', nsStart: '18:00', nsEnd: '06:00' },
    ] })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastApi.success).toHaveBeenCalledTimes(1)
  })

  it('every site time input is fluid (w-full min-w-0) so "10:00 AM" never clips in a narrow grid cell', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    const names = ['McDo Shell NLEX T4 day start', 'McDo Shell NLEX T4 day end', 'McDo Shell NLEX T4 night start', 'McDo Shell NLEX T4 night end']
    for (const n of names) {
      const el = screen.getByLabelText(n)
      expect(el.classList.contains('w-full'), n).toBe(true)
      expect(el.classList.contains('min-w-0'), n).toBe(true)
    }
  })

  it('success toast with Undo lasts 10 s', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, failed: [], undo: { token: 'tok', label: 'Undo backfill' } })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await openReviewApply()
    expect(toastApi.success).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ duration: 10000, action: expect.objectContaining({ label: 'Undo' }) }))
  })

  it('without a suggestion keeps the legacy 10:00–22:00 day default', async () => {
    render(<BackfillWindowsDialog dayOnly sites={[{ detId: 'p', store: 'PS Store', region: 'NCR' }]} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    expect((screen.getByLabelText('PS Store day start') as HTMLInputElement).value).toBe('10:00')
  })

  it('"Apply to all selected" only seeds the shifts each site is missing', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, failed: [] })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    fireEvent.change(screen.getByLabelText('Day start'), { target: { value: '07:00' } })
    fireEvent.change(screen.getByLabelText('Day end'), { target: { value: '19:00' } })
    fireEvent.change(screen.getByLabelText('Night start (optional)'), { target: { value: '19:00' } })
    fireEvent.change(screen.getByLabelText('Night end (optional)'), { target: { value: '07:00' } })
    await userEvent.click(screen.getByRole('button', { name: 'Apply to all selected' }))
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
    expect(backfill).toHaveBeenCalledWith({ dayOnly: false, items: [
      { detId: 'nlex', dsStart: '07:00', dsEnd: '19:00', nsStart: '19:00', nsEnd: '07:00' },
      { detId: 'gap', nsStart: '19:00', nsEnd: '07:00' },
    ] })
  })

  it('"Apply to all selected" with a blank bulk night pair keeps each site\'s evidence-prefilled night window', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, failed: [] })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    fireEvent.change(screen.getByLabelText('Day start'), { target: { value: '07:00' } })
    fireEvent.change(screen.getByLabelText('Day end'), { target: { value: '19:00' } })
    await userEvent.click(screen.getByRole('button', { name: 'Apply to all selected' }))
    expect((screen.getByLabelText('McDo Shell NLEX T4 night start') as HTMLInputElement).value).toBe('18:00')
    expect((screen.getByLabelText('McDo Gapan night end') as HTMLInputElement).value).toBe('06:00')
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
    expect(backfill).toHaveBeenCalledWith({ dayOnly: false, items: [
      { detId: 'nlex', dsStart: '07:00', dsEnd: '19:00', nsStart: '18:00', nsEnd: '06:00' },
      { detId: 'gap', nsStart: '18:00', nsEnd: '06:00' },
    ] })
  })

  it('drops a site with nothing fillable (night-only on a day-only client) and does not block Review', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [] })
    const dayOnlySites = [
      { detId: 'ps', store: 'PS Store', region: 'NCR', suggestion: { detId: 'ps', missing: { day: true, night: false }, day: { start: '10:00', end: '22:00' }, night: null, evidence: { day: conf() }, strength: 'strong' as const } },
      SITES[1],
    ]
    render(<BackfillWindowsDialog dayOnly sites={dayOnlySites} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    expect(screen.queryByText(/McDo Gapan/)).toBeNull()
    expect(screen.getByText('Stores (1)')).toBeTruthy()
    expect((screen.getByRole('button', { name: /Review/ }) as HTMLButtonElement).disabled).toBe(false)
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
    expect(backfill).toHaveBeenCalledWith({ dayOnly: true, items: [{ detId: 'ps', dsStart: '10:00', dsEnd: '22:00' }] })
  })

  it('drops a half-filled site (nothing missing)', async () => {
    const half = { detId: 'h', store: 'Half Store', region: 'NCR', suggestion: { detId: 'h', missing: { day: false, night: false }, day: null, night: null, evidence: {}, strength: 'none' as const } }
    render(<BackfillWindowsDialog dayOnly={false} sites={[half, SITES[0]]} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    expect(screen.queryByText(/Half Store/)).toBeNull()
    expect(screen.getByText('Stores (1)')).toBeTruthy()
  })

  it('renders no trigger when every site is unfillable', () => {
    const { container } = render(<BackfillWindowsDialog dayOnly sites={[SITES[1]]} />)
    expect(screen.queryByRole('button', { name: 'Fill shift times' })).toBeNull()
    expect(container.firstChild).toBeNull()
  })
})

describe('BackfillWindowsDialog — result handling (R12)', () => {
  it('applied 0 is an error toast with no Undo, and still refreshes once', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 0, skipped: 2, failed: [{ detId: 'x', error: 'boom' }] })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await openReviewApply()
    expect(toastApi.success).not.toHaveBeenCalled()
    expect(toastApi.warning).not.toHaveBeenCalled()
    expect(toastApi.error).toHaveBeenCalledTimes(1)
    const [msg, opts] = toastApi.error.mock.calls[0]
    expect(msg).toBe('Nothing filled — 2 store(s) already had shift times or changed since, 1 failed. Reload to see the current list.')
    expect(opts).toBeUndefined()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('partial backfill is a warning with counts and an Undo action', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 1, failed: [], undo: { token: 'tok', label: 'Undo backfill' } })
    undo.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [] })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await openReviewApply()
    expect(toastApi.success).not.toHaveBeenCalled()
    expect(toastApi.warning).toHaveBeenCalledTimes(1)
    const [msg, opts] = toastApi.warning.mock.calls[0]
    expect(msg).toBe('Filled 1, skipped 1')
    expect(opts.action.label).toBe('Undo')
    expect(opts.duration).toBe(10000)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    opts.action.onClick()
    await vi.waitFor(() => expect(undo).toHaveBeenCalledWith({ token: 'tok' }))
  })

  it('an undo that skipped sites is a warning', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, failed: [], undo: { token: 'tok', label: 'Undo backfill' } })
    undo.mockResolvedValue({ ok: true, applied: 1, skipped: 1, failed: [] })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await openReviewApply()
    toastApi.success.mock.calls[0][1].action.onClick()
    await vi.waitFor(() => expect(toastApi.warning).toHaveBeenCalledWith('Undone 1 store(s); 1 skipped — changed since'))
  })

  it('a failed backfill shows the error and does not refresh', async () => {
    backfill.mockResolvedValue({ ok: false, error: 'Not allowed' })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await openReviewApply()
    expect(toastApi.error).toHaveBeenCalledWith('Not allowed')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a later apply that fills nothing keeps the earlier Undo token', async () => {
    backfill.mockResolvedValueOnce({ ok: true, applied: 1, skipped: 0, failed: [], undo: { token: 'tokA', label: 'Undo fill of 1 store' } })
    backfill.mockResolvedValueOnce({ ok: true, applied: 0, skipped: 2, failed: [] })
    undo.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [] })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await openReviewApply()
    expect(await screen.findByRole('button', { name: 'Undo fill of 1 store' })).toBeTruthy()
    await openReviewApply() // apply #2 fills 0
    await vi.waitFor(() => expect(toastApi.error).toHaveBeenCalledTimes(1))
    expect(backfill).toHaveBeenCalledTimes(2)
    await userEvent.click(await screen.findByRole('button', { name: 'Undo fill of 1 store' }))
    await vi.waitFor(() => expect(undo).toHaveBeenCalledWith({ token: 'tokA' }))
  })

  it('a later apply that errors keeps the earlier Undo token', async () => {
    backfill.mockResolvedValueOnce({ ok: true, applied: 1, skipped: 0, failed: [], undo: { token: 'tokA', label: 'Undo fill of 1 store' } })
    backfill.mockResolvedValueOnce({ ok: false, error: 'Not allowed' })
    undo.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [] })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await openReviewApply()
    expect(await screen.findByRole('button', { name: 'Undo fill of 1 store' })).toBeTruthy()
    await openReviewApply()
    await vi.waitFor(() => expect(toastApi.error).toHaveBeenCalledWith('Not allowed'))
    // the toast lands inside the transition; Escape is ignored while it is pending (the dialog refuses to close mid-apply), so wait for Apply to re-enable
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled())
    await userEvent.keyboard('{Escape}') // a failed apply leaves the dialog open; close it to reach the Undo button
    await userEvent.click(await screen.findByRole('button', { name: 'Undo fill of 1 store' }))
    await vi.waitFor(() => expect(undo).toHaveBeenCalledWith({ token: 'tokA' }))
  })
})

// ── Evidence-ranked dialog (spec §5.5) ──────────────────────────────────────
type Tier = 'strong' | 'some' | 'mixed' | 'few' | 'none'
type Win = { start: string; end: string } | null
function mk(
  detId: string, store: string, strength: Tier,
  o: { missing?: { day: boolean; night: boolean }; day?: Win; night?: Win; starts?: number; share?: number | null } = {},
) {
  const missing = o.missing ?? { day: true, night: false }
  const day = o.day === undefined ? (missing.day ? { start: '09:00', end: '21:00' } : null) : o.day
  const night = o.night === undefined ? (missing.night ? { start: '21:00', end: '09:00' } : null) : o.night
  const c = (): ShiftConfidence => ({
    starts: o.starts ?? 20, startShare: o.share === undefined ? 0.9 : o.share, ends: 0, endShare: null,
    lastDate: o.starts === 0 ? null : '2026-10-04', endBasis: 'rate', tier: strength, lateShare: null, weekendStartHour: null,
  })
  return {
    detId, store, region: 'Region 3',
    suggestion: {
      detId, missing, day, night,
      evidence: { ...(missing.day ? { day: c() } : {}), ...(missing.night ? { night: c() } : {}) },
      strength,
    },
  }
}

const RANKED = [
  mk('few', 'Gamma Few', 'few', { starts: 3, share: 1 }),
  mk('none', 'Delta None', 'none', { missing: { day: true, night: true }, day: null, night: null, starts: 0, share: null }),
  mk('some', 'Beta Some', 'some', { starts: 8, share: 0.75 }),
  mk('strong', 'Alpha Strong', 'strong', { starts: 48, share: 0.81 }),
]

const open = () => userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
const checkbox = (id: string) => document.getElementById(`bf-site-${id}`) as HTMLInputElement
const rowOf = (id: string) => checkbox(id).closest('li') as HTMLElement
const sitesText = () => screen.getByText(/^(Will fill .*\.|\d+ selected \(.*\))$/).textContent

describe('BackfillWindowsDialog — evidence ranking', () => {
  it('lists rows in tier order and pre-ticks only strong + some', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes.map((b) => b.id.replace('bf-site-', ''))).toEqual(['strong', 'some', 'few', 'none'])
    expect(boxes.map((b) => b.checked)).toEqual([true, true, false, false])
  })

  it('shows each row its evidence line and tier badge', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    expect(rowOf('strong').textContent).toContain('Strong')
    expect(rowOf('strong').textContent).toContain('48 sound-offs · 81% fit a 09:00 start · ends start + 12 h (authorized)')
    expect(rowOf('strong').querySelector('time')?.getAttribute('datetime')).toBe('2026-10-04')
    expect(rowOf('some').textContent).toContain('Some')
    expect(rowOf('few').textContent).toContain('Few')
    expect(rowOf('few').textContent).toContain('3 sound-offs · start 09:00')
    expect(rowOf('none').textContent).toContain('None')
    expect(rowOf('none').textContent).toContain('No sound-offs in 45 days — enter hours')
  })

  it('a no-evidence site renders EMPTY time inputs, never 06:00 / 10:00', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    for (const label of ['day start', 'day end', 'night start', 'night end']) {
      expect((screen.getByLabelText(`Delta None ${label}`) as HTMLInputElement).value).toBe('')
    }
  })

  it('the Needs hours chip hides strong rows; Select all then ticks only visible rows', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    const needs = screen.getByRole('button', { name: /Needs hours/ })
    expect(screen.getByRole('button', { name: /^All/ }).getAttribute('aria-pressed')).toBe('true')
    await userEvent.click(needs)
    expect(needs.getAttribute('aria-pressed')).toBe('true')
    expect(document.getElementById('bf-site-strong')).toBeNull()
    expect(document.getElementById('bf-site-some')).toBeNull() // Some counts as strong evidence
    expect(document.getElementById('bf-site-few')).not.toBeNull()
    expect(sitesText()).toBe('2 selected (2 hidden by filter)')
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }))
    await userEvent.click(screen.getByRole('button', { name: /^All/ }))
    expect([checkbox('strong').checked, checkbox('some').checked, checkbox('few').checked, checkbox('none').checked]).toEqual([true, true, true, true])
    expect(sitesText()).toBe('Will fill 4 selected stores.')
  })

  it('Select all under a chip never ticks a hidden row', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    await userEvent.click(screen.getByRole('button', { name: /Strong evidence/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Select none' }))
    await userEvent.click(screen.getByRole('button', { name: 'Select all' }))
    await userEvent.click(screen.getByRole('button', { name: /^All/ }))
    expect([checkbox('strong').checked, checkbox('some').checked, checkbox('few').checked, checkbox('none').checked]).toEqual([true, true, false, false])
  })

  it('Select none under a chip leaves hidden selected rows alone', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    await userEvent.click(checkbox('few')) // a row that will be hidden by the Strong chip
    await userEvent.click(screen.getByRole('button', { name: /Strong evidence/ }))
    expect(document.getElementById('bf-site-few')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Select none' }))
    expect(sitesText()).toBe('1 selected (1 hidden by filter)')
    await userEvent.click(screen.getByRole('button', { name: /^All/ }))
    expect([checkbox('strong').checked, checkbox('some').checked, checkbox('few').checked]).toEqual([false, false, true])
    expect(sitesText()).toBe('Will fill 1 selected store.')
  })

  it('chip labels carry the counts', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    expect(screen.getByRole('button', { name: /^All/ }).textContent).toContain('4')
    expect(screen.getByRole('button', { name: /Strong evidence/ }).textContent).toContain('2')
    expect(screen.getByRole('button', { name: /Needs hours/ }).textContent).toContain('2')
  })

  it('ticking a no-hours row blocks Review, says so, and outlines the row', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    expect(rowOf('none').getAttribute('data-needs-hours')).toBeNull()
    await userEvent.click(checkbox('none'))
    expect(rowOf('none').getAttribute('data-needs-hours')).toBe('true')
    expect(screen.getByText('1 selected store needs hours')).toBeTruthy()
    expect((screen.getByRole('button', { name: /Review/ }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Delta None day start'), { target: { value: '08:00' } })
    fireEvent.change(screen.getByLabelText('Delta None day end'), { target: { value: '20:00' } })
    expect(rowOf('none').getAttribute('data-needs-hours')).toBeNull()
    expect(screen.queryByText(/needs? hours$/)).toBeNull()
    expect((screen.getByRole('button', { name: /Review/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a needs-hours row hidden by a chip still says so, with a Show button that reveals it', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    await userEvent.click(checkbox('none'))
    await userEvent.click(screen.getByRole('button', { name: /Strong evidence/ }))
    expect(document.getElementById('bf-site-none')).toBeNull()
    expect(screen.getByText(/selected store needs hours/).textContent).toBe('1 selected store needs hours — 1 hidden by filter')
    expect((screen.getByRole('button', { name: /Review/ }) as HTMLButtonElement).disabled).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: 'Show' }))
    expect(rowOf('none').getAttribute('data-needs-hours')).toBe('true')
    expect(screen.getByText('1 selected store needs hours')).toBeTruthy()   // nothing hidden any more
    expect(screen.queryByRole('button', { name: 'Show' })).toBeNull()
  })

  it('pluralises the needs-hours line', async () => {
    const two = [
      mk('n1', 'N One', 'none', { day: null, starts: 0, share: null }),
      mk('n2', 'N Two', 'none', { day: null, starts: 0, share: null }),
      mk('ok', 'Ok Strong', 'strong'),
    ]
    render(<BackfillWindowsDialog dayOnly={false} sites={two} />)
    await open()
    await userEvent.click(checkbox('n1'))
    await userEvent.click(checkbox('n2'))
    expect(screen.getByText('2 selected stores need hours')).toBeTruthy()
  })

  it('confirm step: "Fill 2 stores — 1 as suggested, 1 you edited", and sends exactly the selected rows', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, failed: [] })
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    fireEvent.change(screen.getByLabelText('Beta Some day start'), { target: { value: '10:00' } })
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    expect(screen.getByText('Fill 2 stores — 1 as suggested, 1 you edited')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
    expect(backfill).toHaveBeenCalledWith({ dayOnly: false, items: [ // input order, not display order
      { detId: 'some', dsStart: '10:00', dsEnd: '21:00' },
      { detId: 'strong', dsStart: '09:00', dsEnd: '21:00' },
    ] })
  })

  it('confirm step: a typed blank-prefill row counts as edited', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    await userEvent.click(checkbox('none'))
    fireEvent.change(screen.getByLabelText('Delta None day start'), { target: { value: '08:00' } })
    fireEvent.change(screen.getByLabelText('Delta None day end'), { target: { value: '20:00' } })
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    expect(screen.getByText('Fill 3 stores — 2 as suggested, 1 you edited')).toBeTruthy()
  })

  it('confirm step counts hidden selected rows', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    await userEvent.click(screen.getByRole('button', { name: /Needs hours/ }))
    await userEvent.click(checkbox('few'))
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    expect(screen.getByText('Fill 3 stores — 3 as suggested')).toBeTruthy()
  })
})

describe('BackfillWindowsDialog — partial fills (McDo)', () => {
  const dayOnlyFill = mk('d', 'McDo Day', 'mixed', { missing: { day: true, night: true }, night: null, starts: 8, share: 0.5 })
  const nightOnlyFill = mk('n', 'McDo Night', 'mixed', { missing: { day: true, night: true }, day: null, starts: 8, share: 0.5 })

  async function toConfirm(sites: ReturnType<typeof mk>[]) {
    render(<BackfillWindowsDialog dayOnly={false} sites={sites} />)
    await open()
    for (const s of sites) await userEvent.click(checkbox(s.detId))
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
  }

  it('day-only fill: copy and items carry the day pair and no night pair', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [] })
    await toConfirm([dayOnlyFill])
    expect(screen.getByText('1 store gets the day times only — night stays blank')).toBeTruthy()
    expect(screen.queryByText(/gets the night times only/)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
    expect(backfill).toHaveBeenCalledWith({ dayOnly: false, items: [{ detId: 'd', dsStart: '09:00', dsEnd: '21:00' }] })
    expect(backfill.mock.calls[0][0].items[0]).not.toHaveProperty('nsStart')
  })

  it('night-only fill: copy and items carry the night pair and no day pair', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [] })
    await toConfirm([nightOnlyFill])
    expect(screen.getByText('1 store gets the night times only — day stays blank')).toBeTruthy()
    expect(screen.queryByText(/gets the day times only/)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
    expect(backfill).toHaveBeenCalledWith({ dayOnly: false, items: [{ detId: 'n', nsStart: '21:00', nsEnd: '09:00' }] })
    expect(backfill.mock.calls[0][0].items[0]).not.toHaveProperty('dsStart')
  })

  it('mixed batch: both partial lines, both items', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, failed: [] })
    await toConfirm([dayOnlyFill, nightOnlyFill])
    expect(screen.getByText('1 store gets the day times only — night stays blank')).toBeTruthy()
    expect(screen.getByText('1 store gets the night times only — day stays blank')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
    expect(backfill).toHaveBeenCalledWith({ dayOnly: false, items: [
      { detId: 'd', dsStart: '09:00', dsEnd: '21:00' },
      { detId: 'n', nsStart: '21:00', nsEnd: '09:00' },
    ] })
  })

  it('a fully filled both-shift site is no partial', async () => {
    const full = mk('f', 'McDo Full', 'mixed', { missing: { day: true, night: true }, starts: 8, share: 0.5 })
    await toConfirm([full])
    expect(screen.queryByText(/times only/)).toBeNull()
  })
})

describe('BackfillWindowsDialog — opening', () => {
  it('"Set all selected to" starts empty, so one click can never overwrite the suggestions', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    for (const label of ['Day start', 'Day end', 'Night start (optional)', 'Night end (optional)']) {
      expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe('')
    }
    expect((screen.getByRole('button', { name: 'Apply to all selected' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Replaces the suggested times of the 2 ticked stores.')).toBeTruthy()
  })

  it('a preset ticks only the given stores, not every pre-ticked one', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} preset={{ chip: 'strong', ticked: ['gap', 'gone'] }} />)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    expect(screen.getByRole('button', { name: 'Strong evidence (2)' }).getAttribute('aria-pressed')).toBe('true')
    expect((screen.getByRole('checkbox', { name: /McDo Gapan/ }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('checkbox', { name: /NLEX/ }) as HTMLInputElement).checked).toBe(false)
    expect(screen.getByText('Will fill 1 selected store.')).toBeTruthy()
  })
})

describe('BackfillWindowsDialog — triggerLabel', () => {
  it('uses the label for the trigger and the "from sound-offs" title', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} triggerLabel="Fill shift times" />)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    expect(screen.getByText('Fill shift times from sound-offs')).toBeTruthy()
  })
  it('without it the title stays "Fill shift times"', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={RANKED} />)
    await open()
    expect(screen.getByRole('heading', { name: 'Fill shift times' })).toBeTruthy()
  })
})

describe('BackfillWindowsDialog — Ask SAs', () => {
  const askBtn = () => screen.queryByRole('button', { name: /^Ask SAs about/ })
  const withNoEvidence = [
    mk('none', 'Delta None', 'none', { missing: { day: true, night: true }, day: null, night: null, starts: 0, share: null }),
    mk('strong', 'Alpha Strong', 'strong', { starts: 48, share: 0.81 }),
  ]
  // A zero-evidence row is not pre-ticked (tier none): tick it, as the admin would.
  const tickNone = () => userEvent.click(checkbox('none'))

  it('with a clientKey the button is there with the zero-evidence row UNTICKED, beside the chips, counting every listed zero-evidence store', async () => {
    const two = [...withNoEvidence, mk('none2', 'Echo None', 'none', { missing: { day: true, night: false }, starts: 0, share: null })]
    render(<BackfillWindowsDialog dayOnly={false} sites={two} clientKey="ps" />)
    await open()
    expect(checkbox('none').checked).toBe(false)
    expect(checkbox('none2').checked).toBe(false)
    expect(screen.getByRole('button', { name: 'Ask SAs about 2 stores with no sound-offs' })).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Filter stores' }).parentElement).toContainElement(askBtn())
  })

  it('ticking, unticking or filtering by chip does not change who is asked', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} clientKey="ps" />)
    await open()
    const label = 'Ask SAs about 1 store with no sound-offs'
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
    await tickNone()
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
    await userEvent.click(checkbox('none'))
    await userEvent.click(screen.getByRole('button', { name: /^Strong evidence/ }))
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
  })

  it('sends exactly the zero-evidence listed stores (day and night), never a store with evidence', async () => {
    bulk.mockResolvedValue({ ok: true, sent: [], skipped: [], buckets: { already_sent: [], no_login: [], other: [], not_started: [] } })
    render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} clientKey="mcdo" />)
    await open()
    await userEvent.click(askBtn() as HTMLElement)
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(bulk).toHaveBeenCalledTimes(1))
    expect(bulk).toHaveBeenCalledWith({ client: 'mcdo', targets: [{ detId: 'none', shift: 'day' }, { detId: 'none', shift: 'night' }] })
  })

  it('a store whose SA was already asked this week is left out of the button and counted in a note', async () => {
    const asked = (id: string, name: string, a: { day: boolean; night: boolean }) => {
      const site = mk(id, name, 'none', { missing: { day: true, night: false }, day: null, night: null, starts: 0, share: null })
      return { ...site, suggestion: { ...site.suggestion!, asked: a } }
    }
    const sites = [asked('done', 'Delta Done', { day: true, night: false }), asked('fresh', 'Echo Fresh', { day: false, night: false })]
    render(<BackfillWindowsDialog dayOnly={false} sites={sites} clientKey="ps" />)
    await open()
    expect(screen.getByRole('button', { name: 'Ask SAs about 1 store with no sound-offs' })).toBeTruthy()
    expect(screen.getByText('1 already asked this week')).toBeTruthy()
  })

  it('without a clientKey (a DQ-group instance) there is no button', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} />)
    await open()
    await tickNone()
    expect(askBtn()).toBeNull()
  })

  it('with a clientKey but no zero-evidence store there is no button', async () => {
    render(<BackfillWindowsDialog dayOnly={false} sites={[withNoEvidence[1]]} clientKey="mcdo" />)
    await open()
    expect(askBtn()).toBeNull()
  })

  const askAndSend = async () => {
    await userEvent.click(askBtn() as HTMLElement)
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sent to SAs of 1 store'))
  }

  it('an Ask does not refresh while the dialog is open and does not wipe typed windows or ticks when the server re-sends equal sites', async () => {
    bulk.mockResolvedValue({ ok: true, skipped: [], buckets: { already_sent: [], no_login: [], other: [], not_started: [] }, sent: [{ detId: 'none', store: 'Delta None', shifts: ['day', 'night'] }] })
    const { rerender } = render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} clientKey="ps" />)
    await open()
    await tickNone()
    await userEvent.click(checkbox('strong')) // untick the pre-ticked one
    const dayStart = screen.getByLabelText('Delta None day start') as HTMLInputElement
    await userEvent.clear(dayStart)
    await userEvent.type(dayStart, '07:15')
    await askAndSend()
    expect(refresh).not.toHaveBeenCalled()
    // What router.refresh() does: the same content, brand-new objects.
    rerender(<BackfillWindowsDialog dayOnly={false} sites={structuredClone(withNoEvidence)} clientKey="ps" />)
    expect((screen.getByLabelText('Delta None day start') as HTMLInputElement).value).toBe('07:15')
    expect(checkbox('none').checked).toBe(true)
    expect(checkbox('strong').checked).toBe(false)
    expect(refresh).not.toHaveBeenCalled()
    // One refresh, when the dialog closes.
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a real change to the list (content, not identity) still resets the form', async () => {
    const { rerender } = render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} clientKey="ps" />)
    await open()
    await userEvent.click(checkbox('strong'))
    expect(checkbox('strong').checked).toBe(false)
    rerender(<BackfillWindowsDialog dayOnly={false} sites={[withNoEvidence[1], mk('extra', 'Zeta Extra', 'some', { starts: 8, share: 0.75 })]} clientKey="ps" />)
    expect(checkbox('strong').checked).toBe(true)
  })

  it('the refresh owed after an Ask is NOT silent (h34): server unreachable on close = no router.refresh, but the connection toast (Retry / online retry) keeps it owed', async () => {
    ping.setReachable(false)
    bulk.mockResolvedValue({ ok: true, skipped: [], buckets: { already_sent: [], no_login: [], other: [], not_started: [] }, sent: [{ detId: 'none', store: 'Delta None', shifts: ['day', 'night'] }] })
    render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} clientKey="ps" />)
    await open()
    await tickNone()
    await askAndSend()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toastApi.error).toHaveBeenCalledTimes(1)
  })

  it('closing the dialog after an Ask that sent nothing does not refresh', async () => {
    bulk.mockResolvedValue({ ok: true, sent: [], skipped: [], buckets: { already_sent: ['Delta None'], no_login: [], other: [], not_started: [] } })
    render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} clientKey="ps" />)
    await open()
    await tickNone()
    await userEvent.click(askBtn() as HTMLElement)
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sent to SAs of 0 stores'))
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('BackfillWindowsDialog — owed refreshes never run under the open dialog (h34)', () => {
  const withNoEvidence = [
    mk('none', 'Delta None', 'none', { missing: { day: true, night: true }, day: null, night: null, starts: 0, share: null }),
    mk('strong', 'Alpha Strong', 'strong', { starts: 48, share: 0.81 }),
  ]
  const sentAll = { ok: true, skipped: [], buckets: { already_sent: [], no_login: [], other: [], not_started: [] }, sent: [{ detId: 'none', store: 'Delta None', shifts: ['day', 'night'] }] }

  // Issue 2092: a host that UNMOUNTS the dialog while it is open (navigation, the parent stops rendering it) never sees the open->closed effect,
  // so the owed refresh must be handed on at unmount (the settler, mounted once in the dashboard layout, runs it).
  it('unmounting while open with a refresh owed (an Ask sent) hands the refresh on: the settler runs it', async () => {
    bulk.mockResolvedValue(sentAll)
    render(<SafeRefreshSettler />)
    const view = render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} clientKey="ps" />)
    await open()
    await userEvent.click(checkbox('none'))
    await userEvent.click(screen.getByRole('button', { name: /^Ask SAs about/ }))
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sent to SAs of 1 store'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled() // the dialog is open: nothing refreshes under it
    view.unmount()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('unmounting while open with nothing owed does not refresh', async () => {
    render(<SafeRefreshSettler />)
    const view = render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} clientKey="ps" />)
    await open()
    view.unmount()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('an Ask, a close with the server unreachable, a reopen and a later `online` / Retry do not refresh under the open dialog; one refresh runs on the next close', async () => {
    ping.setReachable(false)
    bulk.mockResolvedValue(sentAll)
    render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} clientKey="ps" />)
    await open()
    await userEvent.click(checkbox('none'))
    await userEvent.click(screen.getByRole('button', { name: /^Ask SAs about/ }))
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sent to SAs of 1 store'))
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await settleProbes()
    expect(toastApi.error).toHaveBeenCalledTimes(1) // the close-time refresh found the server down: toast + armed online retry
    // Reopen and type; then the browser comes back online and the server answers.
    await open()
    await userEvent.click(checkbox('none'))
    const dayStart = screen.getByLabelText('Delta None day start') as HTMLInputElement
    await userEvent.clear(dayStart)
    await userEvent.type(dayStart, '07:15')
    ping.setReachable(true)
    fireEvent(window, new Event('online'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(dayStart.value).toBe('07:15')
    // The refresh is still owed: it runs once, on the next close.
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

// Ask, then close: the close-time refresh owes a repaint. Returns once the dialog is closed again.
  async function askAndClose() {
    bulk.mockResolvedValue(sentAll)
    render(<BackfillWindowsDialog dayOnly={false} sites={withNoEvidence} clientKey="ps" />)
    await open()
    await userEvent.click(checkbox('none'))
    await userEvent.click(screen.getByRole('button', { name: /^Ask SAs about/ }))
    fireEvent.click(await dialogBtn('Send'))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sent to SAs of 1 store'))
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  }

  it('reopening while the close-time probe is still in flight: the probe passing does not refresh under the open dialog; one refresh runs on the next close (R3-B1)', async () => {
    const held: Array<() => void> = []
    let hold = true
    vi.stubGlobal('fetch', vi.fn((input: unknown) => {
      if (input !== '/api/public/ping') return Promise.reject(new TypeError('unexpected fetch'))
      if (!hold) return Promise.resolve({ ok: true, status: 204 } as Response)
      return new Promise<Response>((res) => { held.push(() => res({ ok: true, status: 204 } as Response)) })
    }))
    await askAndClose()
    await waitFor(() => expect(held.length).toBe(1)) // the close-time probe is in flight
    await open()
    await userEvent.click(checkbox('none'))
    const dayStart = screen.getByLabelText('Delta None day start') as HTMLInputElement
    await userEvent.clear(dayStart)
    await userEvent.type(dayStart, '07:15')
    await act(async () => { held.forEach((r) => r()) }) // the probe passes while the dialog is open
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(dayStart.value).toBe('07:15')
    hold = false
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a refresh that already ran through the `online` retry is not owed again: reopening and closing neither refreshes nor touches the shared toast / retry state (R3-F1)', async () => {
    ping.setReachable(false)
    await askAndClose()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await settleProbes()
    expect(toastApi.error).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    fireEvent(window, new Event('online')) // the dialog stays closed: the retry runs the owed refresh
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    const dismissals = toastApi.dismiss.mock.calls.length
    await open()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(toastApi.dismiss.mock.calls.length).toBe(dismissals) // noteServerReached() (which clears other instances' state) was not called
  })

  it('a Retry pressed on the connection toast while the dialog is open does not refresh; it stays owed and runs once on close', async () => {
    ping.setReachable(false)
    await askAndClose()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await settleProbes()
    expect(toastApi.error).toHaveBeenCalledTimes(1)
    await open()
    ping.setReachable(true)
    const retry = (toastApi.error.mock.calls[0][1] as { action: { onClick: (e: { preventDefault: () => void }) => void } }).action.onClick
    await act(async () => { retry({ preventDefault: () => {} }) })
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // A recovery refresh is owed to some other (now unmounted) instance: the dialog's own returned error then has to run it.
  function Owes() {
    const r = useSafeRefresh()
    useEffect(() => { void r() }, [r])
    return null
  }

  it('a Fill that returns an error does not run its owed refresh under the open dialog; it runs once on close', async () => {
    backfill.mockResolvedValue({ ok: false, error: 'Not allowed' })
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    render(<Owes />).unmount() // leaves a recovery refresh owed (handed off)
    await openReviewApply()
    await vi.waitFor(() => expect(toastApi.error).toHaveBeenCalledWith('Not allowed'))
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('a Fill that rejects shows fixed text (never the exception text), leaves a breadcrumb and defers the owed refresh to close', async () => {
    backfill.mockRejectedValue(new Error('secret db detail'))
    render(<BackfillWindowsDialog dayOnly={false} sites={SITES} />)
    await openReviewApply()
    await vi.waitFor(() => expect(toastApi.error).toHaveBeenCalledWith('Filling shift times failed — check your connection and try again.'))
    expect(JSON.stringify(toastApi.error.mock.calls)).not.toContain('secret db detail')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'backfill-windows:apply')
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

// The dialog closes on a settled apply but the site list still shows the sites just filled until the refreshed rows land: reopening it and applying
// again would write against that stale list, so `busy` (the dialog refuses to reopen) must hold until they land. A refresh run outside the transition releases it
// as soon as the probe returns.
describe('BackfillWindowsDialog — the dialog stays locked until the refreshed rows land', () => {
  it('after a settled apply, the dialog cannot reopen until the refresh lands', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 2, skipped: 0, failed: [] })
    render(<RefreshGate><BackfillWindowsDialog dayOnly={false} sites={SITES} /></RefreshGate>)
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    await userEvent.click(screen.getByRole('button', { name: /Review/ }))
    const gate = holdNextRefresh(refresh)
    await userEvent.click(screen.getByRole('button', { name: /Apply/ }))
    await gate.started()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    expect(screen.queryByRole('button', { name: /Review/ })).toBeNull() // while busy the dialog refuses to open
    await gate.release()
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /Review/ })).toBeEnabled())
  })
})
