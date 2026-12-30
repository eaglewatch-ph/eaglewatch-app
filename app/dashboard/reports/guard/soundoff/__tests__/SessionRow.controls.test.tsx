// Per-leg Edit / Delete controls on the Sound-off History, in ALL THREE renderers (desktop table row, day-off row, mobile card):
// a session whose Start and End carry different rights, or are staff-editable, shows controls PER LEG; one actionable leg keeps
// today's single control; a covering supervisor's leg offers Edit only; the bulk checkbox follows the controls' rule.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteGuardSoundoffs: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('../actions', () => ({ deleteGuardSoundoff: vi.fn() }))

import SessionRow, { SessionCard } from '../SessionRow'
import GuardSoundoffBulkProvider from '../GuardSoundoffBulk'
import { sessionControls, type LegRights } from '@/lib/soundoff/session-controls'
import type { Session, SoundoffRowMin } from '@/lib/soundoff/pair'
import type { SoundoffWriteRight } from '@/lib/soundoff/staff-write-access'

const leg = (id: string, type: 'start' | 'end' | 'day_off'): SoundoffRowMin => ({
  id, type, shift: 'DS', hours_rendered: type === 'end' ? 8 : null, photo_url: null, latitude: null, longitude: null,
  submitted_at: '2026-09-22T04:00:00Z', updated_at: null, detachment_id: 'd1', owner_id: 'g1', submitted_by: 'u1',
})
const base = {
  owner: { id: 'g1', full_name: 'Juan Dela Cruz', guard_code: 'G1', position: null },
  detachment: { id: 'd1', name: 'Store One', city: null }, sa_name: null, shift: 'DS' as const, hours_rendered: 8,
  is_open: false, is_orphan_end: false, sort_at: '2026-09-22T04:00:00Z',
}
const paired: Session = { ...base, key: 'S', kind: 'session', start: leg('S', 'start'), end: leg('E', 'end'), day_off: null }
const dayOff: Session = { ...base, key: 'D', kind: 'day_off', start: null, end: null, day_off: leg('D', 'day_off') }

const r = (edit: SoundoffWriteRight): LegRights => ({ edit, delete: edit === 'cover' ? null : edit })
const controlsFor = (session: Session, o: Record<string, LegRights>) => sessionControls(session, new Map(Object.entries(o)))

const table = (ui: React.ReactElement) => render(<GuardSoundoffBulkProvider enabled orderedKeys={['S', 'D']} idsByKey={{ S: ['S', 'E'], D: ['D'] }}><table><tbody>{ui}</tbody></table></GuardSoundoffBulkProvider>)
const card = (ui: React.ReactElement) => render(<GuardSoundoffBulkProvider enabled orderedKeys={['S', 'D']} idsByKey={{ S: ['S', 'E'], D: ['D'] }}>{ui}</GuardSoundoffBulkProvider>)
const hrefs = () => screen.queryAllByRole('link', { name: /^Edit/ }).map((a) => a.getAttribute('href'))

afterEach(() => cleanup())

