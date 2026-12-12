// __tests__/lib/sa-payroll/duty-ledger.test.ts
import { describe, it, expect } from 'vitest'
import { buildDutyLedger, phtDateOf, type LedgerInput, type SoundoffInput } from '@/lib/sa-payroll/duty-ledger'
import type { ActivityInput, CoverupInput } from '@/lib/sa-payroll/duty-ledger'

const SETTINGS = { regularDutyHours: 12, pointEventCreditMins: 60, idleMinGapMins: 0 }

// PHT wall-clock helper: '2026-06-16 22:00' PHT → UTC ISO
const pht = (date: string, time: string) => new Date(`${date}T${time}:00+08:00`).toISOString()

const so = (over: Partial<SoundoffInput> & { submittedAt: string; type: 'start' | 'end' }): SoundoffInput => ({
  status: 'on_duty', shift: 'NS', ...over,
})

function build(over: Partial<LedgerInput>): ReturnType<typeof buildDutyLedger> {
  return buildDutyLedger({
    periodStart: '2026-06-16', periodEnd: '2026-06-30',
    soundoffs: [], activities: [], coverups: [], settings: SETTINGS,
    ...over,
  })
}

const act = (over: Partial<ActivityInput> & { startAt: string }): ActivityInput => ({
  kind: 'other_activity', bucket: 'operation', endAt: null, ...over,
})
const cover = (over: Partial<CoverupInput> & { workDate: string }): CoverupInput => ({
  dtrEntryId: 'dtr-1', detachmentName: 'McDo Bamban Tarlac', clientName: "McDonald's",
  shift: 'Dayshift', timeIn: null, timeOut: null, hoursWorked: null, deepLink: null, scopeKey: 'det-1|store-1', ...over,
})

describe('phtDateOf', () => {
  it('converts UTC evening to next PHT date', () => {
    expect(phtDateOf('2026-06-16T17:00:00.000Z')).toBe('2026-06-17') // 01:00 PHT
  })
})

describe('pairing', () => {
  it('pairs start→end and measures exact minutes (overnight → start date)', () => {
    const r = build({ soundoffs: [
      so({ submittedAt: pht('2026-06-16', '22:00'), type: 'start' }),
      so({ submittedAt: pht('2026-06-17', '10:20'), type: 'end' }),
    ] })
    expect(r.duties).toHaveLength(1)
    expect(r.duties[0].durationMins).toBe(740)
    expect(r.duties[0].workDate).toBe('2026-06-16') // overnight attributes to START date
    expect(r.openDuties).toHaveLength(0)
    expect(r.totals.workedMins).toBe(740)
  })

  it('unpaired start → open duty, 0 worked minutes, blocks count', () => {
    const r = build({ soundoffs: [so({ submittedAt: pht('2026-06-20', '06:00'), type: 'start' })] })
    expect(r.duties).toHaveLength(0)
    expect(r.openDuties).toEqual([
      { at: pht('2026-06-20', '06:00'), kind: 'unpaired_start', workDate: '2026-06-20' },
    ])
    expect(r.totals.workedMins).toBe(0)
    expect(r.totals.openDutyCount).toBe(1)
  })

  it('orphan end → open duty', () => {
    const r = build({ soundoffs: [so({ submittedAt: pht('2026-06-20', '18:00'), type: 'end' })] })
    expect(r.duties).toHaveLength(0)
    expect(r.openDuties[0].kind).toBe('orphan_end')
  })

  it('two starts in a row: first pairs, stray flagged', () => {
    const r = build({ soundoffs: [
      so({ submittedAt: pht('2026-06-20', '08:00'), type: 'start' }),
      so({ submittedAt: pht('2026-06-20', '08:05'), type: 'start' }),
      so({ submittedAt: pht('2026-06-20', '20:00'), type: 'end' }),
    ] })
    expect(r.duties).toHaveLength(1)
    expect(r.duties[0].durationMins).toBe(720)
    expect(r.duties[0].startAt).toBe(pht('2026-06-20', '08:00'))
    expect(r.openDuties).toEqual([
      { at: pht('2026-06-20', '08:05'), kind: 'unpaired_start', workDate: '2026-06-20' },
    ])
  })

  it('end more than 24h after start does NOT pair — both flagged', () => {
    const r = build({ soundoffs: [
      so({ submittedAt: pht('2026-06-20', '08:00'), type: 'start' }),
      so({ submittedAt: pht('2026-06-21', '09:00'), type: 'end' }),
    ] })
    expect(r.duties).toHaveLength(0)
    expect(r.openDuties.map((o) => o.kind)).toEqual(['unpaired_start', 'orphan_end'])
  })

  it('duty starting the day BEFORE the period is excluded from totals (± 1-day fetch)', () => {
    const r = build({ soundoffs: [
      so({ submittedAt: pht('2026-06-15', '22:00'), type: 'start' }),
      so({ submittedAt: pht('2026-06-16', '06:00'), type: 'end' }),
    ] })
    expect(r.duties).toHaveLength(0) // workDate 2026-06-15 < periodStart
    expect(r.totals.workedMins).toBe(0)
  })

  it('duty starting on the LAST period day pairing into the +1 day is included', () => {
    const r = build({ soundoffs: [
      so({ submittedAt: pht('2026-06-30', '22:00'), type: 'start' }),
      so({ submittedAt: pht('2026-07-01', '06:00'), type: 'end' }),
    ] })
    expect(r.duties).toHaveLength(1)
    expect(r.duties[0].workDate).toBe('2026-06-30')
    expect(r.totals.workedMins).toBe(480)
  })

  it('open duty OUTSIDE the period does not block this period', () => {
    const r = build({ soundoffs: [so({ submittedAt: pht('2026-06-15', '08:00'), type: 'start' })] })
    expect(r.totals.openDutyCount).toBe(0)
  })
})

