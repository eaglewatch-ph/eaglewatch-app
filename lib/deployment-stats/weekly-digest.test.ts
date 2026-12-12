import { describe, it, expect } from 'vitest'
import {
  DEPARTMENT_SCOPES, DEPARTMENT_SCOPE_LABELS, buildWeeklyDigest, digestFigures, digestSendMonday, digestWeek,
  isFirstMondayOfMonth, restatements, type DigestFigure, type DigestScope,
} from './weekly-digest'
import { buildStatHeadlines, type StatHeadlines } from './headlines'
import { buildKpiTable } from './kpi-table'
import { KPI_SHEET_ROWS } from './kpi-sheet-data'
import { eachDayPHT } from '@/lib/datetime/pht'
import { app, importState } from './__tests__/headlines-fixture'
import type { ImportStateRow, StatRow } from './types'

// Synthetic data only. Week 2-8 Nov 2026 (emailed Monday 9 Nov), the week before 26 Oct-1 Nov.
const WEEK = digestWeek('2026-11-09')!
const THIS_DAYS = eachDayPHT(WEEK.weekStart, WEEK.weekEnd)
const PREV_DAYS = eachDayPHT(WEEK.prevStart, WEEK.prevEnd)
const APP_URL = 'https://example.test'

const stateOf = (awaitingDays: string[]): ImportStateRow[] =>
  [...PREV_DAYS, ...THIS_DAYS].map((d) => importState(d, awaitingDays.includes(d)))
const headlinesFor = (rows: StatRow[], state: ImportStateRow[], w = WEEK): StatHeadlines[] => [
  buildStatHeadlines(rows, { from: w.weekStart, to: w.weekEnd, prevFrom: w.prevStart, prevTo: w.prevEnd }, state),
]
const KPI_TABLE = buildKpiTable(KPI_SHEET_ROWS)

function digest(opts: {
  rows?: StatRow[]; awaiting?: string[]; scope?: DigestScope; emailedPrev?: DigestFigure[] | null
  attachmentNote?: 'attached' | 'failed'; kpiTable?: ReturnType<typeof buildKpiTable>
} = {}) {
  const state = stateOf(opts.awaiting ?? [])
  const [h] = headlinesFor(opts.rows ?? [], state)
  return buildWeeklyDigest({
    week: WEEK, scope: opts.scope ?? 'owner', thisWeek: h, prevWeek: h, importState: state,
    kpiTable: opts.kpiTable ?? KPI_TABLE, emailedPrev: opts.emailedPrev ?? null, appUrl: APP_URL,
    ...(opts.attachmentNote ? { attachmentNote: opts.attachmentNote } : {}),
  })
}

describe('digestWeek', () => {
  it('on a Monday: the week before, the one before that, and the start of the third', () => {
    expect(digestWeek('2026-11-16')).toEqual({
      weekStart: '2026-11-09', weekEnd: '2026-11-15', prevStart: '2026-11-02', prevEnd: '2026-11-08', prev2Start: '2026-10-26',
    })
  })
  it('is null on any other day', () => {
    for (const d of ['2026-11-10', '2026-11-11', '2026-11-15', '2026-11-08']) expect(digestWeek(d), d).toBeNull()
  })
})

describe('digestSendMonday / isFirstMondayOfMonth', () => {
  it('the send Monday is the week start plus 7 days', () => {
    expect(digestSendMonday('2026-11-30')).toBe('2026-12-07')
    expect(digestSendMonday('2026-11-02')).toBe('2026-11-09')
  })
  it('first Monday: a Monday on day 1-7', () => {
    expect(isFirstMondayOfMonth('2026-12-07')).toBe(true)
    expect(isFirstMondayOfMonth('2026-12-14')).toBe(false)
    expect(isFirstMondayOfMonth('2026-12-01')).toBe(false) // a Tuesday
    expect(isFirstMondayOfMonth('2026-06-01')).toBe(true) // a Monday on the 1st
  })
})

describe('department scopes', () => {
  it('every department label exists in the KPI sheet, in sheet order', () => {
    const sheetDepts = [...new Set(KPI_SHEET_ROWS.map((r) => r.dept))]
    for (const label of DEPARTMENT_SCOPE_LABELS) expect(sheetDepts, label).toContain(label)
    expect(DEPARTMENT_SCOPE_LABELS).toEqual(sheetDepts.filter((d) => DEPARTMENT_SCOPE_LABELS.includes(d)))
    expect(Object.values(DEPARTMENT_SCOPES)).toEqual(DEPARTMENT_SCOPE_LABELS)
    expect(DEPARTMENT_SCOPES.hr).toBe('HR')
  })
})