describe.each([
  ['desktop table row', (c: ReturnType<typeof controlsFor>) => table(<SessionRow session={paired} index={0} isTrueAdmin={false} canSeeAll controls={c} />)],
  ['mobile card', (c: ReturnType<typeof controlsFor>) => card(<SessionCard session={paired} index={0} canSeeAll controls={c} />)],
])('%s', (_name, mount) => {
  it('own-site SA, both legs: Edit + Delete for the Start AND for the End, independently', () => {
    mount(controlsFor(paired, { S: r('own-site'), E: r('own-site') }))
    expect(hrefs()).toEqual(['/dashboard/reports/guard/soundoff/S/edit', '/dashboard/reports/guard/soundoff/E/edit'])
    expect(screen.getByRole('link', { name: 'Edit Start' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Edit End' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(2)
    expect(screen.getByText('Start')).toBeInTheDocument()
    expect(screen.getByText('End')).toBeInTheDocument()
  })

  it('only the End is actionable (the Start is another site\'s): one control, on the End; the Start target is never offered', () => {
    mount(controlsFor(paired, { E: r('own-site') }))
    expect(hrefs()).toEqual(['/dashboard/reports/guard/soundoff/E/edit'])
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(1)
  })

  it('mixed submitters (Start the viewer\'s own report, End at their site): per leg', () => {
    mount(controlsFor(paired, { S: r('own-report'), E: r('own-site') }))
    expect(hrefs()).toHaveLength(2)
    // the own Start has an End after it: the database refuses its delete (start_has_end), so only the End's site Delete shows
    expect(screen.getAllByRole('button', { name: 'Delete' })).toHaveLength(1)
  })

  it('a covering supervisor: Edit on each covered leg, NO Delete anywhere', () => {
    mount(controlsFor(paired, { S: r('cover'), E: r('cover') }))
    expect(hrefs()).toHaveLength(2)
    expect(screen.queryAllByRole('button', { name: 'Delete' })).toHaveLength(0)
  })

  // R2-B1. Catches: a completed own session with no link to the End's edit page (where the in-window own End edit lives); no Delete (the database refuses it)
  it('both legs the viewer\'s own report: an Edit link for the Start AND for the End, and no Delete', () => {
    mount(controlsFor(paired, { S: r('own-report'), E: r('own-report') }))
    expect(hrefs()).toEqual(['/dashboard/reports/guard/soundoff/S/edit', '/dashboard/reports/guard/soundoff/E/edit'])
    expect(screen.getByRole('link', { name: 'Edit End' })).toBeInTheDocument()
    expect(screen.queryAllByRole('button', { name: 'Delete' })).toHaveLength(0)
  })

  it('no right on any leg: a dash, no links, no buttons', () => {
    mount(controlsFor(paired, {}))
    expect(hrefs()).toEqual([])
    expect(screen.queryAllByRole('button', { name: 'Delete' })).toHaveLength(0)
  })
})

describe('bulk checkbox rule', () => {
  const boxes = () => screen.queryAllByLabelText('Select sound-off')
  it('shows only when EVERY leg is admin / own report / own-site (a cover leg, or a leg with no right, never makes a session bulk-selectable)', () => {
    table(<SessionRow session={paired} index={0} isTrueAdmin={false} canSeeAll controls={controlsFor(paired, { S: r('admin'), E: r('admin') })} />)
    expect(boxes()).toHaveLength(1)
    cleanup()
    table(<SessionRow session={paired} index={0} isTrueAdmin={false} canSeeAll controls={controlsFor(paired, { S: r('own-site'), E: r('own-site') })} />)
    expect(boxes()).toHaveLength(1) // own-site legs are bulk-trashable (the action re-checks each row)
    cleanup()
    table(<SessionRow session={paired} index={0} isTrueAdmin={false} canSeeAll controls={controlsFor(paired, { S: r('own-report'), E: r('own-report') })} />)
    expect(boxes()).toHaveLength(0) // a guard's own completed session can never be deleted by them (start_has_end / end_locked)
    cleanup()
    table(<SessionRow session={paired} index={0} isTrueAdmin={false} canSeeAll controls={controlsFor(paired, { S: r('own-report'), E: r('cover') })} />)
    expect(boxes()).toHaveLength(0)
    cleanup()
    card(<SessionCard session={paired} index={0} canSeeAll controls={controlsFor(paired, { S: r('admin') })} />)
    expect(boxes()).toHaveLength(0) // the End has no right: not every leg is the viewer's
  })
})

describe('day-off row', () => {
  it('shows the single control for an own-site day-off and nothing for a stranger\'s', () => {
    const { container, unmount } = table(<SessionRow session={dayOff} index={0} isTrueAdmin={false} canSeeAll controls={controlsFor(dayOff, { D: r('own-site') })} />)
    expect(hrefs()).toEqual(['/dashboard/reports/guard/soundoff/D/edit'])
    expect(within(container).getAllByRole('button', { name: 'Delete' })).toHaveLength(1)
    unmount()
    table(<SessionRow session={dayOff} index={0} isTrueAdmin={false} canSeeAll controls={controlsFor(dayOff, {})} />)
    expect(hrefs()).toEqual([])
  })
})

describe('a stored photo value that cannot be read', () => {
  const session: Session = { ...paired, start: { ...leg('S', 'start'), photo_url: '/media/photos/uir/x/a.jpg?x=1' } }

  // Catches: a "Photo" / "View" link with no address, which looks like a photo and opens nothing.
  it('mobile card: "No photo" and no link', () => {
    card(<SessionCard session={session} index={0} canSeeAll controls={controlsFor(session, {})} />)
    expect(screen.getAllByText('No photo')).toHaveLength(2)
    expect(screen.queryByText('Photo')).not.toBeInTheDocument()
  })

  it('desktop row: no View link', () => {
    table(<SessionRow session={session} index={0} isTrueAdmin={false} canSeeAll controls={controlsFor(session, {})} />)
    expect(screen.queryByText('View')).not.toBeInTheDocument()
  })
})
