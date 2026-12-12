// lib/dashboard/export/pdf/DeploymentStatsMonthlyPdf.tsx
// The Deployment statistics monthly report PDF: headline numbers, three charts, the Daily Report grid and the
// Departmental KPIs of one month. SERVER-ONLY (react-pdf), rendered by the statistics monthly-pdf route (and, in PR 5b,
// by the first-Monday email attachment) through `renderMonthlyReportPdf`.
//
// Every number is already formatted by the model builders (`buildMonthlyReport`); this file only lays text out. The
// pure text helpers below (banner, headline cells, Daily Report blocks, footnotes) are exported so the wording that
// matters (PROVISIONAL, "covered through", the † footnote) is tested without parsing a binary PDF.

import path from 'path'
import { Document, Font, Page, Text, View, renderToBuffer } from '@react-pdf/renderer'
import { formatStatValue } from '@/lib/deployment-stats/format'
import { formatDayMonth } from '@/lib/deployment-stats/import-explain'
import { DEPLOYMENT_CARD_ESTIMATE_NOTE } from '@/lib/deployment-stats/dashboard-card'
import {
  RETURN_NOW_LAST_UNFILED_MONTH, UNFILED_ROW_IDS, columnBlocks, returnNowDaggerApplies, returnNowFootnote, type KpiMonthRow, type MonthlyReportModel,
} from '@/lib/deployment-stats/monthly-report'
import type { StatHeadline, StatHeadlines } from '@/lib/deployment-stats/headlines'
import { aggregateCellStats, summaryColumnLabel, type SummaryTable } from '@/lib/deployment-stats/summary-table'
import { ChartLegend, PdfBarChart, PdfLineChart } from './pdf-charts'
import { Letterhead, PDF_COLORS, pdfStyles } from './styles'

// The built-in Helvetica (WinAnsi) has no ≈, no − (U+2212) and no arrows: they print as stray letters (≈ became "H"), and the
// statistics text uses all of them. The vendored Arimo (metrically Helvetica) carries them. It ships no italic, so a
// provisional KPI cell is marked by its muted colour and the word "provisional" instead.
const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'ArimoStats',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'), fontWeight: 'bold' },
  ],
})
const REGULAR = { fontFamily: 'ArimoStats', fontWeight: 'normal' } as const
const BOLD = { fontFamily: 'ArimoStats', fontWeight: 'bold' } as const
const PAGE = { ...pdfStyles.page, ...REGULAR, paddingBottom: 30 }

const AWAITING_BG = '#fef3c7'
const PROVISIONAL_RED = '#b91c1c'
const AWAITING_MARKER = '…'
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December',
]

// ── Pure text helpers ───────────────────────────────────────────────────────────────────────────────────────────

/** The red box under the title; null when every day of the month is covered. */
export function provisionalBox(model: MonthlyReportModel): { title: string; body: string } | null {
  if (!model.coverage.provisional) return null
  return {
    title: 'PROVISIONAL',
    body: `${model.coverage.text}. Figures marked … or “provisional” may still change once the next roster import arrives.`,
  }
}

export type HeadlineCell = { label: string; value: string; prev: string; trend: string | null; note: string | null; asOf: string | null }

/** One headline tile: label, value, "prev: …", the trend sentence, the coverage note. */
export function headlineCell(item: StatHeadline): HeadlineCell {
  return {
    label: item.label,
    value: item.valueText,
    prev: `prev: ${item.prevText}`,
    trend: item.trend?.text ?? null,
    note: item.note,
    asOf: item.asOfDay ? `as of ${formatDayMonth(item.asOfDay)}` : null,
  }
}

export type DailyReportRow = { id: string; label: string; indent: number; emphasis: boolean; dagger: boolean; cells: string[]; total: string | null }
export type DailyReportBlock = {
  /** Header texts, one per day column of the block. */
  columns: Array<{ primary: string; secondary: string; awaiting: boolean }>
  sections: Array<{ id: string; title: string; rows: DailyReportRow[] }>
  /** Only the last block carries the Total column. */
  hasTotal: boolean
}

/** The Daily Report split into blocks of 16 day columns (the landscape page width), all texts formatted. An import-fed
 *  row prints "—" on a day still awaiting the roster import (the stored value is a placeholder, an awaiting day is a gap
 *  never 0), and its Total sums the covered days only, so the page never totals what it does not show. */
