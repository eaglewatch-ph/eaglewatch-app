import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/dtr-actions', () => ({ confirmDtrEntry: vi.fn(), unconfirmDtrEntry: vi.fn(), deleteDtrEntry: vi.fn() }))
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  editGuardSoundoffWithReason: vi.fn(), createGuardSoundoffAsSA: vi.fn(), deleteGuardSoundoffSilent: vi.fn(),
}))

const loadDtrCellDarPost = vi.fn()
vi.mock('@/lib/dmc/soundoff-summary-action', () => ({
  loadDtrCellSoundoffs: vi.fn(),
  loadDtrCellDarPost: (...a: unknown[]) => loadDtrCellDarPost(...a),
}))

import SoundoffCellCard, { type SoundoffSummary } from '../SoundoffCellCard'

const so = (id: string, type: 'start' | 'end'): SoundoffSummary => ({
  id, type, shift: 'DS', hoursRendered: type === 'end' ? 12 : null, photoUrl: null, photoSource: null,
  latitude: null, longitude: null, submittedAt: '2026-10-03T04:00:00Z', updatedAt: null,
  submittedById: 'u1', submittedByName: 'Guard One', lastEditedById: null, lastEditedByName: null,
  editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
})
const BASE = {
  guardName: 'Maria Santos', workDate: '2026-10-03', detachmentName: 'Branch A', flagType: null,
  startSoundoff: so('s-start', 'start'), endSoundoff: so('s-end', 'end'), dayOffSoundoff: null,
  guardId: 'g1', detachmentId: 'd1', entryId: 'e1', confirmed: false, manuallyEdited: true, dtrStatus: 'present',
}
const renderIt = (extra: Record<string, unknown> = {}) =>
  render(<SoundoffCellCard target={{ ...BASE, ...extra }} revalidatePath="/dashboard/reports/dmc" onClose={vi.fn()} />)

afterEach(cleanup)

describe('SoundoffCellCard at a DAR-owned date', () => {
  it('shows an "Edit in DAR" link when darHref is set', () => {
    renderIt({ darHref: '/dashboard/supervisors-portal/daily-reports/2026-10-03/dar?det=d1&guard=g1' })
    expect(screen.getByRole('link', { name: 'Edit in DAR' }))
      .toHaveAttribute('href', '/dashboard/supervisors-portal/daily-reports/2026-10-03/dar?det=d1&guard=g1')
  })

  it('has no Edit in DAR link without darHref', () => {
    renderIt()
    expect(screen.queryByRole('link', { name: 'Edit in DAR' })).toBeNull()
  })

  it('darOwned hides "Delete entry" even for a hand-edited cell', () => {
    renderIt({ darOwned: true })
    expect(screen.queryByRole('button', { name: 'Delete entry' })).toBeNull()
  })

  it('a hand-edited cell off the DAR still offers "Delete entry"', () => {
    renderIt()
    expect(screen.getByRole('button', { name: 'Delete entry' })).toBeInTheDocument()
  })
})

// Failure caught: a day whose hours come from the daily report reading as two missing sound-offs, with a
// button that creates a sound-off the DAR would override.
describe('SoundoffCellCard at a DAR-owned day with no sound-off', () => {
  const NONE = { startSoundoff: null, endSoundoff: null, timeIn: '2026-10-02T22:00:00Z', timeOut: '2026-10-03T10:00:00Z', hours: 12 }

  it('shows the DAR times, with no missing flags, tabs or create button', () => {
    renderIt({ ...NONE, darOwned: true })
    expect(screen.getByText('From the daily report (DAR)')).toBeInTheDocument()
    expect(screen.getByText(/6:00.?AM/i)).toBeInTheDocument()
    expect(screen.getByText(/6:00.?PM/i)).toBeInTheDocument()
    expect(screen.queryByText(/Missing (start|end) sound-off/)).toBeNull()
    expect(screen.queryByRole('button', { name: /Start of Duty|End of Duty/ })).toBeNull()
  })

  // Failure caught: a DAR line the viewer cannot read showing "Post —", as if no post had been entered.
  it('says the post is not available when no DAR line can be read', async () => {
    loadDtrCellDarPost.mockResolvedValue({ ok: true, data: { post: null, filed: false } })
    renderIt({ ...NONE, darOwned: true, surface: 'supervisor-dmc', soundoffIds: { start: null, end: null, dayOff: null } })
    expect(await screen.findByText('Not available')).toBeInTheDocument()
  })

  it('off the DAR the same day still shows both', () => {
    renderIt({ ...NONE, darOwned: false })
    expect(screen.getByText(/Missing start sound-off/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Create Start of Duty/ })).toBeInTheDocument()
    expect(screen.queryByText('From the daily report (DAR)')).toBeNull()
  })
})