describe('day-offs', () => {
  it('day-off = 0 hours, counted once per date', () => {
    const r = build({ soundoffs: [
      so({ submittedAt: pht('2026-06-18', '08:00'), type: 'start', status: 'day_off' }),
      so({ submittedAt: pht('2026-06-18', '08:05'), type: 'start', status: 'day_off' }), // duplicate same day
      so({ submittedAt: pht('2026-06-19', '08:00'), type: 'start', status: 'day_off' }),
    ] })
    expect(r.dayOffs).toEqual([{ workDate: '2026-06-18' }, { workDate: '2026-06-19' }])
    expect(r.totals.dayOffCount).toBe(2)
    expect(r.totals.workedMins).toBe(0) // THE phantom-48h fix
    expect(r.duties).toHaveLength(0)   // day-off rows never enter pairing
  })

  it('day-off + duty on the same day: duty pays, dayoff_conflict flag', () => {
    const r = build({ soundoffs: [
      so({ submittedAt: pht('2026-06-18', '00:30'), type: 'start', status: 'day_off' }),
      so({ submittedAt: pht('2026-06-18', '08:00'), type: 'start' }),
      so({ submittedAt: pht('2026-06-18', '20:00'), type: 'end' }),
    ] })
    expect(r.duties[0].durationMins).toBe(720)
    expect(r.duties[0].flags).toContain('dayoff_conflict')
    expect(r.totals.dayOffCount).toBe(1)
    expect(r.totals.workedMins).toBe(720)
  })
})