export function dailyReportBlocks(
  summary: SummaryTable, reportMonth: string, lastUnfiledMonth: string = RETURN_NOW_LAST_UNFILED_MONTH,
): DailyReportBlock[] {
  const dagger = returnNowDaggerApplies(reportMonth, lastUnfiledMonth)
  const indexes = summary.columns.map((_, i) => i)
  const blocks = columnBlocks(indexes, 16)
  const gap = (row: SummaryTable['sections'][number]['rows'][number], i: number): boolean => row.importFed && summary.columns[i].awaiting
  return blocks.map((idx, b) => ({
    columns: idx.map((i) => {
      const c = summary.columns[i]
      return { ...summaryColumnLabel(c.day, 'day'), awaiting: c.awaiting }
    }),
    hasTotal: b === blocks.length - 1,
    sections: summary.sections
      .filter((s) => s.rows.length > 0)
      .map((s) => ({
        id: s.id,
        title: s.title,
        rows: s.rows.map((r) => {
          const stat = r.importFed && summary.columns.some((c) => c.awaiting)
            ? aggregateCellStats(r.cells.filter((_, i) => !gap(r, i)), r.aggregate)
            : { value: r.total, hasEstimate: r.totalHasEstimate, estimated: r.totalEstimated }
          const value = stat?.value ?? null
          const total = formatStatValue(value, { style: 'report', hasEstimate: stat?.hasEstimate ?? false, estimated: stat?.estimated ?? 0 })
          return {
            id: r.id,
            label: r.label,
            indent: r.indent,
            emphasis: r.emphasis,
            dagger: dagger && UNFILED_ROW_IDS.has(r.id),
            cells: idx.map((i) => {
              if (gap(r, i)) return '—'
              const c = r.cells[i]
              return formatStatValue(c.value, { style: 'report', hasEstimate: c.hasEstimate === true, estimated: c.estimated })
            }),
            total: value === null ? '—' : r.aggregate === 'avg' ? `avg ${total}` : total,
          }
        }),
      })),
  }))
}

/** Footnotes printed under the Daily Report. The † note appears only when an unfiled-status row is on the page AND the
 *  report month is not after the month the fixed "Return now" button reached production (RETURN_NOW_LAST_UNFILED_MONTH). */
export function dailyReportFootnotes(model: MonthlyReportModel, lastUnfiledMonth: string = RETURN_NOW_LAST_UNFILED_MONTH): string[] {
  const notes: string[] = []
  const s = model.summary
  const shown = (r: SummaryTable['sections'][number]['rows'][number], i: number) => !(r.importFed && s.columns[i].awaiting)
  // The Total's estimate comes from its observed cells, so the cells that print decide whether the ≈ note is needed.
  const anyEstimate = s.sections.some((sec) => sec.rows.some((r) => r.cells.some((c, i) => c.hasEstimate === true && c.value !== null && shown(r, i))))
  if (anyEstimate) notes.push(`${DEPLOYMENT_CARD_ESTIMATE_NOTE}.`)
  if (s.columns.some((c) => c.awaiting)) {
    notes.push(`${AWAITING_MARKER} = awaiting the roster import: shaded columns may still change, and import-fed rows print — for those days (not known yet) and leave them out of the Total. Under investigation prints — on those days too (only part of it is in until the import arrives). Hand-entered rows keep their typed-in counts.`)
  }
  if (returnNowDaggerApplies(model.month.month, lastUnfiledMonth) && s.sections.some((sec) => sec.rows.some((r) => UNFILED_ROW_IDS.has(r.id)))) {
    notes.push(returnNowFootnote(lastUnfiledMonth))
  }
  return notes
}

const monthName = (day: string): string => `${MONTH_NAMES[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`

/** The year column says what it holds: a month-to-date report's year figure stops at the month before it, so it is not
 *  headed "to date" beside a month it leaves out. */
export function kpiColumnLabels(model: MonthlyReportModel): { month: string; prev: string; ytd: string } {
  const { month: key, monthToDate } = model.month
  const year = key.slice(0, 4)
  const monthNo = Number(key.slice(5, 7))
  const ytd = !monthToDate ? `${year} to date` : monthNo === 1 ? `${year} (no month ended yet)` : `${year} through ${MONTH_NAMES[monthNo - 2]}`
  return { month: model.month.label, prev: monthName(model.month.prevFrom), ytd }
}

/** The notes under the headline grid on what the previous-period values and trends compare. */
export function comparisonNotes(headlines: Pick<StatHeadlines, 'pairedSuffix' | 'prevTruncated'>): string[] {
  const notes: string[] = []
  if (headlines.pairedSuffix) notes.push(`Movement in, movement out, net movement and exit trends compare matched days of the previous month ${headlines.pairedSuffix}; loan trends use every day, as loans need no import.`)
  if (headlines.prevTruncated) {
    const m = /^\(first (\d+) of (\d+) days of the previous period\)$/.exec(headlines.prevTruncated)
    notes.push(m
      ? `Movement, loan and exit totals (and their trends) compare the first ${m[1]} of the previous period’s ${m[2]} days, so both sides cover the same days; level figures (active workforce, IDOF, temporary out, lacking relievers) show the previous month’s last value.`
      : `Previous values and trends cover only part of the previous period ${headlines.prevTruncated}.`)
  }
  return notes
}

