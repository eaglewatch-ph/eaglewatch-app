import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/dtr-actions', () => ({ confirmDtrEntry: vi.fn(), unconfirmDtrEntry: vi.fn(), deleteDtrEntry: vi.fn() }))
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  editGuardSoundoffWithReason: vi.fn(), createGuardSoundoffAsSA: vi.fn(), deleteGuardSoundoffSilent: vi.fn(),
}))

import SoundoffCellCard, { type SoundoffSummary } from '../SoundoffCellCard'

const so = (o: Partial<SoundoffSummary>): SoundoffSummary => ({
  id: 's-start', type: 'start', shift: 'DS', hoursRendered: null, photoUrl: 'https://x.supabase.co/storage/v1/object/public/photos/x/a.jpg',
  photoSource: 'camera', latitude: 14.5, longitude: 121, submittedAt: '2026-10-03T04:00:00Z', updatedAt: null,
  submittedById: 'u1', submittedByName: 'Guard One', lastEditedById: null, lastEditedByName: null,
  editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null, ...o,
})
const renderWith = (start: SoundoffSummary) => render(
  <SoundoffCellCard
    target={{
      guardName: 'Maria Santos', workDate: '2026-10-03', detachmentName: 'Branch A', flagType: null,
      startSoundoff: start, endSoundoff: null, dayOffSoundoff: null,
      guardId: 'g1', detachmentId: 'd1', entryId: 'e1', confirmed: false, manuallyEdited: false, dtrStatus: 'present',
    }}
    revalidatePath="/dashboard/reports/dmc"
    onClose={vi.fn()}
  />,
)

afterEach(cleanup)

describe('SoundoffCellCard — photo deleted by the old orphan cleanup', () => {
  it('shows "Photo no longer available" instead of a broken image', () => {
    renderWith(so({ photoLostAt: '2026-10-09T02:00:00Z' }))
    expect(screen.getByText('Photo no longer available')).toBeInTheDocument()
    expect(screen.queryByAltText('Sound-off photo')).toBeNull()
  })

  it('does not raise the "No photo on record" tamper flag — the guard did take a photo', () => {
    renderWith(so({ photoLostAt: '2026-10-09T02:00:00Z' }))
    expect(screen.queryByText(/No photo on record/)).toBeNull()
  })

  it('still renders the photo when it was not lost', () => {
    renderWith(so({ photoLostAt: null }))
    expect(screen.getByAltText('Sound-off photo')).toBeInTheDocument()
    expect(screen.queryByText('Photo no longer available')).toBeNull()
  })
})

// The card is the place a manhour officer asks why a DAR day shows fewer hours than the times on it.
describe('SoundoffCellCard — a DAR day capped at its scheduled hours', () => {
  const darCard = (o: { hours: number; darOwned?: boolean }) => render(
    <SoundoffCellCard
      target={{
        guardName: 'Maria Santos', workDate: '2026-10-03', detachmentName: 'Branch A', flagType: 'extension', isExtension: true,
        startSoundoff: null, endSoundoff: null, dayOffSoundoff: null, guardId: 'g1', detachmentId: 'd1', entryId: 'e1', dtrStatus: 'present',
        timeIn: '2026-10-02T21:24:00Z', timeOut: '2026-10-03T10:10:00Z', darOwned: true, ...o,
      }}
      revalidatePath="/dashboard/reports/dmc"
      onClose={vi.fn()}
    />,
  )

  it('shows the time on duty beside the counted hours, and how extra time gets counted', () => {
    darCard({ hours: 12 })
    expect(screen.getByText('⚠ On duty 12.8 h, 12 h counted')).toBeInTheDocument()
    expect(screen.getByText(/Time over the schedule counts only when a Beyond 12 report/)).toBeInTheDocument()
  })

  it('says neither when the whole time on duty counts, or the day is not DAR-owned', () => {
    darCard({ hours: 12.77 })
    expect(screen.queryByText(/h counted|Time over the schedule counts only/)).toBeNull()
    cleanup()
    darCard({ hours: 12, darOwned: false })
    expect(screen.queryByText(/h counted|Time over the schedule counts only/)).toBeNull()
  })
})
