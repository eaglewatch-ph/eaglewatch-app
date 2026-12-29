import { describe, expect, it } from 'vitest'
import { suggestDqFix, suggestWindow, suggestWindowDetailed, idofNewHref, dqFixKey, buildSaNote, type StoreEvidence } from '../dq-fix-suggest'
import type { DqItem } from '../manpower-rollup'

const CTX = { today: '2026-10-05', dashboardPath: '/dashboard/reports/securityassistant/mcdonalds/dashboard', hasDrift: false, dayOnly: false }
const noEv = { soundoffs45d: 0, timedStarts: 0, modalStartHour: null, modalStartCount: 0, lateShare: null, startMoved: false, mostOnTimeEarlier: false, weekendStartHour: null, ends: 0, modalEndCount: 0, modalEndHour: null, lastSoundoffDate: null }

function ev(p: Partial<StoreEvidence> & { detId: string }): StoreEvidence {
  return {
    status: 'single_post', hasLiveRequirement: true, savedCount: false, latestDecreaseStart: null, slotCount: 0,
    window: { day: { start: null, end: null }, night: { start: null, end: null } },
    authorizedHours: { day: [], night: [] },
    shifts: { day: { ...noEv }, night: { ...noEv } },
    ...p,
  }
}
function item(p: Partial<DqItem> & Pick<DqItem, 'detId' | 'shift' | 'kind'>): DqItem {
  return { store: 'Store', region: 'Region 3', detail: '', saRefs: [], ...p }
}

describe('suggestWindow', () => {
  it('uses the modal clock-in hour and the authorized rate, wrapping overnight', () => {
    const e = ev({ detId: 'x', authorizedHours: { day: [12], night: [12] },
      shifts: { day: { ...noEv, soundoffs45d: 2, modalStartHour: 6 }, night: { ...noEv, soundoffs45d: 7, modalStartHour: 18 } } })
    expect(suggestWindow('day', e)).toEqual({ start: '06:00', end: '18:00' })
    expect(suggestWindow('night', e)).toEqual({ start: '18:00', end: '06:00' })
  })
  it('falls back to the conventional 06:00 / 18:00 start and the smallest authorized rate', () => {
    const e = ev({ detId: 'x', authorizedHours: { day: [10, 12], night: [10] } })
    expect(suggestWindow('day', e)).toEqual({ start: '06:00', end: '16:00' })
    expect(suggestWindow('night', e)).toEqual({ start: '18:00', end: '04:00' })
  })
  it('with several authorized rates, the usual clock-out hour sets the end', () => {
    const e = ev({ detId: 'x', authorizedHours: { day: [10, 12], night: [] },
      shifts: { day: { ...noEv, soundoffs45d: 3, modalStartHour: 6, modalEndHour: 17 }, night: { ...noEv } } })
    expect(suggestWindow('day', e)).toEqual({ start: '06:00', end: '17:00' })
  })
  it('a single authorized rate wins over the usual clock-out hour', () => {
    const e = ev({ detId: 'x', authorizedHours: { day: [12], night: [] },
      shifts: { day: { ...noEv, soundoffs45d: 3, modalStartHour: 7, modalEndHour: 17 }, night: { ...noEv } } })
    expect(suggestWindow('day', e)).toEqual({ start: '07:00', end: '19:00' })
  })
  it('falls back to 12h with no rate', () => {
    expect(suggestWindow('day', ev({ detId: 'x' }))).toEqual({ start: '06:00', end: '18:00' })
  })
})