describe('day-off work folds into worked hours', () => {
  const dayOff = so({ submittedAt: pht('2026-06-18', '00:05'), type: 'start', status: 'day_off' })

  it('rest-day activity counts as regular worked time', () => {
    const r = build({
      soundoffs: [dayOff],
      activities: [act({ kind: 'other_activity', bucket: 'admin', startAt: pht('2026-06-18', '09:00'), endAt: pht('2026-06-18', '12:00') })],
    })
    expect(r.totals.workedMins).toBe(180)
    expect(r.totals.regularMins).toBe(180)
    expect(r.totals.otMins).toBe(0)
    expect(r.totals.dayOffWorkMins).toBe(180)
    expect(r.totals.dayOffCount).toBe(1) // still a declared day-off
    const d = r.duties.find((x) => x.flags.includes('dayoff_work'))!
    expect(d.workDate).toBe('2026-06-18')
    expect(d.durationMins).toBe(180)
    expect(d.activeMins).toBe(180)
    expect(d.idleMins).toBe(0)
  })

  it('overlapping rest-day activities never double-count', () => {
    const r = build({
      soundoffs: [dayOff],
      activities: [
        act({ startAt: pht('2026-06-18', '09:00'), endAt: pht('2026-06-18', '11:00') }),
        act({ startAt: pht('2026-06-18', '10:00'), endAt: pht('2026-06-18', '12:00') }),
      ],
    })
    expect(r.totals.dayOffWorkMins).toBe(180)
    expect(r.totals.workedMins).toBe(180)
  })

  it('a point-event on a day-off earns the credit as worked time', () => {
    const r = build({
      settings: { ...SETTINGS, pointEventCreditMins: 60 },
      soundoffs: [dayOff],
      activities: [act({ kind: 'incident', bucket: 'admin', startAt: pht('2026-06-18', '13:00') })],
    })
    expect(r.totals.dayOffWorkMins).toBe(60)
    expect(r.totals.workedMins).toBe(60)
  })

  it('rest-day work past the threshold splits into OT', () => {
    const r = build({
      settings: { ...SETTINGS, regularDutyHours: 2 },
      soundoffs: [dayOff],
      activities: [act({ startAt: pht('2026-06-18', '08:00'), endAt: pht('2026-06-18', '11:00') })],
    })
    expect(r.totals.regularMins).toBe(120)
    expect(r.totals.otMins).toBe(60)
    expect(r.totals.dayOffWorkMins).toBe(180)
  })

  it('does not double-count activity already inside a paid sound-off duty on a day-off', () => {
    const r = build({
      soundoffs: [
        dayOff,
        so({ submittedAt: pht('2026-06-18', '08:00'), type: 'start' }),
        so({ submittedAt: pht('2026-06-18', '20:00'), type: 'end' }),
      ],
      activities: [
        act({ startAt: pht('2026-06-18', '09:00'), endAt: pht('2026-06-18', '11:00') }), // inside the duty
        act({ startAt: pht('2026-06-18', '21:00'), endAt: pht('2026-06-18', '22:00') }), // after the duty
      ],
    })
    // duty pays 720; only the 21:00–22:00 (60m) outside it is extra day-off work
    expect(r.totals.workedMins).toBe(720 + 60)
    expect(r.totals.dayOffWorkMins).toBe(720 + 60)
  })

  it('off-duty activity on a NORMAL day still does not count as worked', () => {
    const r = build({
      activities: [act({ startAt: pht('2026-06-21', '09:00'), endAt: pht('2026-06-21', '10:00') })],
    })
    expect(r.totals.workedMins).toBe(0)
    expect(r.totals.dayOffWorkMins).toBe(0)
  })
})

describe('regular/OT split', () => {
  it('splits at the threshold', () => {
    const r = build({ soundoffs: [
      so({ submittedAt: pht('2026-06-16', '22:00'), type: 'start' }),
      so({ submittedAt: pht('2026-06-17', '10:20'), type: 'end' }),
    ] })
    expect(r.duties[0].regularMins).toBe(720)
    expect(r.duties[0].otMins).toBe(20)
    expect(r.totals.regularMins).toBe(720)
    expect(r.totals.otMins).toBe(20)
  })

  it('exactly at threshold → 0 OT', () => {
    const r = build({ soundoffs: [
      so({ submittedAt: pht('2026-06-20', '08:00'), type: 'start' }),
      so({ submittedAt: pht('2026-06-20', '20:00'), type: 'end' }),
    ] })
    expect(r.duties[0].otMins).toBe(0)
  })

  it('honors a non-default threshold setting', () => {
    const r = build({
      settings: { ...SETTINGS, regularDutyHours: 8 },
      soundoffs: [
        so({ submittedAt: pht('2026-06-20', '08:00'), type: 'start' }),
        so({ submittedAt: pht('2026-06-20', '20:20'), type: 'end' }),
      ],
    })
    expect(r.duties[0].regularMins).toBe(480)
    expect(r.duties[0].otMins).toBe(260)
  })
})

