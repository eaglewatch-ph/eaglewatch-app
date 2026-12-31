// The monthly summary's counting. Failures caught: management reading days as cases (a 3-day reason counted three times), two separate unexplained
// streaks folded into one, a two-site case missing from one site, decision shares that do not add up, void days counted, and a month-end streak
// counted with the other month's days.
import { describe, expect, it } from 'vitest'
import { buildSummaryCases, compareSevenDay, comparisonNotes, shareText, summarizeSevenDay, summaryMonths, type SummaryDuty, type SummaryRef } from '../summary'
import { buildSevenDaySummaryWorkbook } from '../summary-xlsx'

let n = 0
const duty = (over: Partial<SummaryDuty> = {}): SummaryDuty => ({
  id: `d${++n}`, guardId: 'g1', guardName: 'Sample, Guard', guardCode: 'G-0001', workDate: '2027-01-10', streakStart: '2027-01-04',
  status: 'pending_sa', submissionId: null, reason: null, relieverAsked: null, siteId: 's1', siteName: 'Store One', siteOpen: true, ...over,
})
const sas = new Map<string, SummaryRef[]>([['s1', [{ id: 'sa1', name: 'Sample SA' }]]])
const counts = (buckets: { key: string; cases: unknown[] }[]) => Object.fromEntries(buckets.filter((b) => b.cases.length).map((b) => [b.key, b.cases.length]))