describe('suggestWindowDetailed — spec §5.3 end-time table', () => {
  const shifts = (modalStartHour: number | null, modalEndHour: number | null) => ({
    day: { ...noEv, soundoffs45d: modalStartHour == null ? 0 : 6, modalStartHour, modalEndHour }, night: { ...noEv },
  })
  const cases: [string, number[], number | null, { start: string; end: string; endBasis: string }][] = [
    ['exactly one rate, clock-out present → rate wins', [12], 17, { start: '09:00', end: '21:00', endBasis: 'rate' }],
    ['exactly one rate, no clock-out', [12], null, { start: '09:00', end: '21:00', endBasis: 'rate' }],
    ['several rates, clock-out present', [10, 12], 17, { start: '09:00', end: '17:00', endBasis: 'clock_out' }],
    ['several rates, no clock-out → smallest', [10, 12], null, { start: '09:00', end: '19:00', endBasis: 'min_rate' }],
    ['temporary-only (no rates), clock-out present', [], 17, { start: '09:00', end: '17:00', endBasis: 'clock_out' }],
    ['no rates, no clock-out → 12h fallback', [], null, { start: '09:00', end: '21:00', endBasis: 'fallback' }],
  ]
  it.each(cases)('%s', (_n, rates, modalEnd, want) => {
    const e = ev({ detId: 'x', authorizedHours: { day: rates, night: [] }, shifts: shifts(9, modalEnd) })
    const got = suggestWindowDetailed('day', e)
    expect(got).toEqual(want)
    expect(suggestWindow('day', e)).toEqual({ start: want.start, end: want.end })
  })
  it('a repeated identical rate counts as one', () => {
    const e = ev({ detId: 'x', authorizedHours: { day: [12, 12], night: [] }, shifts: shifts(9, 17) })
    expect(suggestWindowDetailed('day', e)).toEqual({ start: '09:00', end: '21:00', endBasis: 'rate' })
  })
})

describe('suggestDqFix — real 2026-10-05 cases', () => {
  it('NLEX T4 (no windows, guards work 06/18): fill both shifts from evidence', () => {
    const e = ev({ detId: 'nlex', authorizedHours: { day: [12], night: [12] },
      shifts: { day: { ...noEv, soundoffs45d: 2, modalStartHour: 6, modalEndHour: 18, lastSoundoffDate: '2026-09-26' },
                night: { ...noEv, soundoffs45d: 4, modalStartHour: 18, modalEndHour: 6, lastSoundoffDate: '2026-09-29' } } })
    const night = suggestDqFix(item({ detId: 'nlex', shift: 'night', kind: 'idof_no_window', store: 'McDo Shell NLEX T4' }), e, CTX)
    expect(night.primary).toMatchObject({ action: 'fill_window', shift: 'night', section: 'master-lists', window: { start: '18:00', end: '06:00' } })
    expect(night.warnings).toEqual([])
    expect(night.evidence).toContain('4 night sound-offs in 45 days')
    expect(night.evidence).toContain('start time that fits best: 18:00')
    expect(night.evidence).toContain('authorized 12h')
    expect(night.alternatives.map((a) => a.action)).toEqual(['file_idof_decrease'])
  })

  it('Blas Oples (authorized day, nobody works it): fill suggestion + warning + SA note', () => {
    const e = ev({ detId: 'blas', authorizedHours: { day: [12], night: [12] },
      window: { day: { start: null, end: null }, night: { start: '18:00', end: '06:00' } },
      shifts: { day: { ...noEv }, night: { ...noEv, soundoffs45d: 29, modalStartHour: 18, modalEndHour: 6, lastSoundoffDate: '2026-09-29' } } })
    const fix = suggestDqFix(item({ detId: 'blas', shift: 'day', kind: 'idof_no_window', store: 'McDo Blas Oples' }), e, CTX)
    // No sound-offs: nothing is guessed, so the dialog opens with blank times.
    expect(fix.primary).toMatchObject({ action: 'fill_window', label: 'Add day shift times' })
    expect(fix.primary.window).toBeUndefined()
    expect(fix.warnings[0]).toMatch(/No day sound-offs in the last 45 days/)
    expect(fix.saNote).toMatch(/McDo Blas Oples/)
    expect(fix.saNote).toMatch(/day shift/)
    // One builder feeds both the on-screen note and the Notify SA sender.
    expect(fix.saNote).toBe(buildSaNote('McDo Blas Oples', 'day'))
  })

  it('buildSaNote words the question per store and shift', () => {
    expect(buildSaNote('McDo X', 'night')).toBe('Hi — McDo X is authorized for a night shift guard, but no night sound-offs have been filed in the last 45 days. Is the night post still active, and what are its hours?')
  })

  it('Robinsons Novaliches (authorization nets to zero): terminate, dated to the reduction, clear slots', () => {
    const e = ev({ detId: 'nova', hasLiveRequirement: false, latestDecreaseStart: '2026-09-14', slotCount: 2,
      window: { day: { start: '08:00', end: '18:00' }, night: { start: '20:00', end: '06:00' } },
      shifts: { day: { ...noEv, lastSoundoffDate: '2026-09-14' }, night: { ...noEv, lastSoundoffDate: '2026-09-16' } } })
    const fix = suggestDqFix(item({ detId: 'nova', shift: 'day', kind: 'window_no_idof', store: 'McDo Robinsons Novaliches' }), e, CTX)
    expect(fix.primary).toMatchObject({ action: 'terminate', section: 'clients', endDate: '2026-09-14', slotCount: 2 })
    // user-facing copy says 'termination date' (the dialog's field label), never 'end date'
    expect(fix.primary.label).toBe('Terminate store (termination date 2026-09-14)')
    expect(fix.alternatives.map((a) => a.action)).toEqual(['clear_window'])
    expect(fix.evidence).toContain('authorization reduced to zero from 2026-09-14')
  })

  it('terminate end date never lands after today (a future-dated decrease is clamped)', () => {
    const e = ev({ detId: 'f', hasLiveRequirement: false, latestDecreaseStart: '2026-10-20',
      shifts: { day: { ...noEv, lastSoundoffDate: '2026-09-10' }, night: { ...noEv } } })
    const fix = suggestDqFix(item({ detId: 'f', shift: 'day', kind: 'window_no_idof' }), e, CTX)
    expect(fix.primary.endDate).toBe('2026-10-05')
    expect(fix.primary.label).toContain('2026-10-05')
    // a past decrease is untouched
    expect(suggestDqFix(item({ detId: 'f', shift: 'day', kind: 'window_no_idof' }), ev({ detId: 'f', hasLiveRequirement: false, latestDecreaseStart: '2026-10-05' }), CTX).primary.endDate).toBe('2026-10-05')
  })

  it('terminate end date falls back to the last sound-off, then today', () => {
    const base = { detId: 'z', hasLiveRequirement: false }
    const withSo = ev({ ...base, shifts: { day: { ...noEv, lastSoundoffDate: '2026-09-10' }, night: { ...noEv, lastSoundoffDate: '2026-09-12' } } })
    expect(suggestDqFix(item({ detId: 'z', shift: 'day', kind: 'window_no_idof' }), withSo, CTX).primary.endDate).toBe('2026-09-12')
    expect(suggestDqFix(item({ detId: 'z', shift: 'day', kind: 'window_no_idof' }), ev(base), CTX).primary.endDate).toBe('2026-10-05')
  })
})

