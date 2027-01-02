// components/store-shifts/__tests__/WindowCoverageNote.test.tsx
// REAL BackfillWindowsDialog (controlled by the note). The Undo lifetime across a full fill lives in
// WindowCoverageNote.undo.test.tsx.
import { describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/app/dashboard/admin/master-lists/stores/backfill-window-actions', () => ({
  backfillDutyWindows: vi.fn(), undoBackfillDutyWindows: vi.fn(),
}))

import WindowCoverageNote from '../WindowCoverageNote'
import type { WindowCoverage } from '@/lib/store-shifts/window-coverage'
import type { ShiftConfidence, Tier } from '@/lib/store-shifts/evidence-strength'

const cov = (over: Partial<Record<'fillable' | 'manual' | 'unauthorized', string[]>> = {}, fullyCovered = 6, total = 71): WindowCoverage => {
  const fillable = new Set(over.fillable ?? []); const manual = new Set(over.manual ?? []); const unauthorized = new Set(over.unauthorized ?? [])
  return { total, fullyCovered, fillable, manual, unauthorized, problem: new Set([...fillable, ...manual, ...unauthorized]) }
}
const conf = (tier: Tier): ShiftConfidence => ({ starts: 20, startShare: 0.9, ends: 0, endShare: null, lastDate: '2026-10-04', endBasis: 'rate', tier, lateShare: 0, weekendStartHour: null })
const site = (id: string, strength: Tier) => ({
  detId: id, store: `Store ${id}`, region: 'NCR',
  suggestion: { detId: id, missing: { day: true, night: false }, day: { start: '10:00', end: '22:00' }, night: null, evidence: { day: conf(strength) }, strength },
})
const base = { isToday: true, dayOnly: true, clientKey: 'ps' as const, storesHref: '/territories?nowindow=1' }

describe('WindowCoverageNote', () => {
  it('renders headline + clauses joined by " · " in a note, with the strong-evidence count and the Fill trigger INSIDE the note next to Show stores', () => {
    const sites = [site('a', 'strong'), site('b', 'some'), site('c', 'mixed'), site('d', 'none')]
    render(<WindowCoverageNote {...base} coverage={cov({ fillable: ['a', 'b', 'c', 'd'], manual: ['m'], unauthorized: ['u1', 'u2'] })} canEdit canFill sites={sites} />)
    const note = screen.getByRole('note')
    expect(note.textContent).toContain('Scheduled fully covers 6 of 71 stores.')
    expect(note.textContent).toContain('4 can be filled in bulk (2 with strong sound-off evidence) · 1 needs a manual fix · 2 have no authorization')
    expect(within(note).getByRole('link', { name: 'Show stores' })).toBeTruthy()
    expect(within(note).getByRole('button', { name: 'Fill shift times' })).toBeTruthy()
  })

  it('clicking the Fill button inside the note opens the dialog', async () => {
    render(<WindowCoverageNote {...base} coverage={cov({ fillable: ['a'] })} canEdit canFill sites={[site('a', 'strong')]} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    await userEvent.click(within(screen.getByRole('note')).getByRole('button', { name: 'Fill shift times' }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
  })

  it('closing the dialog (Cancel) returns focus to the Fill button', async () => {
    render(<WindowCoverageNote {...base} coverage={cov({ fillable: ['a'] })} canEdit canFill sites={[site('a', 'strong')]} />)
    const fill = within(screen.getByRole('note')).getByRole('button', { name: 'Fill shift times' })
    await userEvent.click(fill)
    await screen.findByRole('dialog')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(fill)
  })

  it('standalone row: sites present but no problem text, an editor still gets the Fill trigger (no note) and it opens the dialog', async () => {
    render(<WindowCoverageNote {...base} coverage={cov()} canEdit canFill sites={[site('a', 'strong')]} />)
    expect(screen.queryByRole('note')).toBeNull()
    expect(screen.queryByRole('link', { name: 'Show stores' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Fill shift times' }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
  })

  it('canFill=false, canEdit=false: no Fill button and no strong-evidence clause', () => {
    const sites = [site('a', 'strong')]
    render(<WindowCoverageNote {...base} coverage={cov({ fillable: ['a'] })} canEdit={false} canFill={false} sites={sites} />)
    expect(screen.getByRole('note').textContent).toContain('1 can be filled in bulk')
    expect(screen.getByRole('note').textContent).not.toContain('strong sound-off evidence')
    expect(screen.queryByRole('button', { name: 'Fill shift times' })).toBeNull()
  })

  it('editor without a fixContext (no sites): the note shows, no Fill button, no strong-evidence clause', () => {
    render(<WindowCoverageNote {...base} coverage={cov({ fillable: ['a'] })} canEdit canFill={false} sites={[]} />)
    expect(screen.getByRole('note').textContent).not.toContain('strong sound-off evidence')
    expect(screen.queryByRole('button', { name: 'Fill shift times' })).toBeNull()
  })

  it('renders nothing when there is no problem and the viewer cannot fill', () => {
    const { container } = render(<WindowCoverageNote {...base} coverage={cov()} canEdit={false} canFill={false} sites={[]} />)
    expect(container.firstChild).toBeNull()
  })

  it('no problem, an editor, no sites and no undo: renders nothing at all (no empty margin wrapper)', () => {
    const { container } = render(<WindowCoverageNote {...base} coverage={cov()} canEdit canFill sites={[]} />)
    expect(container.innerHTML).toBe('')
  })

  // The stores the note counts are listed on Territories now: a dead or unfiltered link hides which ones they are.
  it('Show stores links to the address it was given', () => {
    render(<WindowCoverageNote {...base} coverage={cov({ manual: ['m'] })} canEdit={false} canFill={false} sites={[]} />)
    expect(screen.getByRole('link', { name: 'Show stores' }).getAttribute('href')).toBe('/territories?nowindow=1')
  })

  it('isToday=false: headline starts "Shift times today:"', () => {
    render(<WindowCoverageNote {...base} isToday={false} coverage={cov({ manual: ['m'] })} canEdit={false} canFill={false} sites={[]} />)
    expect(screen.getByRole('note').textContent).toMatch(/^Shift times today: Scheduled fully covers 6 of 71 stores\./)
  })
})
