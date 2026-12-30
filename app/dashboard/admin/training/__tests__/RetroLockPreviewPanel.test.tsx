import { afterEach, describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { RetroLockPreviewPanel } from '../RetroLockPreviewPanel'
import type { RetroLockRow } from '@/lib/training/retro-lock-roster'
import { TodayProvider } from '@/lib/datetime/today-context'

// Exposes the CSV filename the panel computes at render time.
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: ({ csv }: { csv: { filename: string } }) => <button data-filename={csv.filename}>Export CSV</button>,
}))

// Every /dashboard route mounts <TodayProvider> (app/dashboard/layout.tsx); the
// panel reads it for its export filename.
const withToday = { wrapper: ({ children }: { children: React.ReactNode }) => (
  <TodayProvider today="2026-10-01" nowMs={Date.parse('2026-09-30T20:30:00Z')}>{children}</TodayProvider>
) }

// This panel is currently INVISIBLE in production — 0 curricula are retro-
// enforced, so the roster is empty and the component returns null. These tests
// are how the populated state is verified until enforcement is switched on.

const row = (over: Partial<RetroLockRow>): RetroLockRow => ({
  employeeId: 'e1',
  fullName: 'Zulu Guard',
  guardCode: 'EW-0001',
  detachmentName: 'Alpha Site',
  reason: 'incomplete',
  curriculumName: 'New Guard Onboarding',
  graceEndsAt: '2026-09-01T00:00:00Z',
  ...over,
})

const ROSTER: RetroLockRow[] = [
  row({ employeeId: 'e1', fullName: 'Dela Cruz, Juan', guardCode: '11110', detachmentName: 'Store 126', graceEndsAt: '2026-09-10T00:00:00Z' }),
  row({ employeeId: 'e2', fullName: 'Santos, Maria', guardCode: '22220', detachmentName: 'Store 154', reason: 'overdue', curriculumName: 'GADC Client Track', graceEndsAt: '2026-08-25T00:00:00Z' }),
  row({ employeeId: 'e3', fullName: 'Reyes, Pedro', guardCode: '33330', detachmentName: 'Store 126', reason: 'overdue', curriculumName: 'GADC Client Track', graceEndsAt: '2026-09-30T00:00:00Z' }),
]

const guardNames = () =>
  screen.getAllByRole('listitem').map((li) => li.textContent?.split(' · ')[0]?.trim() ?? '')

async function openPanel(rows = ROSTER, total = rows.length) {
  const user = userEvent.setup()
  render(<RetroLockPreviewPanel lockedGuards={rows} lockedTotal={total} />, withToday)
  await user.click(screen.getByRole('button', { name: /Preview who locks/ }))
  return user
}