describe('suggestDqFix — idof_no_window with a half-filled window', () => {
  it.each([
    ['start only', { start: '06:00', end: null }],
    ['end only', { start: null, end: '18:00' }],
  ])('%s → open the store page (fill_window would be a dead end), keep the reduction alternative', (_n, win) => {
    const e = ev({ detId: 'hf', authorizedHours: { day: [12], night: [12] },
      window: { day: win, night: { start: null, end: null } },
      shifts: { day: { ...noEv, soundoffs45d: 3, modalStartHour: 6, modalEndHour: 18, lastSoundoffDate: '2026-09-29' }, night: { ...noEv } } })
    const fix = suggestDqFix(item({ detId: 'hf', shift: 'day', kind: 'idof_no_window' }), e, CTX)
    expect(fix.primary).toMatchObject({ action: 'open_link', section: 'clients', href: '/dashboard/admin/clients/detachments/hf' })
    expect(fix.warnings).toContain('The day shift times are half-filled (start or end missing) — fix them on the store page.')
    expect(fix.alternatives.map((a) => a.action)).toEqual(['file_idof_decrease'])
  })
  it('a fully blank shift still suggests fill_window with no half-filled warning', () => {
    const e = ev({ detId: 'bl', authorizedHours: { day: [12], night: [12] },
      shifts: { day: { ...noEv, soundoffs45d: 3, modalStartHour: 6, modalEndHour: 18, lastSoundoffDate: '2026-09-29' }, night: { ...noEv } } })
    const fix = suggestDqFix(item({ detId: 'bl', shift: 'day', kind: 'idof_no_window' }), e, CTX)
    expect(fix.primary.action).toBe('fill_window')
    expect(fix.warnings.join(' ')).not.toMatch(/half-filled/)
  })
})