/** Shown instead of an empty table when a one-department report has no KPI rows. */
export const NO_DEPARTMENT_KPI_ROWS = 'No KPI rows for this department.'

export const KPI_SOURCE_NOTE = 'S = KPI sheet, A = app, D = derived'

/** The report's name: "October 2026" for the whole report, "October 2026 · HR KPIs" for one department's. */
export const reportSubject = (model: MonthlyReportModel, month: string = model.month.label): string =>
  model.department ? `${month} · ${model.department} KPIs` : month

export const reportFooter = (model: MonthlyReportModel, page: number, total: number): string =>
  `Eaglewatch · Deployment statistics ${reportSubject(model, model.month.month)} · page ${page} of ${total}`

// ── Layout ──────────────────────────────────────────────────────────────────────────────────────────────────────

const CHART_W = 539 // A4 portrait width 595 less 2 × 28 padding

function Footer({ model }: { model: MonthlyReportModel }) {
  return (
    <Text
      fixed
      style={{ position: 'absolute', bottom: 10, left: 28, right: 28, fontSize: 7, color: PDF_COLORS.faint, textAlign: 'center' }}
      render={({ pageNumber, totalPages }) => reportFooter(model, pageNumber, totalPages)}
    />
  )
}

function HeadlineGrid({ items }: { items: StatHeadline[] }) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', marginTop: 4 }}>
      {items.map((item) => {
        const c = headlineCell(item)
        return (
          <View key={item.key} wrap={false} style={{ width: '25%', padding: 3 }}>
            <View style={{ borderWidth: 0.5, borderColor: PDF_COLORS.border, padding: 5, minHeight: 66 }}>
              <Text style={{ fontSize: 7, color: PDF_COLORS.muted, textTransform: 'uppercase', letterSpacing: 0.3 }}>{c.label}</Text>
              <Text style={{ fontSize: 15, ...BOLD, color: PDF_COLORS.navy, marginTop: 2 }}>{c.value}</Text>
              <Text style={{ fontSize: 7, color: PDF_COLORS.muted, marginTop: 1 }}>{c.prev}</Text>
              {c.trend ? <Text style={{ fontSize: 7, color: PDF_COLORS.ink }}>{c.trend}</Text> : null}
              {c.asOf ? <Text style={{ fontSize: 7, color: PDF_COLORS.faint }}>{c.asOf}</Text> : null}
              {c.note ? <Text style={{ fontSize: 7, color: PDF_COLORS.faint }}>{c.note}</Text> : null}
            </View>
          </View>
        )
      })}
    </View>
  )
}

function ChartBlock({ title, children, legend }: { title: string; children: React.ReactNode; legend: Array<{ label: string; color: string }> }) {
  return (
    <View wrap={false} style={{ marginTop: 10 }}>
      <Text style={{ fontSize: 9, ...BOLD, color: PDF_COLORS.navy, marginBottom: 3 }}>{title}</Text>
      {children}
      <ChartLegend items={legend} />
    </View>
  )
}

const awaitingLegend = (model: MonthlyReportModel) => (model.charts.awaiting.some(Boolean) ? [{ label: 'awaiting import', color: '#e5e7eb' }] : [])

const LABEL_W = 170
const TOTAL_W = 54

