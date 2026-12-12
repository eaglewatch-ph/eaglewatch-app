// Manual Entry (Deployment Statistics PR 2, T6): every metric row says how fresh its series is, each section
// header summarises its stale metrics (a fresh sibling never hides a stale one), and a save that would remove
// stored values asks first (U19) - Cancel saves nothing and leaves the inputs alone.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { SIGNED_OUT_BODY } from '@/lib/auth/signed-out'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
const saveManualStats = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({ saveManualStats }))

import { ManualEntryClient } from '../ManualEntryClient'
import { manualFreshness, type ManualCoverageRow } from '@/lib/deployment-stats/manual-staleness'

const TODAY = '2026-11-04'
const DAY = '2026-11-03'

type Existing = { metric_key: string; dim: string; value: number }

// HR funnel: applied was last entered 1 Sep (64 days ago), passed yesterday (fresh), failed only ever on the sheet.
// Barracks: last entry 1 Sep. Everything else has no rows (never filled).
const COVERAGE: ManualCoverageRow[] = [
  { metric_key: 'hr_applied', source: 'manual', max_day: '2026-09-01' },
  { metric_key: 'hr_passed', source: 'manual', max_day: '2026-11-03' },
  { metric_key: 'hr_failed', source: 'sheet', max_day: '2026-04-30' },
  { metric_key: 'barracks_occupancy', source: 'manual', max_day: '2026-09-01' },
]

function renderForm(existing: Existing[] = [], freshness: ReturnType<typeof manualFreshness> | null = manualFreshness(COVERAGE)) {
  return render(
    <ManualEntryClient
      day={DAY}
      today={TODAY}
      existing={existing}
      recentDays={[]}
      focusMetric={null}
      freshness={freshness}
      canEdit
    />,
  )
}

const saveBtn = () => screen.getByRole('button', { name: `Save for ${DAY}` })
const input = (label: string) => screen.getByLabelText(label) as HTMLInputElement
const type = (label: string, v: string) => fireEvent.change(input(label), { target: { value: v } })
const section = (title: string) => screen.getByRole('heading', { name: title }).closest('section') as HTMLElement
const entriesOf = () => (saveManualStats.mock.calls[0][0] as { entries: { metricKey: string; dim: string; value: string }[] }).entries
const entry = (metricKey: string, dim: string) => entriesOf().find((e) => e.metricKey === metricKey && e.dim === dim)

beforeEach(() => { stubPing() })
afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('A2 freshness on Manual Entry', () => {
  it('each metric row shows its freshness line, worded by freshnessText', () => {
    renderForm()
    const hr = within(section('HR recruitment funnel'))
    expect(hr.getByText(/Last entry 1 Sep \(64 days ago\)/)).toBeInTheDocument() // Applied
    expect(hr.getByText(/Last entry 3 Nov \(1 day ago\)/)).toBeInTheDocument() // Passed
    expect(hr.getByText(/No Manual Entry yet — last sheet value 30 Apr/)).toBeInTheDocument() // Failed
    expect(hr.getAllByText(/Never filled/)).toHaveLength(5)
    // the line sits with its own row and is announced with the input
    expect(input('Applied')).toHaveAccessibleDescription(/Last entry 1 Sep \(64 days ago\)/)
    expect(input('Double offence')).toHaveAccessibleDescription('Never filled')
  })

  it('a stale row carries a visible mark and a screen-reader word, not just colour', () => {
    renderForm()
    const line = document.getElementById('me-hr_applied-fresh') as HTMLElement
    expect(line).toHaveTextContent('Stale: Last entry 1 Sep (64 days ago)')
    expect(line.querySelector('[aria-hidden="true"]')).toHaveTextContent('⚠')
    expect(document.getElementById('me-hr_passed-fresh')).not.toHaveTextContent('Stale')
    expect(document.getElementById('me-hr_backout-fresh')).not.toHaveTextContent('Stale') // never filled never nags
  })

  it('the section header summarises its stale metrics so a fresh sibling does not hide them', () => {
    renderForm()
    // Applied (64 d) and Failed (sheet only, no manual entry) are stale; Passed is fresh; 5 were never filled.
    expect(within(section('HR recruitment funnel')).getByText('2 of 8 metrics have no entry in 7+ days')).toBeInTheDocument()
    // the sections with nothing stale say nothing
    expect(within(section('Accessibility categories')).queryByText(/no entry in 7\+ days/)).toBeNull()
    expect(within(section('Sheet-only splits of app metrics')).queryByText(/no entry in 7\+ days/)).toBeNull()
  })

  it('barracks occupancy shows its line in the section header, once', () => {
    renderForm()
    const barracks = section('Makati barracks occupancy')
    expect(within(barracks).getByRole('heading', { name: 'Makati barracks occupancy' })).toBeTruthy()
    expect(barracks).toHaveTextContent('Last entry 1 Sep (64 days ago)')
    expect(within(barracks).getAllByText(/Last entry 1 Sep/)).toHaveLength(1)
  })

  it('shows no freshness lines when the coverage could not be read', () => {
    renderForm([], null)
    expect(screen.queryByText(/Never filled/)).toBeNull()
    expect(screen.queryByText(/Last entry/)).toBeNull()
    expect(screen.queryByText(/no entry in 7\+ days/)).toBeNull()
  })

  it('uses no text under 12px', () => {
    const { container } = renderForm([{ metric_key: 'barracks_occupancy', dim: 'Room A', value: 4 }])
    expect(container.innerHTML).not.toMatch(/text-\[(?:[1-9]|1[01])px\]/)
  })
})