describe('digestFigures', () => {
  it('one figure per headline; import-fed figures carry provisional + the contiguous covered-through day', () => {
    const rows = THIS_DAYS.slice(0, 5).map((d) => app(d, 'resigned', 'total', 1))
    const [h] = headlinesFor(rows, stateOf([THIS_DAYS[5], THIS_DAYS[6]]))
    const figs = digestFigures(h)
    expect(figs.map((f) => f.key)).toEqual(h.items.map((i) => i.key))
    const exits = figs.find((f) => f.key === 'exits')!
    expect(exits).toMatchObject({ valueText: '5', provisional: true, coveredThrough: THIS_DAYS[4] })
    const wf = figs.find((f) => f.key === 'active_workforce')!
    expect(wf).toMatchObject({ provisional: false, coveredThrough: null })
  })
})

describe('the loan figures in the digest (PR 4b, B3)', () => {
  const loanRows = (days: string[], key: string, per: number): StatRow[] => days.map((d) => app(d, key, 'total', per))
  const awaiting = [THIS_DAYS[5], THIS_DAYS[6]]

  it('det: rows beside the totals leave the emailed figures unchanged (#1906)', () => {
    const base = [...loanRows(THIS_DAYS, 'loans_started', 1), ...loanRows(THIS_DAYS, 'loans_returned', 2)]
    const split = THIS_DAYS.flatMap((d) => [
      app(d, 'loans_started', 'det:22222222-2222-4222-8222-222222222222', 1), app(d, 'loans_returned', 'det:none', 2),
    ])
    const figs = (rows: StatRow[]) => digestFigures(headlinesFor(rows, stateOf([]))[0])
    expect(figs([...base, ...split])).toEqual(figs(base))
    expect(figs([...base, ...split]).find((f) => f.key === 'loans_started')).toMatchObject({ valueText: '7' })
  })

  it('count ALL seven days, are not provisional and carry no through note, while movement_in stays provisional', () => {
    const rows = [
      ...loanRows(THIS_DAYS, 'loans_started', 1), ...loanRows(awaiting, 'loans_returned', 2),
      ...THIS_DAYS.map((d) => app(d, 'movement_in', 'total', 1)),
    ]
    const [h] = headlinesFor(rows, stateOf(awaiting))
    const figs = digestFigures(h)
    expect(figs.find((f) => f.key === 'loans_started')).toEqual({
      key: 'loans_started', label: 'Loans started', valueText: '7', provisional: false, coveredThrough: null,
    })
    expect(figs.find((f) => f.key === 'loans_returned')).toMatchObject({ valueText: '4', provisional: false, coveredThrough: null })
    expect(figs.find((f) => f.key === 'movement_in')).toMatchObject({ provisional: true, coveredThrough: THIS_DAYS[4] })
    const d = digest({ rows, awaiting })
    expect(d.text).toContain('Loans started | 7 | —')
    expect(d.html).toContain('Loans returned')
    expect(d.provisional).toBe(true) // still driven by the import-fed lines only
  })

  it('the previous week and the trend ride along', () => {
    const rows = [...loanRows(THIS_DAYS, 'loans_started', 2), ...loanRows(PREV_DAYS, 'loans_started', 1)]
    const [h] = headlinesFor(rows, stateOf([]))
    const item = h.items.find((i) => i.key === 'loans_started')!
    expect([item.valueText, item.prevText, item.trend?.text]).toEqual(['14', '7', '7 more loans than the previous period ↑'])
  })

  it('every scope (owner and each department) carries both figures: the headline table is not scoped', () => {
    const rows = loanRows(THIS_DAYS, 'loans_started', 1)
    for (const scope of ['owner', 'hr', 'deployment', 'discipline', 'accounting', 'operations'] as const) {
      const d = digest({ rows, scope })
      expect(d.text, scope).toContain('Loans started | 7')
      expect(d.text, scope).toContain('Loans returned | —')
      expect(d.figures.this.map((f) => f.key).slice(-2), scope).toEqual(['loans_started', 'loans_returned'])
    }
  })

  it('a week frozen BEFORE 4b has no loan keys in its emailed figures, so they are not restated', () => {
    const rows = loanRows(THIS_DAYS, 'loans_started', 1)
    const now = digestFigures(headlinesFor(rows, stateOf([]))[0])
    const frozen = now.filter((f) => f.key !== 'loans_started' && f.key !== 'loans_returned')
    expect(restatements(frozen, now, '26 Oct–1 Nov')).toEqual([])
    // once emailed with the figure, a changed printed value IS restated
    const emailed = now.map((f) => (f.key === 'loans_started' ? { ...f, valueText: '3' } : f))
    expect(restatements(emailed, now, '26 Oct–1 Nov')).toEqual([
      { label: 'Loans started', period: '26 Oct–1 Nov', emailed: '3', now: '7', nowFinal: true },
    ])
  })
})