describe('active / idle (gap-based)', () => {
  const duty = [
    so({ submittedAt: pht('2026-06-20', '08:00'), type: 'start' }),
    so({ submittedAt: pht('2026-06-20', '20:00'), type: 'end' }),
  ]

  it('unions activity intervals, clamps to the duty window, derives gaps', () => {
    const r = build({
      soundoffs: duty,
      activities: [
        // SP inspection 09:00–09:40 (actual 40 min, no 60-min floor)
        act({ kind: 'inspection_sp', bucket: 'mcdo', startAt: pht('2026-06-20', '09:00'), endAt: pht('2026-06-20', '09:40') }),
        // other activity 10:00–12:00
        act({ startAt: pht('2026-06-20', '10:00'), endAt: pht('2026-06-20', '12:00') }),
        // DET inspection at 13:00 → +60 min credit
        act({ kind: 'inspection_det', bucket: 'mcdo', startAt: pht('2026-06-20', '13:00') }),
      ],
    })
    const d = r.duties[0]
    expect(d.activeMins).toBe(40 + 120 + 60)
    expect(d.idleMins).toBe(720 - 220)
    expect(d.idleGaps.map((g) => g.mins)).toEqual([60, 20, 60, 360]) // 08–09, 09:40–10, 12–13, 14–20
  })

  it('overlapping activities never double-count', () => {
    const r = build({
      soundoffs: duty,
      activities: [
        act({ startAt: pht('2026-06-20', '09:00'), endAt: pht('2026-06-20', '11:00') }),
        act({ startAt: pht('2026-06-20', '10:00'), endAt: pht('2026-06-20', '12:00') }),
      ],
    })
    expect(r.duties[0].activeMins).toBe(180)
  })

  it('activity spanning the duty edge: only in-window part is active, FULL span in bucket mix', () => {
    const r = build({
      soundoffs: duty,
      activities: [act({ startAt: pht('2026-06-20', '19:00'), endAt: pht('2026-06-20', '21:00') })],
    })
    expect(r.duties[0].activeMins).toBe(60)          // 19:00–20:00 inside
    expect(r.totals.bucketMins.operation).toBe(120)  // full 2h in the mix
    expect(r.activities[0].offDuty).toBe(false)
  })

  it('activity outside any duty: offDuty flag, in bucket mix, not in active', () => {
    const r = build({
      soundoffs: duty,
      activities: [act({ startAt: pht('2026-06-21', '09:00'), endAt: pht('2026-06-21', '10:00') })],
    })
    expect(r.duties[0].activeMins).toBe(0)
    expect(r.activities[0].offDuty).toBe(true)
    expect(r.totals.bucketMins.operation).toBe(60)
  })

  it('point-event credit honors the setting', () => {
    const r = build({
      settings: { ...SETTINGS, pointEventCreditMins: 30 },
      soundoffs: duty,
      activities: [act({ kind: 'incident', bucket: 'mcdo', startAt: pht('2026-06-20', '13:00') })],
    })
    expect(r.duties[0].activeMins).toBe(30)
    expect(r.totals.bucketMins.mcdo).toBe(30)
  })

  it('min-gap setting filters small gaps out of idle (softer knob, default off)', () => {
    const r = build({
      settings: { ...SETTINGS, idleMinGapMins: 60 },
      soundoffs: duty,
      activities: [
        act({ startAt: pht('2026-06-20', '09:00'), endAt: pht('2026-06-20', '09:40') }),
        act({ startAt: pht('2026-06-20', '10:00'), endAt: pht('2026-06-20', '14:00') }),
      ],
    })
    // gaps: 08–09 (60✓), 09:40–10:00 (20✗), 14–20 (360✓)
    expect(r.duties[0].idleMins).toBe(60 + 360)
    expect(r.duties[0].idleGaps.map((g) => g.mins)).toEqual([60, 360])
  })

  it('activity on a non-period date is excluded from the bucket mix', () => {
    const r = build({
      activities: [act({ startAt: pht('2026-07-01', '09:00'), endAt: pht('2026-07-01', '10:00') })],
    })
    expect(r.activities).toHaveLength(0)
    expect(r.totals.bucketMins.operation).toBe(0)
  })
})

