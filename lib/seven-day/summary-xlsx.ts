// The 7th-Day Duty monthly summary as a workbook: sheet "Summary" (the two months, what to know about them, and every row of the breakdowns and of
// the sites short of relievers, those with their reliever answers, beside the month before) and sheet "Cases" (the cases the screen's drawers list). Counted by the same functions as
// the screen. Pure apart from ExcelJS; hardenWorksheet runs last, so a site named "=HYPERLINK(…)" opens as text.
import ExcelJS from 'exceljs'
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { hardenWorksheet } from '@/lib/spreadsheet-injection'
import { REASON_PRESET_LABELS, asksForReliever } from './presets'
import { compareSevenDay, comparisonNotes, longMonth, shareText, summarizeSevenDay, type PreviousMonth, type SummaryCase } from './summary'
import { SEVEN_DAY_STATUS_LABELS, type SevenDayClientKind } from './types'

const CLIENT_NAMES: Record<SevenDayClientKind, string> = { mcdonalds: 'McDonald’s', 'planet-sports': 'Planet Sports' }

const CASE_COLUMNS: [header: string, width: number][] = [
  ['Guard', 30], ['Code', 12], ['Dates', 40], ['Sites', 36], ['Security Assistants', 28], ['Reason', 30], ['Reliever asked', 20], ['Decision', 24],
]

export function buildSevenDaySummaryWorkbook(input: {
  clientKind: SevenDayClientKind
  month: string
  currentMonth: string
  floor: string | null
  cases: SummaryCase[]
  previous: PreviousMonth
}): ExcelJS.Workbook {
  const { clientKind, month, cases, previous } = input
  const counts = compareSevenDay(summarizeSevenDay(cases), previous.state === 'loaded' ? summarizeSevenDay(previous.cases) : null)
  const workbook = new ExcelJS.Workbook()

  const summary = workbook.addWorksheet('Summary')
  ;[48, 16, 14, 10, 10, 10, 14, 20].forEach((w, i) => { summary.getColumn(i + 1).width = w })
  summary.addRow([`7th-Day Duty monthly summary, ${CLIENT_NAMES[clientKind]}`]).font = { bold: true, size: 14 }
  summary.addRow(['Month', longMonth(month)])
  summary.addRow(['Month before', previous.state === 'none' ? 'None' : longMonth(previous.month)])
  for (const note of [
    ...comparisonNotes(input),
    'Counts cases, not days: one reason from the SA counts once, even when it covers several days. Voided days are left out.',
    'A case with days at two sites counts once at each site, and once for each current SA of its sites.',
  ]) summary.addRow([note])

  const table = (title: string, rows: [label: string, cases: number, previous: number | null, share: string, ...more: number[]][], moreHeaders: string[] = []) => {
    summary.addRow([])
    summary.addRow([title, 'Cases', 'Month before', 'Change', 'Share', ...moreHeaders]).font = { bold: true }
    // With nothing to compare with, the two comparison cells stay blank.
    for (const [label, now, before, share, ...more] of rows) summary.addRow([label, now, before, before === null ? null : now - before, share, ...more])
  }
  const rows = (list: typeof counts.site, total = counts.total) =>
    list.map((b): [string, number, number | null, string] => [b.label, b.cases.length, b.previous, shareText(b.cases.length, total)])
  table('Total', [['All cases', counts.total, counts.previousTotal, '']])
  table('Decision', rows(counts.decision))
  table('Reason', rows(counts.reason))
  table('Asked for a reliever? (No reliever cases)', rows(counts.asked, counts.asked.reduce((n, b) => n + b.cases.length, 0)))
  table('Site', rows(counts.site))
  table('Security Assistant', rows(counts.sa))
  table('Sites that keep running out of relievers', counts.relievers.map((b) => [...rows([b])[0], b.asked, b.notAsked, b.noAnswer]), ['Asked', 'Did not ask', 'No answer recorded'])

  const list = workbook.addWorksheet('Cases')
  list.addRow(CASE_COLUMNS.map(([header]) => header)).font = { bold: true }
  CASE_COLUMNS.forEach(([, width], i) => { list.getColumn(i + 1).width = width })
  for (const c of cases) {
    list.addRow([
      c.guardName,
      c.guardCode ?? '',
      c.dates.map((d) => formatShortDatePHT(d, { year: true })).join('; '),
      c.sites.map((s) => s.name).join('; '),
      c.sas.map((s) => s.name).join('; '),
      c.reason ? REASON_PRESET_LABELS[c.reason] : 'No reason yet',
      !c.reason || !asksForReliever(c.reason) ? '' : c.relieverAsked === null ? 'No answer recorded' : c.relieverAsked ? 'Yes' : 'No',
      c.outcome === 'mixed' ? 'Mixed' : SEVEN_DAY_STATUS_LABELS[c.outcome],
    ])
  }
  list.views = [{ state: 'frozen', xSplit: 1, ySplit: 1 }]
  list.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: CASE_COLUMNS.length } }

  hardenWorksheet(summary)
  hardenWorksheet(list)
  return workbook
}