describe('restatements', () => {
  const fig = (over: Partial<DigestFigure>): DigestFigure => ({
    key: 'movement_in', label: 'Movements in', valueText: '≈6.8', provisional: false, coveredThrough: null, ...over,
  })
  it('float noise is not a change: emailed ≈6.8 vs a recomputed 6.75 printing ≈6.8', () => {
    expect(restatements([fig({})], [fig({ valueText: '≈6.8' })], '26 Oct–1 Nov')).toEqual([])
  })
  it('provisional to final with the same printed value is not listed', () => {
    expect(restatements([fig({ provisional: true, coveredThrough: '2026-10-29' })], [fig({})], '26 Oct–1 Nov')).toEqual([])
  })
  it('a changed printed value is listed with what was emailed and what it is now', () => {
    const emailed = [fig({ key: 'exits', label: 'Exits', valueText: '≈5', provisional: true, coveredThrough: '2026-10-29' })]
    const now = [fig({ key: 'exits', label: 'Exits', valueText: '7' })]
    expect(restatements(emailed, now, '26 Oct–1 Nov')).toEqual([
      { label: 'Exits', period: '26 Oct–1 Nov', emailed: '≈5 (provisional, through 29 Oct)', now: '7', nowFinal: true },
    ])
  })
  it('no previous email: no restatements', () => {
    expect(restatements(null, [fig({})], '26 Oct–1 Nov')).toEqual([])
  })
  it('a line the previous email did not have is not a restatement', () => {
    expect(restatements([fig({ key: 'exits', label: 'Exits' })], [fig({ valueText: '9' })], 'p')).toEqual([])
  })
})

