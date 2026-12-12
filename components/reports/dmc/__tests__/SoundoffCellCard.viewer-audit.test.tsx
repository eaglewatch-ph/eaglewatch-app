// Batch C (R3-2): editGuardSoundoffWithReason now also admits a covering supervisor inside the cover window, and SoundoffCellCard
// permits every action when its optional `viewer` prop is missing. So (1) every caller must pass `viewer` — the viewer's OWN sites
// (getSaActionableDetachmentIds / dmc-scope saDetachmentIds, never coverage) — and (2) the card must hide Edit / Delete for a
// coverage-only store. Coverers read the DMC / DTR grid (#2167); they do not edit it from there.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/dtr-actions', () => ({ confirmDtrEntry: vi.fn(), unconfirmDtrEntry: vi.fn(), deleteDtrEntry: vi.fn() }))
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  editGuardSoundoffWithReason: vi.fn(), createGuardSoundoffAsSA: vi.fn(), deleteGuardSoundoffSilent: vi.fn(),
}))

import SoundoffCellCard, { type SoundoffSummary } from '../SoundoffCellCard'

const CALLERS = [
  'app/dashboard/supervisors-portal/dmc/page.tsx', // renders DtrPivotTable with viewer
  'app/dashboard/reports/securityassistant/mcdonalds/dtr/page.tsx', // DtrPivotTable viewer
  'app/dashboard/reports/securityassistant/planet-sports/dtr/page.tsx', // DtrPivotTable viewer
  'app/dashboard/reports/securityassistant/mcdonalds/soundoff/DutyMonitorClient.tsx', // renders the card itself
  'app/dashboard/reports/securityassistant/planet-sports/soundoff/DutyMonitorClient.tsx',
  'components/reports/dmc/DtrPivotTable.tsx',
]
const read = (p: string) => readFileSync(`${process.cwd()}/${p}`, 'utf8')

describe('every SoundoffCellCard caller passes `viewer`', () => {
  it.each(CALLERS.slice(3))('%s mounts <SoundoffCellCard> with a viewer', (file) => {
    const src = read(file)
    const els = src.match(/<SoundoffCellCard\b[\s\S]*?\n\s*\/>/g) ?? []
    expect(els.length).toBeGreaterThan(0)
    for (const el of els) expect(el).toMatch(/\bviewer=/)
  })

  it('DtrPivotTable forwards its required viewer prop to the card', () => {
    const src = read('components/reports/dmc/DtrPivotTable.tsx')
    expect(src).toMatch(/viewer: ViewerContext/)
    const el = (src.match(/<SoundoffCellCard\b[\s\S]*?\n\s*\/>/) ?? [''])[0]
    expect(el).toMatch(/viewer=\{viewer\}/)
  })

  it.each(CALLERS.slice(0, 3))('%s passes the page\'s own-site viewer to DtrPivotTable (never a coverage set)', (file) => {
    const src = read(file)
    expect(src).toMatch(/viewer=\{viewer\}/)
    expect(src).not.toMatch(/coverageOnly[^\n]*saDetachmentIds|saDetachmentIds[^\n]*coverageOnly/)
  })
})

describe('SoundoffCellCard gates Edit / Delete on the viewer', () => {
  const START: SoundoffSummary = {
    id: 's-start', type: 'start', shift: 'DS', hoursRendered: null, photoUrl: null, photoSource: null,
    latitude: null, longitude: null, submittedAt: '2026-10-03T04:00:00Z', updatedAt: null,
    submittedById: 'guard-1', submittedByName: 'Guard One', lastEditedById: null, lastEditedByName: null,
    editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
  }
  const TARGET = {
    guardName: 'Maria Santos', workDate: '2026-10-03', detachmentName: 'Branch B', flagType: null,
    startSoundoff: START, endSoundoff: null, dayOffSoundoff: null,
    guardId: 'g1', detachmentId: 'det-b', entryId: 'e1', confirmed: false, manuallyEdited: false, dtrStatus: 'present',
  }
  const mount = (viewer: { userId: string; isAdmin: boolean; saDetachmentIds: string[] }) =>
    render(<SoundoffCellCard target={TARGET} revalidatePath="/p" onClose={vi.fn()} viewer={viewer} />)
  afterEach(() => cleanup())

  it('a supervisor covering det-b (own sites: det-a only) sees neither Edit nor Delete there', () => {
    mount({ userId: 'sup-1', isAdmin: false, saDetachmentIds: ['det-a'] })
    expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('the same viewer at their OWN site, and the admin tier, keep Edit', () => {
    mount({ userId: 'sup-1', isAdmin: false, saDetachmentIds: ['det-a', 'det-b'] })
    expect(screen.getByRole('button', { name: /Edit/ })).toBeInTheDocument()
    cleanup()
    mount({ userId: 'adm', isAdmin: true, saDetachmentIds: [] })
    expect(screen.getByRole('button', { name: /Edit/ })).toBeInTheDocument()
  })
})