describe('7th-day monthly summary counting', () => {
  it('counts a 3-day submission once, and two streaks with no reason twice', () => {
    const submitted = ['10', '11', '12'].map((d) => duty({ workDate: `2027-01-${d}`, submissionId: 'sub1', reason: 'emergency', status: 'for_approval' }))
    const cases = buildSummaryCases([
      ...submitted,
      duty({ guardId: 'g2', workDate: '2027-01-10' }), duty({ guardId: 'g2', workDate: '2027-01-11' }),
      duty({ guardId: 'g2', workDate: '2027-01-20', streakStart: '2027-01-14' }),
    ], sas)
    const s = summarizeSevenDay(cases)
    expect(s.total).toBe(3)
    expect(counts(s.reason)).toEqual({ emergency: 1, none: 2 })
    expect(cases.find((c) => c.reason === 'emergency')?.dates).toEqual(['2027-01-10', '2027-01-11', '2027-01-12'])
  })

  it('counts a two-site case at each site and each of those sites’ SAs, a site with no SA under "No SA assigned"', () => {
    const s = summarizeSevenDay(buildSummaryCases([
      duty({ submissionId: 'sub1', reason: 'other', status: 'approved' }),
      duty({ submissionId: 'sub1', reason: 'other', status: 'approved', workDate: '2027-01-11', siteId: 's2', siteName: 'Store Two' }),
    ], sas))
    expect(s.total).toBe(1)
    expect(s.site.map((b) => [b.label, b.cases.length])).toEqual([['Store One', 1], ['Store Two', 1]])
    expect(s.sa.map((b) => [b.label, b.cases.length])).toEqual([['No SA assigned', 1], ['Sample SA', 1]])
  })

  it('calls days of one case with different statuses Mixed, and the decision buckets add up to the total', () => {
    const s = summarizeSevenDay(buildSummaryCases([
      duty({ submissionId: 'sub1', reason: 'other', status: 'approved' }),
      duty({ submissionId: 'sub1', reason: 'other', status: 'rejected', workDate: '2027-01-11' }),
      duty({ guardId: 'g2', submissionId: 'sub2', reason: 'other', status: 'returned' }),
      duty({ guardId: 'g3', submissionId: 'sub3', reason: 'other', status: 'rejected' }),
      duty({ guardId: 'g4' }),
    ], sas))
    expect(counts(s.decision)).toEqual({ pending_sa: 1, returned: 1, rejected: 1, mixed: 1 })
    expect(s.decision.reduce((sum, b) => sum + b.cases.length, 0)).toBe(s.total)
  })

  it('never counts a void day', () => {
    const cases = buildSummaryCases([duty({ status: 'void' }), duty({ guardId: 'g2', status: 'void' }), duty({ guardId: 'g2', workDate: '2027-01-11' })], sas)
    expect(cases.map((c) => c.dates)).toEqual([['2027-01-11']])
  })

  it('a streak across a month end is one case in each month, with that month’s days only', () => {
    const all = ['2027-01-31', '2027-02-01', '2027-02-02'].map((workDate) => duty({ workDate, streakStart: '2027-01-25' }))
    const month = (m: string) => buildSummaryCases(all.filter((d) => d.workDate.startsWith(m)), sas).map((c) => c.dates)
    expect(month('2027-01')).toEqual([['2027-01-31']])
    expect(month('2027-02')).toEqual([['2027-02-01', '2027-02-02']])
  })

  it('offers the months from the floor to the current one across a year end, and only the current one without a floor', () => {
    expect(summaryMonths('2026-12-03', '2027-02-15')).toEqual(['2027-02', '2027-01', '2026-12'])
    expect(summaryMonths(null, '2027-02-15')).toEqual(['2027-02'])
  })

  // Failures caught: a site that went quiet drops off the list; rows matched on the name, so a renamed site reads as one gone and one new;
  // a site with one "no reliever" case the month before shown as 0 because the list itself starts at two.
  it('compares by key with the month before, keeping a site with none now and counting one earlier "no reliever" case', () => {
    const month = (duties: SummaryDuty[]) => summarizeSevenDay(buildSummaryCases(duties, sas))
    const short = (guardId: string, over: Partial<SummaryDuty> = {}) => duty({ guardId, reason: 'no_reliever', ...over })
    const now = month([short('g1'), short('g2')])
    const before = month([
      short('g1', { siteName: 'Store One (old name)' }), duty({ guardId: 'g2', reason: 'emergency' }),
      duty({ guardId: 'g3', siteId: 's2', siteName: 'Store Two' }),
    ])
    const c = compareSevenDay(now, before)
    expect(c.site.map((b) => [b.label, b.cases.length, b.previous])).toEqual([['Store One', 2, 2], ['Store Two', 0, 1]])
    expect(c.relievers.map((b) => [b.key, b.previous])).toEqual([['s1', 1]])
  })

  // Failure caught: in the first month after counting started, the month before is called whole and then called incomplete.
  it('says neither month is complete when the current month is compared with the part-month counting started in', () => {
    expect(comparisonNotes({
      month: '2027-01', currentMonth: '2027-01', floor: '2026-12-03', previous: { state: 'loaded', month: '2026-12', cases: [] },
    })).toEqual(['January 2027 is not over yet, and counting started on December 3, 2026, so neither month is complete.'])
  })

  // Failure caught: a site name that Excel runs as a formula when the download is opened.
  it('writes a site name starting with "=" into the Excel file as text, on both sheets', () => {
    const name = '=HYPERLINK("http://example.invalid","Store")'
    const book = buildSevenDaySummaryWorkbook({
      clientKind: 'mcdonalds', month: '2027-01', currentMonth: '2027-02', floor: null, previous: { state: 'none' },
      cases: buildSummaryCases([duty({ siteName: name })], sas),
    })
    const texts = (sheet: string) => {
      const out: string[] = []
      book.getWorksheet(sheet)!.eachRow((row) => row.eachCell((cell) => { if (String(cell.value).includes('HYPERLINK')) out.push(String(cell.value)) }))
      return out
    }
    expect(texts('Summary')).toEqual([`'${name}`])
    expect(texts('Cases')).toEqual([`'${name}`])
  })

  // Failures caught: a case nobody was asked about counted as No; the shares taken of all cases; a site's three counts not adding up.
  it('counts the reliever answers over the "no reliever" cases only, none never as No', () => {
    const short = (guardId: string, relieverAsked: boolean | null) => duty({ guardId, reason: 'no_reliever', relieverAsked })
    const cases = buildSummaryCases([short('g1', true), short('g2', false), short('g3', null), short('g4', null), duty({ guardId: 'g5', reason: 'emergency' })], sas)
    const s = summarizeSevenDay(cases)
    expect(s.asked.map((b) => [b.label, b.cases.length])).toEqual([['Yes', 1], ['No', 1], ['No answer recorded', 2]])
    expect(s.relievers.map((b) => [b.asked, b.notAsked, b.noAnswer])).toEqual([[1, 1, 2]])

    const book = buildSevenDaySummaryWorkbook({ clientKind: 'mcdonalds', month: '2027-01', currentMonth: '2027-02', floor: null, previous: { state: 'none' }, cases })
    const rows: unknown[][] = []
    book.getWorksheet('Summary')!.eachRow((row) => rows.push((row.values as unknown[]).slice(1)))
    const from = rows.findIndex((r) => r[0] === 'Asked for a reliever? (No reliever cases)')
    expect(rows.slice(from + 1, from + 4).map((r) => [r[0], r[1], r[4]])).toEqual([['Yes', 1, '25%'], ['No', 1, '25%'], ['No answer recorded', 2, '50%']])
    // Failure caught: the download's short-site row loses the three counts the screen shows beside that site.
    const shortFrom = rows.findIndex((r) => r[0] === 'Sites that keep running out of relievers')
    expect(rows.slice(shortFrom, shortFrom + 2).map((r) => r.slice(5))).toEqual([['Asked', 'Did not ask', 'No answer recorded'], [1, 1, 2]])
    const list = book.getWorksheet('Cases')!
    const column = (list.getRow(1).values as unknown[]).indexOf('Reliever asked')
    const answers: string[] = []
    list.eachRow((row, n) => { if (n > 1) answers.push(String(row.getCell(column).value ?? '')) })
    expect(answers.sort()).toEqual(['', 'No', 'No answer recorded', 'No answer recorded', 'Yes'])
  })

  it('never shows a real share as 0%', () => {
    expect(shareText(1, 256)).toBe('<1%')
    expect(shareText(240, 256)).toBe('94%')
    expect(shareText(199, 200)).toBe('>99%')   // one case still open must not read as all of them
    expect(shareText(200, 200)).toBe('100%')
  })
})