function DailyReportPage({ block, index, count, model, notes }: {
  block: DailyReportBlock; index: number; count: number; model: MonthlyReportModel; notes: string[]
}) {
  const first = block.columns[0]
  const last = block.columns[block.columns.length - 1]
  return (
    <Page size="A4" orientation="landscape" style={PAGE}>
      <Text style={{ fontSize: 10, ...BOLD, color: PDF_COLORS.navy, marginBottom: 4 }}>
        Daily Report: {model.month.label}{count > 1 ? ` (${first.primary} – ${last.primary})` : ''}
      </Text>
      <View style={pdfStyles.table}>
        <View fixed style={pdfStyles.tableHeaderRow}>
          <Text style={[pdfStyles.th, { width: LABEL_W }]}>Metric</Text>
          {block.columns.map((c, i) => (
            <View key={i} style={{ flex: 1, backgroundColor: c.awaiting ? AWAITING_BG : undefined, alignItems: 'center' }}>
              <Text style={[pdfStyles.th, { fontSize: 6.5 }]}>{c.primary}{c.awaiting ? AWAITING_MARKER : ''}</Text>
              <Text style={[pdfStyles.th, { fontSize: 5.5, color: PDF_COLORS.faint }]}>{c.secondary}</Text>
            </View>
          ))}
          {block.hasTotal ? <Text style={[pdfStyles.th, { width: TOTAL_W, textAlign: 'right' }]}>Total</Text> : null}
        </View>
        {block.sections.map((sec) => (
          <View key={sec.id}>
            <Text wrap={false} style={{ fontSize: 7.5, ...BOLD, color: PDF_COLORS.navy, marginTop: 5, marginBottom: 1 }}>{sec.title}</Text>
            {sec.rows.map((r, ri) => (
              <View key={r.id} wrap={false} style={ri % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
                <Text style={[pdfStyles.td, { width: LABEL_W, fontSize: 7, paddingLeft: r.indent * 8, ...(r.emphasis ? BOLD : REGULAR) }]}>
                  {r.label}{r.dagger ? ' †' : ''}
                </Text>
                {r.cells.map((t, ci) => (
                  <Text key={ci} style={[pdfStyles.td, { flex: 1, fontSize: 7, textAlign: 'center', backgroundColor: block.columns[ci].awaiting ? AWAITING_BG : undefined, color: t === '—' ? PDF_COLORS.faintest : PDF_COLORS.ink }]}>
                    {t}
                  </Text>
                ))}
                {block.hasTotal ? <Text style={[pdfStyles.td, { width: TOTAL_W, fontSize: 7, textAlign: 'right', ...BOLD }]}>{r.total}</Text> : null}
              </View>
            ))}
          </View>
        ))}
      </View>
      {index === count - 1 && notes.length > 0 ? (
        <View wrap={false} style={{ marginTop: 8 }}>
          {notes.map((n) => <Text key={n} style={{ fontSize: 7, color: PDF_COLORS.muted, marginBottom: 1 }}>{n}</Text>)}
        </View>
      ) : null}
      <Footer model={model} />
    </Page>
  )
}

const KPI_COLS = { month: 120, prev: 120, ytd: 150, source: 50 }

function KpiCellText({ text, provisional, width, bold }: { text: string; provisional: boolean; width: number; bold: boolean }) {
  return (
    <Text style={[pdfStyles.td, { width, fontSize: 7.5, textAlign: 'right', ...(bold && !provisional ? BOLD : REGULAR), color: provisional ? PDF_COLORS.muted : PDF_COLORS.ink }]}>
      {text}{provisional && text !== '—' ? ' provisional' : ''}
    </Text>
  )
}

function KpiPage({ model, rows }: { model: MonthlyReportModel; rows: KpiMonthRow[] }) {
  const labels = kpiColumnLabels(model)
  return (
    <Page size="A4" orientation="landscape" style={PAGE}>
      <Text style={{ fontSize: 10, ...BOLD, color: PDF_COLORS.navy, marginBottom: 4 }}>Departmental KPIs: {model.month.label}{model.department ? ` · ${model.department}` : ''}</Text>
      {rows.length === 0 ? (
        <Text style={{ fontSize: 8, color: PDF_COLORS.muted }}>{NO_DEPARTMENT_KPI_ROWS}</Text>
      ) : (
      <View style={pdfStyles.table}>
        <View fixed style={pdfStyles.tableHeaderRow}>
          <Text style={[pdfStyles.th, { flex: 1 }]}>KPI</Text>
          <Text style={[pdfStyles.th, { width: KPI_COLS.month, textAlign: 'right' }]}>{labels.month}</Text>
          <Text style={[pdfStyles.th, { width: KPI_COLS.prev, textAlign: 'right' }]}>{labels.prev}</Text>
          <Text style={[pdfStyles.th, { width: KPI_COLS.ytd, textAlign: 'right' }]}>{labels.ytd}</Text>
          <Text style={[pdfStyles.th, { width: KPI_COLS.source, textAlign: 'right' }]}>Source</Text>
        </View>
        {rows.map((r, i) => (
          <View key={`${r.sectionTitle ?? ''}${r.label}${i}`} wrap={false}>
            {r.sectionTitle ? (
              <Text style={{ fontSize: 7.5, ...BOLD, color: PDF_COLORS.navy, marginTop: 5, marginBottom: 1 }}>{r.sectionTitle}</Text>
            ) : null}
            {r.groupLabel ? (
              <Text style={{ fontSize: 7.5, ...BOLD, color: PDF_COLORS.ink, marginTop: 2, paddingLeft: 4 }}>{r.groupLabel}</Text>
            ) : null}
            <View style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text style={[pdfStyles.td, { flex: 1, fontSize: 7.5, paddingLeft: r.indent * 8, ...(r.emphasis ? BOLD : REGULAR) }]}>{r.label}</Text>
              <KpiCellText text={r.month} provisional={r.provisional} width={KPI_COLS.month} bold={r.emphasis} />
              <KpiCellText text={r.prevMonth} provisional={r.prevProvisional} width={KPI_COLS.prev} bold={r.emphasis} />
              <KpiCellText text={r.ytd} provisional={r.ytdProvisional} width={KPI_COLS.ytd} bold={r.emphasis} />
              <Text style={[pdfStyles.td, { width: KPI_COLS.source, fontSize: 7.5, textAlign: 'right' }]}>{r.monthSource}</Text>
            </View>
          </View>
        ))}
      </View>
      )}
      <Text style={{ fontSize: 7, color: PDF_COLORS.muted, marginTop: 8 }}>{KPI_SOURCE_NOTE}. Grey “provisional” cells (including a month-to-date figure and the previous month while days of it await the import) may still change once the next roster import arrives. A month-to-date Expired 201 figure is the live state of the documents (renewals filed today are already in it), counting documents that expired up to the report’s last day.</Text>
      <Footer model={model} />
    </Page>
  )
}

export function DeploymentStatsMonthlyPdf({ model }: { model: MonthlyReportModel }) {
  const box = provisionalBox(model)
  const blocks = dailyReportBlocks(model.summary, model.month.month)
  const notes = dailyReportFootnotes(model)
  const { headlines, charts } = model
  return (
    <Document title={`Deployment statistics ${reportSubject(model)}`}>
      <Page size="A4" style={PAGE}>
        <Letterhead title={`Deployment statistics: ${reportSubject(model)}`} />
        <Text style={{ fontSize: 8, color: PDF_COLORS.muted, marginBottom: 6 }}>Generated {model.generatedAt} PHT{box ? '' : ` · ${model.coverage.text}`}</Text>
        {box ? (
          <View wrap={false} style={{ borderWidth: 1.5, borderColor: PROVISIONAL_RED, padding: 6, marginBottom: 6 }}>
            <Text style={{ fontSize: 9, ...BOLD, color: PROVISIONAL_RED }}>{box.title}</Text>
            <Text style={{ fontSize: 8, color: PDF_COLORS.ink, marginTop: 1 }}>{box.body}</Text>
          </View>
        ) : null}
        <HeadlineGrid items={headlines.items} />
        {headlines.items.some((i) => i.hasEstimate) ? (
          <Text style={{ fontSize: 7, color: PDF_COLORS.muted, marginTop: 3 }}>{DEPLOYMENT_CARD_ESTIMATE_NOTE}.</Text>
        ) : null}
        {comparisonNotes(headlines).map((n) => (
          <Text key={n} style={{ fontSize: 7, color: PDF_COLORS.muted, marginTop: 1 }}>{n}</Text>
        ))}
        <ChartBlock title="Exits per day" legend={[...charts.exits.map((s) => ({ label: s.label, color: s.color })), ...awaitingLegend(model)]}>
          <PdfBarChart days={charts.days} awaiting={charts.awaiting} series={charts.exits} mode="stacked" width={CHART_W} height={90} />
        </ChartBlock>
        <ChartBlock title="Movements in and out per day" legend={[...charts.movements.map((s) => ({ label: s.label, color: s.color })), ...awaitingLegend(model)]}>
          <PdfBarChart days={charts.days} awaiting={charts.awaiting} series={charts.movements} mode="grouped" width={CHART_W} height={90} />
        </ChartBlock>
        <ChartBlock title="Workforce vs IDOF" legend={charts.workforce.map((s) => ({ label: s.label, color: s.color }))}>
          <PdfLineChart days={charts.days} series={charts.workforce} width={CHART_W} height={90} />
        </ChartBlock>
        <Footer model={model} />
      </Page>
      {blocks.map((block, i) => (
        <DailyReportPage key={i} block={block} index={i} count={blocks.length} model={model} notes={notes} />
      ))}
      <KpiPage model={model} rows={model.kpis} />
    </Document>
  )
}

/** The finished PDF of one report model. The route streams it; PR 5b attaches the same bytes to the first-Monday email. */
export async function renderMonthlyReportPdf(model: MonthlyReportModel): Promise<Buffer> {
  return renderToBuffer(<DeploymentStatsMonthlyPdf model={model} />)
}