describe('RetroLockPreviewPanel', () => {
  afterEach(() => vi.useRealTimers())

  it('renders nothing when nobody would lock', () => {
    const { container } = render(<RetroLockPreviewPanel lockedGuards={[]} lockedTotal={0} />, withToday)
    expect(container).toBeEmptyDOMElement()
  })

  it('starts collapsed and expands on click', async () => {
    const user = userEvent.setup()
    render(<RetroLockPreviewPanel lockedGuards={ROSTER} lockedTotal={3} />, withToday)
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Preview who locks/ }))
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
  })

  it('defaults to soonest grace expiry first', async () => {
    await openPanel()
    // 25 Aug < 10 Sep < 30 Sep — whoever locks next is listed first.
    expect(guardNames()).toEqual(['Santos, Maria', 'Dela Cruz, Juan', 'Reyes, Pedro'])
  })

  it('renders each guard as a link to their profile', async () => {
    await openPanel()
    expect(screen.getByRole('link', { name: 'Dela Cruz, Juan' }))
      .toHaveAttribute('href', '/dashboard/admin/human-resources/employees/e1')
  })

  it('shows the grace expiry date, which the old flat list dropped', async () => {
    await openPanel()
    // The label and the date are separate text nodes, so match on the badge's
    // full textContent. Rendered in PHT (formatTimestampDatePHT).
    const badge = screen.getAllByText(/grace ends/).map((el) => el.textContent?.replace(/\s+/g, ' ').trim())
    expect(badge).toContain('grace ends August 25, 2026')
    expect(badge).toContain('grace ends September 10, 2026')
  })

  it('filters by search across name, code and detachment', async () => {
    const user = await openPanel()
    const box = screen.getByRole('searchbox', { name: /Search the lock preview/ })
    await user.type(box, '154')
    expect(guardNames()).toEqual(['Santos, Maria'])
    await user.clear(box)
    await user.type(box, '33330')
    expect(guardNames()).toEqual(['Reyes, Pedro'])
  })

  it('filters by reason', async () => {
    const user = await openPanel()
    await user.selectOptions(screen.getByLabelText('Reason'), 'incomplete')
    expect(guardNames()).toEqual(['Dela Cruz, Juan'])
  })

  it('filters by curriculum', async () => {
    const user = await openPanel()
    await user.selectOptions(screen.getByLabelText('Curriculum'), 'GADC Client Track')
    expect(guardNames()).toEqual(['Santos, Maria', 'Reyes, Pedro'])
  })

  it('hides the curriculum control when only one curriculum is enforced', async () => {
    // No choice → no control, same rule as the Refreshers lens's Track filter.
    const single = ROSTER.filter((r) => r.curriculumName === 'GADC Client Track')
    await openPanel(single)
    expect(screen.queryByLabelText('Curriculum')).not.toBeInTheDocument()
    // …while the controls that DO still offer a choice remain.
    expect(screen.getByLabelText('Reason')).toBeInTheDocument()
    expect(screen.getByLabelText('Sort')).toBeInTheDocument()
  })

  it('re-sorts on demand', async () => {
    const user = await openPanel()
    await user.selectOptions(screen.getByLabelText('Sort'), 'fullName')
    expect(guardNames()).toEqual(['Dela Cruz, Juan', 'Reyes, Pedro', 'Santos, Maria'])
    await user.selectOptions(screen.getByLabelText('Sort'), 'detachmentName')
    // Eton before Vertis; the two Eton rows tiebreak on employeeId (e1 < e3).
    expect(guardNames()).toEqual(['Dela Cruz, Juan', 'Reyes, Pedro', 'Santos, Maria'])
  })

  it('offers a Clear filters affordance only while filtering', async () => {
    const user = await openPanel()
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument()
    await user.selectOptions(screen.getByLabelText('Reason'), 'overdue')
    await user.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(guardNames()).toHaveLength(3)
  })

  it('says so when a filter matches nothing', async () => {
    const user = await openPanel()
    await user.type(screen.getByRole('searchbox', { name: /Search the lock preview/ }), 'zzzz')
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
    expect(screen.getByText('No guards match these filters.')).toBeInTheDocument()
  })

  it('does NOT claim a truncated roster is the whole list', async () => {
    // The server caps the named roster at 200 while the headline count is the
    // true total. An admin sizing up a lock decision must see the gap.
    await openPanel(ROSTER, 540)
    const warning = screen.getByText(/hold the first/).textContent?.replace(/\s+/g, ' ') ?? ''
    expect(warning).toContain('The list and its CSV hold the first 3 of 540 guards who would lock')
    expect(warning).not.toContain('full named list')
  })

  it('does not show the truncation warning when the roster is complete', async () => {
    await openPanel(ROSTER, 3)
    expect(screen.queryByText(/hold the first/)).not.toBeInTheDocument()
  })

  it('advertises the truncated total on the collapsed toggle too', () => {
    render(<RetroLockPreviewPanel lockedGuards={ROSTER} lockedTotal={540} />, withToday)
    expect(screen.getByRole('button', { name: /Preview who locks \(3 of 540\)/ })).toBeInTheDocument()
  })

  it('stamps the export filename with the server PHT day, not the device UTC day', async () => {
    // 2026-10-01 04:30 PHT: the UTC calendar date is still 2026-09-30.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-09-30T20:30:00Z'))
    await openPanel()
    expect(screen.getByRole('button', { name: 'Export CSV' })).toHaveAttribute(
      'data-filename', 'retro-lock-preview-2026-10-01.csv',
    )
  })
})