describe('cover-up precedence (guard duty precedes SA duty)', () => {
  it('overlap is deducted from the SA duty and re-splits regular/OT', () => {
    const r = build({
      soundoffs: [
        so({ submittedAt: pht('2026-06-20', '06:00'), type: 'start' }),
        so({ submittedAt: pht('2026-06-20', '20:00'), type: 'end' }),  // raw 14h
      ],
      coverups: [cover({
        workDate: '2026-06-20',
        timeIn: pht('2026-06-20', '06:00'), timeOut: pht('2026-06-20', '12:00'), // 6h overlap
      })],
    })
    const d = r.duties[0]
    expect(d.coverupOverlapMins).toBe(360)
    expect(d.durationMins).toBe(480)         // 14h − 6h net
    expect(d.regularMins).toBe(480)          // re-split on NET: under 12h → all regular
    expect(d.otMins).toBe(0)
    expect(d.flags).toContain('coverup_overlap')
    expect(r.totals.workedMins).toBe(480)
    expect(r.totals.coverupCount).toBe(1)
    expect(r.totals.coverupMins).toBe(360)
  })

  it('activity during the cover-up overlap does not count as SA active time', () => {
    const r = build({
      soundoffs: [
        so({ submittedAt: pht('2026-06-20', '06:00'), type: 'start' }),
        so({ submittedAt: pht('2026-06-20', '18:00'), type: 'end' }),
      ],
      coverups: [cover({
        workDate: '2026-06-20',
        timeIn: pht('2026-06-20', '06:00'), timeOut: pht('2026-06-20', '12:00'),
      })],
      activities: [act({ startAt: pht('2026-06-20', '08:00'), endAt: pht('2026-06-20', '09:00') })],
    })
    expect(r.duties[0].activeMins).toBe(0)   // 08–09 sits inside the cover-up window
    expect(r.duties[0].idleMins).toBe(360)   // effective 12:00–18:00, all uncovered
  })

  it('cover-up with no overlap still counts in the stat, deducts nothing', () => {
    const r = build({
      soundoffs: [
        so({ submittedAt: pht('2026-06-21', '08:00'), type: 'start' }),
        so({ submittedAt: pht('2026-06-21', '20:00'), type: 'end' }),
      ],
      coverups: [cover({
        workDate: '2026-06-20',
        timeIn: pht('2026-06-20', '06:00'), timeOut: pht('2026-06-20', '18:00'),
      })],
    })
    expect(r.duties[0].durationMins).toBe(720)
    expect(r.duties[0].coverupOverlapMins).toBe(0)
    expect(r.duties[0].flags).not.toContain('coverup_overlap')
    expect(r.totals.coverupCount).toBe(1)
    expect(r.totals.coverupMins).toBe(720)
  })

  it('cover-up with hours but no timestamps: stat only (uses hours_worked), no deduction, no window', () => {
    const r = build({
      coverups: [cover({ workDate: '2026-06-20', hoursWorked: 12 })],
    })
    expect(r.coverUps[0].hours).toBe(12)
    expect(r.totals.coverupMins).toBe(720)
  })

  it('cover-up outside the period is excluded from the stat', () => {
    const r = build({ coverups: [cover({ workDate: '2026-07-05', hoursWorked: 12 })] })
    expect(r.coverUps).toHaveLength(0)
    expect(r.totals.coverupCount).toBe(0)
  })
})

describe('soundoff row id threading', () => {
  it('threads the soundoff row id onto open duties', () => {
    const summary = buildDutyLedger({
      periodStart: '2026-07-01',
      periodEnd: '2026-07-15',
      soundoffs: [
        { id: 'row-1', submittedAt: '2026-07-02T22:00:00Z', type: 'start', status: 'on_duty', shift: 'NS' },
      ],
      activities: [],
      coverups: [],
      settings: { regularDutyHours: 12, pointEventCreditMins: 60, idleMinGapMins: 0 },
    })
    expect(summary.openDuties).toHaveLength(1)
    expect(summary.openDuties[0].id).toBe('row-1')
    expect(summary.openDuties[0].kind).toBe('unpaired_start')
  })
})