describe('suggestDqFix — idof_no_window with sound-offs / wording', () => {
  it('guards are working the shift → no SA note and no "confirm with the SA" warning', () => {
    const e = ev({ detId: 'sw', authorizedHours: { day: [12], night: [12] },
      shifts: { day: { ...noEv, soundoffs45d: 2, modalStartHour: 6, modalEndHour: 18, lastSoundoffDate: '2026-09-29' }, night: { ...noEv } } })
    const fix = suggestDqFix(item({ detId: 'sw', shift: 'day', kind: 'idof_no_window' }), e, CTX)
    expect(fix.saNote).toBeNull()
    expect(fix.warnings.join(' ')).not.toMatch(/confirm with the SA/)
  })
  it('singular wording for exactly one sound-off', () => {
    const e = ev({ detId: 'one', shifts: { day: { ...noEv, soundoffs45d: 1, modalStartHour: 6 }, night: { ...noEv } } })
    const fix = suggestDqFix(item({ detId: 'one', shift: 'day', kind: 'idof_no_window' }), e, CTX)
    expect(fix.evidence).toContain('1 day sound-off in 45 days')
  })
  it('window_no_idof terminate with no slots listed → no "guard slot(s) still listed" line', () => {
    const e = ev({ detId: 'ns0', hasLiveRequirement: false, slotCount: 0 })
    const fix = suggestDqFix(item({ detId: 'ns0', shift: 'day', kind: 'window_no_idof' }), e, CTX)
    expect(fix.primary.action).toBe('terminate')
    expect(fix.evidence.join(' ')).not.toMatch(/guard slot/)
  })
})

describe('suggestDqFix — single-shift window_no_idof', () => {
  const live = { detId: 'w', hasLiveRequirement: true, window: { day: { start: '06:00', end: '18:00' }, night: { start: '18:00', end: '06:00' } } }
  it('guards working the unauthorized shift → file an increase IDOF first', () => {
    const e = ev({ ...live, shifts: { day: { ...noEv }, night: { ...noEv, soundoffs45d: 5, modalStartHour: 18 } } })
    const fix = suggestDqFix(item({ detId: 'w', shift: 'night', kind: 'window_no_idof' }), e, CTX)
    expect(fix.primary.action).toBe('file_idof_increase')
    expect(fix.primary.href).toContain('/dashboard/admin/clients/detachments/w/idofs/new?fromDq=1&shift=night&req=increase')
    expect(fix.alternatives.map((a) => a.action)).toEqual(['clear_window'])
  })
  it('no authorized rate on the shift → the increase IDOF is prefilled with the window length, not 12h', () => {
    const e = ev({ detId: 'w', hasLiveRequirement: true,
      window: { day: { start: '06:00', end: '18:00' }, night: { start: '20:00', end: '06:00' } },
      shifts: { day: { ...noEv }, night: { ...noEv, soundoffs45d: 5, modalStartHour: 20 } } })
    const fix = suggestDqFix(item({ detId: 'w', shift: 'night', kind: 'window_no_idof' }), e, CTX)
    expect(fix.primary.action).toBe('file_idof_increase')
    expect(fix.primary.href).toContain('hours=10')
  })
  it('nobody working it → remove the window first', () => {
    const fix = suggestDqFix(item({ detId: 'w', shift: 'night', kind: 'window_no_idof' }), ev(live), CTX)
    expect(fix.primary).toMatchObject({ action: 'clear_window', shift: 'night', section: 'master-lists' })
    expect(fix.alternatives.map((a) => a.action)).toEqual(['file_idof_increase'])
  })
})