describe('U19 removing stored values asks first', () => {
  it('Cancel saves nothing and leaves the inputs untouched', async () => {
    renderForm([
      { metric_key: 'hr_applied', dim: '', value: 5 },
      { metric_key: 'hr_passed', dim: '', value: 3 },
    ])
    type('Applied', '')
    type('Failed', '7')
    fireEvent.click(saveBtn())
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent('Remove stored values?')
    expect(dlg).toHaveTextContent('This will remove 1 stored value')
    expect(dlg).toHaveTextContent('Applied')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(saveManualStats).not.toHaveBeenCalled()
    expect(input('Applied').value).toBe('')
    expect(input('Passed').value).toBe('3')
    expect(input('Failed').value).toBe('7')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('"Remove and save" saves exactly what Save does today, the blank input included', async () => {
    saveManualStats.mockResolvedValue({ ok: true, written: 1, cleared: 1 })
    renderForm([
      { metric_key: 'hr_applied', dim: '', value: 5 },
      { metric_key: 'hr_passed', dim: '', value: 3 },
    ])
    type('Applied', '')
    fireEvent.click(saveBtn())
    expect(saveManualStats).not.toHaveBeenCalled() // nothing until confirmed
    fireEvent.click(await dialogBtn('Remove and save'))
    await waitFor(() => expect(saveManualStats).toHaveBeenCalledTimes(1))
    expect(saveManualStats.mock.calls[0][0].day).toBe(DAY)
    expect(entry('hr_applied', '')).toEqual({ metricKey: 'hr_applied', dim: '', value: '' })
    expect(entry('hr_passed', '')).toEqual({ metricKey: 'hr_passed', dim: '', value: '3' })
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved — 1 value written, 1 cleared.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a stored 0 cleared to blank is a removal', async () => {
    renderForm([{ metric_key: 'hr_failed', dim: '', value: 0 }])
    expect(input('Failed').value).toBe('0')
    type('Failed', '')
    fireEvent.click(saveBtn())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('This will remove 1 stored value')
    expect(dlg).toHaveTextContent('Failed')
    expect(saveManualStats).not.toHaveBeenCalled()
  })

  it('typing 0 over a stored value is a value, not a removal: saves directly', async () => {
    saveManualStats.mockResolvedValue({ ok: true, written: 1, cleared: 0 })
    renderForm([{ metric_key: 'hr_failed', dim: '', value: 3 }])
    type('Failed', '0')
    fireEvent.click(saveBtn())
    await waitFor(() => expect(saveManualStats).toHaveBeenCalledTimes(1))
    expect(entry('hr_failed', '')).toEqual({ metricKey: 'hr_failed', dim: '', value: '0' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('counts every removal and names each as metric · dim (fixed dims included)', async () => {
    renderForm([
      { metric_key: 'hr_applied', dim: '', value: 5 },
      { metric_key: 'warning', dim: 'double', value: 2 },
      { metric_key: 'warning', dim: 'triple', value: 1 },
      { metric_key: 'accessibility_category', dim: 'a', value: 4 },
      { metric_key: 'accessibility_category', dim: 'total', value: 4 },
    ])
    type('Applied', '')
    type('Double offence', '')
    type('A', '')
    fireEvent.click(saveBtn())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('This will remove 3 stored values')
    expect(dlg).toHaveTextContent('Applied')
    expect(dlg).toHaveTextContent('Warnings · Double offence')
    expect(dlg).toHaveTextContent('Accessibility A–F · A')
    expect(dlg).not.toHaveTextContent('Triple offence') // left intact
  })

  it('a blank input with nothing stored, and an untouched prefill, are not removals', async () => {
    saveManualStats.mockResolvedValue({ ok: true, written: 1, cleared: 0 })
    renderForm([{ metric_key: 'hr_passed', dim: '', value: 3 }])
    type('Referrals', '9') // new value; Applied etc. stay blank with nothing stored
    fireEvent.click(saveBtn())
    await waitFor(() => expect(saveManualStats).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(entry('hr_passed', '')?.value).toBe('3')
    expect(entry('hr_applied', '')?.value).toBe('')
  })

  it('renaming a barracks room removes the old room: the dialog names it, Confirm sends old blank + new value', async () => {
    saveManualStats.mockResolvedValue({ ok: true, written: 1, cleared: 1 })
    renderForm([{ metric_key: 'barracks_occupancy', dim: 'Room A', value: 10 }])
    fireEvent.change(screen.getByDisplayValue('Room A'), { target: { value: 'Room B' } })
    fireEvent.click(saveBtn())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('This will remove 1 stored value')
    expect(dlg).toHaveTextContent('Occupancy by room · Room A')
    expect(dlg).not.toHaveTextContent('Room B')
    fireEvent.click(await dialogBtn('Remove and save'))
    await waitFor(() => expect(saveManualStats).toHaveBeenCalledTimes(1))
    expect(entry('barracks_occupancy', 'Room B')).toEqual({ metricKey: 'barracks_occupancy', dim: 'Room B', value: '10' })
    expect(entry('barracks_occupancy', 'Room A')).toEqual({ metricKey: 'barracks_occupancy', dim: 'Room A', value: '' })
  })

  it('removing a barracks room asks first; Cancel keeps the row off screen untouched and saves nothing', async () => {
    renderForm([
      { metric_key: 'barracks_occupancy', dim: 'Room A', value: 10 },
      { metric_key: 'barracks_occupancy', dim: 'Room B', value: 6 },
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Remove Room A' }))
    fireEvent.click(saveBtn())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('This will remove 1 stored value')
    expect(dlg).toHaveTextContent('Occupancy by room · Room A')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(saveManualStats).not.toHaveBeenCalled()
    expect(screen.queryByDisplayValue('Room A')).toBeNull() // the user's own edit stays
    expect(screen.getByDisplayValue('Room B')).toBeInTheDocument()
  })

  it('removing a barracks room then confirming sends that room blank', async () => {
    saveManualStats.mockResolvedValue({ ok: true, written: 1, cleared: 1 })
    renderForm([
      { metric_key: 'barracks_occupancy', dim: 'Room A', value: 10 },
      { metric_key: 'barracks_occupancy', dim: 'Room B', value: 6 },
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Remove Room A' }))
    fireEvent.click(saveBtn())
    fireEvent.click(await dialogBtn('Remove and save'))
    await waitFor(() => expect(saveManualStats).toHaveBeenCalledTimes(1))
    expect(entry('barracks_occupancy', 'Room A')?.value).toBe('')
    expect(entry('barracks_occupancy', 'Room B')?.value).toBe('6')
  })

  it('blanking the count of a kept barracks room is a removal of that room', async () => {
    renderForm([{ metric_key: 'barracks_occupancy', dim: 'Room A', value: 10 }])
    fireEvent.change(screen.getByDisplayValue('10'), { target: { value: '' } })
    fireEvent.click(saveBtn())
    expect(await dialog()).toHaveTextContent('Occupancy by room · Room A')
  })

  it('a new barracks room and an edited count are plain saves', async () => {
    saveManualStats.mockResolvedValue({ ok: true, written: 2, cleared: 0 })
    renderForm([{ metric_key: 'barracks_occupancy', dim: 'Room A', value: 10 }])
    fireEvent.change(screen.getByDisplayValue('10'), { target: { value: '12' } })
    fireEvent.click(screen.getByRole('button', { name: '+ Add room' }))
    fireEvent.change(screen.getAllByPlaceholderText('Room / series name')[1], { target: { value: 'Room C' } })
    fireEvent.change(screen.getAllByPlaceholderText('Count')[1], { target: { value: '3' } })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(saveManualStats).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(entry('barracks_occupancy', 'Room A')?.value).toBe('12')
    expect(entry('barracks_occupancy', 'Room C')?.value).toBe('3')
  })

  // Catches: a dropped connection rejects the server action, the save is lost and the page shows nothing at all.
  it('a rejected save shows the connection error line instead of failing silently', async () => {
    saveManualStats.mockRejectedValue(new Error('network'))
    renderForm([{ metric_key: 'barracks_occupancy', dim: 'Room A', value: 10 }])
    fireEvent.change(screen.getByDisplayValue('10'), { target: { value: '12' } })
    fireEvent.click(saveBtn())
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save. Check your connection and try again.")
    // The write may have landed with only the reply lost: without the recovery refresh `existing` stays at the pre-save values, so blanking
    // the just-saved field skips the removal confirmation.
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // Catches: a save that committed but lost its reply, whose recovery probe also failed, then a retry that returns an error (e.g. rate limit):
  // the owed refresh is dropped, `existing` stays at the pre-save values and blanking the just-saved field skips the removal confirmation.
  it('a returned-error save after a rejected one still runs the refresh the rejected save owed', async () => {
    const ping = stubPing({ reachable: false })
    saveManualStats.mockRejectedValueOnce(new Error('network'))
    renderForm([{ metric_key: 'barracks_occupancy', dim: 'Room A', value: 10 }])
    fireEvent.change(screen.getByDisplayValue('10'), { target: { value: '12' } })
    fireEvent.click(saveBtn())
    await screen.findByRole('alert')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    saveManualStats.mockResolvedValueOnce({ ok: false, error: 'Too many saves, try again shortly.' })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Too many saves'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // Catches: a signed-out rejection (nothing written) re-reading the page, which redirects to /login and throws away what was typed.
  it('a signed-out rejected save does not refresh the page', async () => {
    saveManualStats.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    renderForm([{ metric_key: 'barracks_occupancy', dim: 'Room A', value: 10 }])
    fireEvent.change(screen.getByDisplayValue('10'), { target: { value: '12' } })
    fireEvent.click(saveBtn())
    await screen.findByRole('alert')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a form error (duplicate room) is reported before any dialog', async () => {
    renderForm([{ metric_key: 'barracks_occupancy', dim: 'Room A', value: 10 }])
    fireEvent.click(screen.getByRole('button', { name: '+ Add room' }))
    fireEvent.change(screen.getAllByPlaceholderText('Room / series name')[1], { target: { value: 'Room A' } })
    fireEvent.click(saveBtn())
    expect(screen.getByRole('alert')).toHaveTextContent('"Room A" is listed twice.')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(saveManualStats).not.toHaveBeenCalled()
  })
})

describe('ManualEntryClient — view-only admin', () => {
  it('shows stored values read-only with no Save or room editing controls', () => {
    render(
      <ManualEntryClient
        day={DAY}
        today={TODAY}
        existing={[{ metric_key: 'barracks_occupancy', dim: 'Room A', value: 10 }]}
        recentDays={[]}
        focusMetric={null}
        freshness={null}
        canEdit={false}
      />,
    )
    expect(screen.getByDisplayValue('Room A')).toHaveProperty('readOnly', true)
    expect(screen.queryByRole('button', { name: `Save for ${DAY}` })).toBeNull()
    expect(screen.queryByRole('button', { name: '+ Add room' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull()
    expect(screen.getByText('You can view these figures but not change them.')).toBeTruthy()
  })
})