describe('buildWeeklyDigest', () => {
  it('nothing covered: import-fed lines read "—" / awaiting, never 0; the subject says provisional', () => {
    const d = digest({ awaiting: THIS_DAYS })
    expect(d.subject).toBe('Deployment statistics: 2–8 Nov (provisional)')
    expect(d.provisional).toBe(true)
    expect(d.coveredThrough).toBeNull()
    expect(d.html).toContain('Provisional: no day covered yet · 7 days awaiting the next roster import')
    expect(d.html).toContain('No day covered yet · 7 days awaiting import')
    expect(d.html).not.toMatch(/>0</)
    for (const line of d.text.split('\n')) expect(line, line).not.toMatch(/(^|\s)0(\s|$)/)
    // the movements/exits/net rows print the dash
    const exitsRow = d.html.split('<tr>').find((r) => r.includes('Exits'))!
    expect(exitsRow).toContain('—')
    expect(d.figures.this.find((f) => f.key === 'exits')).toMatchObject({ valueText: '—', provisional: true })
    expect(d.html).toContain('Provisional: the roster import has not covered every day yet; these numbers can still change.')
  })

  it('a final week: plain subject, no provisional note, headline table with both weeks and the change', () => {
    const rows = [
      ...THIS_DAYS.map((d) => app(d, 'resigned', 'total', 1)),
      ...PREV_DAYS.map((d) => app(d, 'resigned', 'total', 2)),
      app(THIS_DAYS[6], 'guard_balance', 'active_workforce', 1800),
    ]
    const d = digest({ rows })
    expect(d.subject).toBe('Deployment statistics: 2–8 Nov')
    expect(d.provisional).toBe(false)
    expect(d.coveredThrough).toBe(WEEK.weekEnd)
    expect(d.html).toContain('Final: every day covered')
    expect(d.html).toContain('2–8 Nov')
    expect(d.html).toContain('26 Oct – 1 Nov')
    expect(d.html).toContain('as of Sun 8 Nov')
    expect(d.html).not.toContain('Provisional: the roster import')
    expect(d.text).toContain('Exits')
  })

  it('lists changed lines since last week\'s email, and omits the section when there is none', () => {
    const rows = PREV_DAYS.map((d) => app(d, 'resigned', 'total', 1)) // exits 7 now
    const emailed: DigestFigure[] = [
      { key: 'exits', label: 'Exits', valueText: '≈5', provisional: true, coveredThrough: '2026-10-29' },
    ]
    const withSection = digest({ rows, emailedPrev: emailed })
    expect(withSection.html).toContain('Changed since last week')
    expect(withSection.html).toContain('emailed ≈5 (provisional, through 29 Oct)')
    expect(withSection.text).toContain('Changed since last week')
    expect(digest({ rows, emailedPrev: null }).html).not.toContain('Changed since last week')
    const same: DigestFigure[] = digestFigures(headlinesFor(rows, stateOf([]))[0])
    expect(digest({ rows, emailedPrev: same }).html).not.toContain('Changed since last week')
  })

  it('escapes interpolated text (a label containing "<")', () => {
    const [h] = headlinesFor([], stateOf([]))
    const evil: StatHeadlines = { ...h, items: h.items.map((i, n) => (n === 0 ? { ...i, label: 'Workforce <b>x</b>' } : i)) }
    const out = buildWeeklyDigest({
      week: WEEK, scope: 'owner', thisWeek: evil, prevWeek: h, importState: stateOf([]), kpiTable: KPI_TABLE,
      emailedPrev: null, appUrl: 'https://example.test/?a=1&b="2"',
    })
    expect(out.html).toContain('Workforce &lt;b&gt;x&lt;/b&gt;')
    expect(out.html).not.toContain('<b>x</b>')
    expect(out.html).toContain('a=1&amp;b=&quot;2&quot;')
  })

  it('the owner scope lists every department\'s KPI section, Management included', () => {
    const d = digest({ scope: 'owner' })
    for (const dept of ['HR', 'Deployment', 'Discipline', 'Accounting', 'Operations', 'Management']) {
      expect(d.html, dept).toContain(`${dept} KPIs, November 2026 to date`)
    }
    expect(d.html.indexOf('HR KPIs')).toBeLessThan(d.html.indexOf('Management KPIs'))
    expect(d.subject).toBe('Deployment statistics: 2–8 Nov (provisional)'.replace(' (provisional)', ''))
  })

  it('a department scope prints only its own KPIs and says so in the subject', () => {
    const d = digest({ scope: 'hr' })
    expect(d.subject).toBe('Deployment statistics + HR KPIs: 2–8 Nov')
    expect(d.html).toContain('HR KPIs')
    for (const other of ['Accounting', 'Deployment', 'Discipline', 'Operations', 'Management']) {
      expect(d.html, other).not.toContain(`${other} KPIs`)
    }
    expect(d.html).toContain('deployment_stats.weekly_digest_department')
  })

  it('a department with no rows prints nothing', () => {
    const table = buildKpiTable(KPI_SHEET_ROWS.filter((r) => r.dept !== 'HR'))
    const d = digest({ scope: 'hr', kpiTable: table })
    expect(d.html).not.toContain('HR KPIs, ')
  })

  it('buttons and footer', () => {
    const d = digest()
    expect(d.html).toContain(`${APP_URL}/dashboard/admin/deployment/statistics?range=custom&amp;from=2026-11-02&amp;to=2026-11-08`)
    expect(d.html).toContain(`${APP_URL}/dashboard/admin/deployment/statistics/monthly-pdf?month=2026-11`)
    expect(d.html).toContain('Open Deployment Statistics')
    expect(d.html).toContain('Monthly PDF')
    expect(d.html).toContain('Eaglewatch · deployment_stats.weekly_digest · you can switch this email off in your notification preferences.')
  })

  it('the estimate footnote shows only when a figure is estimated', () => {
    expect(digest().html).not.toContain('estimated from the roster import')
    const rows = [app(THIS_DAYS[0], 'movement_in', 'total', 0.5, 0.5)]
    expect(digest({ rows }).html).toContain('≈ estimated from the roster import')
  })

  it('attachment note: the month before the send Monday, or the failure line; absent by default', () => {
    // The week 30 Nov-6 Dec is emailed Monday 7 Dec: the report is November.
    const w = digestWeek('2026-12-07')!
    const days = eachDayPHT(w.prevStart, w.weekEnd)
    const state = days.map((x) => importState(x, false))
    const [h] = headlinesFor([], state, w)
    const build = (attachmentNote?: 'attached' | 'failed') =>
      buildWeeklyDigest({
        week: w, scope: 'owner', thisWeek: h, prevWeek: h, importState: state, kpiTable: KPI_TABLE, emailedPrev: null,
        appUrl: APP_URL, ...(attachmentNote ? { attachmentNote } : {}),
      })
    const ok = build('attached')
    expect(ok.html).toContain('The November 2026 report is attached (PDF).')
    expect(ok.text).toContain('The November 2026 report is attached (PDF).')
    const bad = build('failed')
    expect(bad.html).toContain('The monthly PDF could not be attached; download it from the statistics page.')
    expect(bad.text).toContain('The monthly PDF could not be attached; download it from the statistics page.')
    expect(bad.html).not.toContain('is attached')
    const none = build()
    expect(none.html).not.toContain('attached')
    // January send: the report is December of the year before
    const jan = digestWeek('2027-01-04')!
    const [hj] = headlinesFor([], eachDayPHT(jan.prevStart, jan.weekEnd).map((x) => importState(x, false)), jan)
    const j = buildWeeklyDigest({
      week: jan, scope: 'owner', thisWeek: hj, prevWeek: hj, importState: [], kpiTable: KPI_TABLE, emailedPrev: null,
      appUrl: APP_URL, attachmentNote: 'attached',
    })
    expect(j.html).toContain('The December 2026 report is attached (PDF).')
  })
})