describe('suggestDqFix — stale-dialog guard data (R11)', () => {
  const nova = (status: string, win: { day: { start: string | null; end: string | null }; night: { start: string | null; end: string | null } }) =>
    ev({ detId: 'g', status, hasLiveRequirement: false, latestDecreaseStart: '2026-09-14', window: win })
  it('terminate carries expectedStatus; its clear_window alternative carries the HH:MM window (stored HH:MM:SS trimmed)', () => {
    const fix = suggestDqFix(
      item({ detId: 'g', shift: 'day', kind: 'window_no_idof' }),
      nova('operational', { day: { start: '08:00:00', end: '18:00:00' }, night: { start: null, end: null } }), CTX)
    expect(fix.primary).toMatchObject({ action: 'terminate', expectedStatus: 'operational' })
    expect(fix.primary).not.toHaveProperty('expected')
    expect(fix.alternatives[0]).toMatchObject({ action: 'clear_window', expected: { start: '08:00', end: '18:00' } })
    expect(fix.alternatives[0]).not.toHaveProperty('expectedStatus')
  })
  it('a blank / half-filled window gives null parts, never an empty string', () => {
    const fix = suggestDqFix(
      item({ detId: 'g', shift: 'night', kind: 'window_no_idof' }),
      nova('single_post', { day: { start: null, end: null }, night: { start: '', end: '06:00:00' } }), CTX)
    expect(fix.primary).toMatchObject({ action: 'terminate', expectedStatus: 'single_post' })
    expect(fix.alternatives[0]).toMatchObject({ action: 'clear_window', shift: 'night', expected: { start: null, end: '06:00' } })
  })
  it('working branch (live requirement): the clear_window option carries expected', () => {
    const e = ev({ detId: 'g', hasLiveRequirement: true,
      window: { day: { start: '06:00:00', end: '18:00:00' }, night: { start: '18:00', end: '06:00' } },
      shifts: { day: { ...noEv }, night: { ...noEv, soundoffs45d: 5, modalStartHour: 18 } } })
    const fix = suggestDqFix(item({ detId: 'g', shift: 'day', kind: 'window_no_idof' }), e, CTX)
    expect(fix.primary.action).toBe('clear_window')
    expect(fix.primary).toMatchObject({ expected: { start: '06:00', end: '18:00' } })
    const working = suggestDqFix(item({ detId: 'g', shift: 'night', kind: 'window_no_idof' }), e, CTX)
    expect(working.primary.action).toBe('file_idof_increase')
    expect(working.alternatives[0]).toMatchObject({ action: 'clear_window', expected: { start: '18:00', end: '06:00' } })
  })
})

describe('suggestDqFix — other kinds', () => {
  it('hours_drift → resolve_drift when a DriftingStore exists, else open_link', () => {
    const i = item({ detId: 'h', shift: 'day', kind: 'hours_drift' })
    expect(suggestDqFix(i, ev({ detId: 'h' }), { ...CTX, hasDrift: true }).primary.action).toBe('resolve_drift')
    expect(suggestDqFix(i, ev({ detId: 'h' }), CTX).primary).toMatchObject({ action: 'open_link', href: '/dashboard/admin/clients/detachments/h' })
  })
  it.each(['no_idof', 'nonstandard_hours'] as const)('%s → open_link to the detachment', (kind) => {
    expect(suggestDqFix(item({ detId: 'p', shift: 'day', kind }), ev({ detId: 'p' }), CTX).primary)
      .toMatchObject({ action: 'open_link', section: 'clients', href: '/dashboard/admin/clients/detachments/p' })
  })
})

describe('helpers', () => {
  it('dqFixKey', () => { expect(dqFixKey({ detId: 'a', shift: 'night', kind: 'hours_drift' })).toBe('a:night:hours_drift') })
  it('idofNewHref encodes next', () => {
    expect(idofNewHref('d', { shift: 'day', req: 'decrease', hours: 12, start: '2026-10-05', next: '/dashboard/x?y=1' }))
      .toBe('/dashboard/admin/clients/detachments/d/idofs/new?fromDq=1&shift=day&req=decrease&hours=12&start=2026-10-05&next=%2Fdashboard%2Fx%3Fy%3D1')
  })
})

describe('suggestDqFix — night idof_no_window on a day-only client', () => {
  const nightItem = item({ detId: 'ps', shift: 'night', kind: 'idof_no_window', store: 'PS Store' })
  const e = ev({ detId: 'ps', authorizedHours: { day: [12], night: [12] },
    shifts: { day: { ...noEv }, night: { ...noEv, soundoffs45d: 3, modalStartHour: 18, modalEndHour: 6 } } })

  it('offers no night fill: the primary is a reduction filing and the evidence says day-only', () => {
    const fix = suggestDqFix(nightItem, e, { ...CTX, dayOnly: true })
    expect(fix.primary).toMatchObject({ action: 'file_idof_decrease', label: 'This client has no night shift — file a reduction', shift: 'night', section: 'clients' })
    expect(fix.alternatives).toEqual([])
    expect([fix.primary, ...fix.alternatives].some((o) => o.action === 'fill_window')).toBe(false)
    expect(fix.evidence).toContain('day-only client')
  })

  it('the "night post on a day-only client" item offers the same reduction, not just the store page', () => {
    const fix = suggestDqFix(item({ detId: 'ps', shift: 'night', kind: 'night_idof_dayonly', store: 'PS Store' }), e, { ...CTX, dayOnly: true })
    expect(fix.primary).toMatchObject({ action: 'file_idof_decrease', label: 'This client has no night shift — file a reduction', shift: 'night' })
    expect(fix.alternatives).toEqual([])
  })

  it('a day shift on a day-only client still gets the normal fill', () => {
    const fix = suggestDqFix(item({ detId: 'ps', shift: 'day', kind: 'idof_no_window' }), e, { ...CTX, dayOnly: true })
    expect(fix.primary.action).toBe('fill_window')
    expect(fix.evidence).not.toContain('day-only client')
  })

  it('a night shift on a client with nights keeps the normal fill', () => {
    expect(suggestDqFix(nightItem, e, CTX).primary.action).toBe('fill_window')
  })

  // A lone permanent decrease makes the store "IDOF covered", which drops the saved DAY guards too.
  it.each(['idof_no_window', 'night_idof_dayonly'] as const)('a saved-count store is never offered the lone night reduction (%s)', (kind) => {
    const fix = suggestDqFix(item({ detId: 'ps', shift: 'night', kind }), { ...e, savedCount: true, savedDs: 1, savedNs: 1 }, { ...CTX, dayOnly: true })
    expect(fix.primary).toMatchObject({ action: 'open_link', label: 'Open the store page', href: '/dashboard/admin/clients/detachments/ps' })
    expect(fix.alternatives).toEqual([])
    expect(fix.warnings).toEqual(['This store runs on its saved guard count, not on a guard order, so a reduction should not be filed on its own. Sort out its guard orders on the store page.'])
  })

  // Same ledger rule on a client with both shifts: the "post was cut" alternative would drop the OTHER shift's saved guards.
  it('a saved-count store is not offered a lone "post was cut" reduction while the other shift has saved guards', () => {
    const both = { ...e, savedCount: true, savedDs: 1, savedNs: 1 }
    for (const shift of ['day', 'night'] as const) {
      const fix = suggestDqFix(item({ detId: 'mc', shift, kind: 'idof_no_window' }), both, CTX)
      expect(fix.primary.action).toBe('fill_window')
      expect(fix.alternatives.map((o) => o.action)).toEqual(['open_link'])
    }
    // half-typed times already lead with the store page: it is not listed twice
    const half = suggestDqFix(item({ detId: 'mc', shift: 'day', kind: 'idof_no_window' }), { ...both, window: { ...both.window, day: { start: '06:00:00', end: null } } }, CTX)
    expect([half.primary.action, half.alternatives]).toEqual(['open_link', []])
    // nothing else to lose: the reduction stays
    const nightOnly = suggestDqFix(item({ detId: 'mc', shift: 'night', kind: 'idof_no_window' }), { ...both, savedDs: 0 }, CTX)
    expect(nightOnly.alternatives.map((o) => o.action)).toEqual(['file_idof_decrease'])
  })
})
