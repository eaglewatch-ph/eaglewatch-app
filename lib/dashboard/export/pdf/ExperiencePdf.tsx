// lib/dashboard/export/pdf/ExperiencePdf.tsx
// SERVER-ONLY — @react-pdf/renderer. Experience page snapshot PDF.
import { Document, Page, View, Text, Svg, Polyline, Rect } from '@react-pdf/renderer'
import { Letterhead, pdfStyles, PDF_COLORS } from './styles'
import { BAND_LABELS, exitReasonLabel, exitSubReasonLabel } from '@/lib/experience/constants'
import { EARLY_EXIT_DAYS } from '@/lib/experience/early-attrition'
import { sparklineSegments } from '@/lib/experience/sparkline'
import { monthTick } from '@/lib/experience/trend-clip'
import type { StockMonthRow } from '@/lib/experience/stock-series'
import type {
  BandCount, BoomerangKpi, EarlyAttritionKpi, GainedRow, LostRow, MilestoneRow, StockKpis, FlowKpis,
} from '@/lib/experience/types'

export type ExperiencePdfData = {
  windowLabel: string
  scopeLabel: string
  detachmentLabel: string
  generatedAt: string
  stock: StockKpis
  flow: FlowKpis
  atRiskYears: number
  /** Trailing-12-month early attrition — NOT window-scoped like the flow KPIs
   *  beside it, which is why its own box spells the basis out. */
  early: EarlyAttritionKpi
  /** Trailing-12-month boomerang rate — same basis note as `early`. */
  boomerang: BoomerangKpi
  bands: BandCount[]
  gained: GainedRow[]  // top 10
  lost: LostRow[]      // top 10
  milestones: MilestoneRow[]
  /** e.g. "Jul '26" — the calendar month the milestone list refers to (a PDF
   *  is read later; a bare "this month" decays). */
  milestoneMonthLabel: string
  /**
   * The row-1 stock KPIs reconstructed at each of the trailing 12 month-ends
   * (get_experience_stock_series) — the print counterpart of the tiles'
   * sparklines. `null` when that read failed: the report keeps its live
   * headline numbers and simply loses the monthly block, rather than failing
   * over one supporting series (the page degrades the same way).
   */
  stockSeries: StockMonthRow[] | null
  /** Always Eagle-Watch-only. Set under "Include outside", where the KPI boxes
   *  above DO count prior-employer years but the reconstruction cannot —
   *  a PDF is read detached from the app, so the mismatch has to be printed. */
  stockSeriesEwOnly: boolean
}

// ── Monthly stock block ─────────────────────────────────────────────────────
/** The plottable columns of a monthly row — derived from the field TYPES, so a
 *  key that can't be plotted (the `month`/`asOf` strings, the `delta` object
 *  the CSV renders and this block deliberately does not) is excluded by
 *  construction rather than by a hand-kept exclusion list that a later field
 *  would silently slip past. */
type NumericStockKey = {
  [K in keyof StockMonthRow]-?: StockMonthRow[K] extends number | null ? K : never
}[keyof StockMonthRow]

// Same geometry helper as the on-screen sparklines (lib/experience/sparkline),
// so a printed line and its live tile can't be drawn from different math. The
// viewBox is 1:1 with the rendered size — no scaling, so strokes stay honest
// (react-pdf has no `vectorEffect`).
const SPARK_W = 76
const SPARK_H = 20
/** Half the side of the isolated-point mark, in the same units. */
const DOT_HALF = 0.6

function MiniSpark({ values, color }: { values: (number | null)[]; color: string }) {
  const geom = sparklineSegments(values, SPARK_W, SPARK_H)
  if (geom.segments.length === 0 && geom.dots.length === 0) {
    return <View style={{ width: SPARK_W, height: SPARK_H }} />
  }
  return (
    <Svg width={SPARK_W} height={SPARK_H} viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}>
      {geom.segments.map((pts, i) => (
        <Polyline key={i} points={pts} fill="none" stroke={color} strokeWidth={1} />
      ))}
      {geom.dots.map((d, i) => (
        // Clamped into the viewBox for the same reason the screen clamps: a
        // point at the series min/max sits exactly on the edge, where an
        // already sub-point mark would be clipped to a hairline.
        <Rect key={i}
          x={Math.min(Math.max(d.x, DOT_HALF), SPARK_W - DOT_HALF) - DOT_HALF}
          y={Math.min(Math.max(d.y, DOT_HALF), SPARK_H - DOT_HALF) - DOT_HALF}
          width={DOT_HALF * 2} height={DOT_HALF * 2} fill={color} />
      ))}
    </Svg>
  )
}

/**
 * The plotted series' low–high, which is exactly what the line's bottom and
 * top mean — `sparklineSegments` scales each series to its own min/max. A
 * printed sparkline has no axis to hover, so without this the shape is
 * unreadable: a 4,799→5,239 climb and a 2.8→2.9 drift draw identically.
 *
 * Deliberately NOT the latest value: that is already in the KPI boxes at the
 * top of this same page, and reprinting it here would say nothing new.
 * "—" when the series has no plottable point at all.
 */
function range(values: (number | null)[], fmt: (v: number) => string): string {
  const known = values.filter((v): v is number => v != null)
  if (known.length === 0) return '—'
  const lo = Math.min(...known)
  const hi = Math.max(...known)
  // A flat series (or a single known month) has one number, not a range —
  // "1.5–1.5" reads as a rounding artefact.
  return fmt(lo) === fmt(hi) ? fmt(lo) : `${fmt(lo)}–${fmt(hi)}`
}

const yr0 = (v: number) => v.toFixed(0)
const yr1 = (v: number) => v.toFixed(1)
const pct0 = (v: number) => `${v.toFixed(0)}%`
const int = (v: number) => String(v)
/** Empty cell, never a 0 — a null means "no answer this month" (empty roster,
 *  or before the status ledger begins), and printing 0 would assert a fact. */
const cell = (v: number | null, fmt: (n: number) => string) => (v == null ? '' : fmt(v))

function SparkCard({
  label, values, color, fmt,
}: { label: string; values: (number | null)[]; color: string; fmt: (v: number) => string }) {
  return (
    <View style={{ width: SPARK_W + 6 }}>
      <Text style={{ fontSize: 6, color: PDF_COLORS.muted, textTransform: 'uppercase', letterSpacing: 0.3 }}>{label}</Text>
      <Text style={{ fontSize: 7.5, fontFamily: 'Helvetica-Bold', color: PDF_COLORS.navy, marginTop: 1, marginBottom: 1 }}>
        {range(values, fmt)}
      </Text>
      <MiniSpark values={values} color={color} />
    </View>
  )
}

function Kpi({ label, value, tone, sub }: { label: string; value: string; tone?: string; sub?: string }) {
  return (
    <View style={{ flex: 1, padding: 6, borderWidth: 0.5, borderColor: PDF_COLORS.borderLt, borderRadius: 3 }}>
      <Text style={{ fontSize: 7.5, color: PDF_COLORS.muted, textTransform: 'uppercase', letterSpacing: 0.4 }}>{label}</Text>
      <Text style={{ fontSize: 13, fontFamily: 'Helvetica-Bold', color: tone ?? PDF_COLORS.navy, marginTop: 2 }}>{value}</Text>
      {sub && <Text style={{ fontSize: 6.5, color: PDF_COLORS.muted, marginTop: 1 }}>{sub}</Text>}
    </View>
  )
}

export function ExperiencePdf({ data }: { data: ExperiencePdfData }) {
  const maxBand = Math.max(1, ...data.bands.map(b => b.count))
  const net = data.flow.netYears
  const series = data.stockSeries
  // Column-wise views of the monthly rows — what both the sparklines and their
  // low–high readouts consume.
  const col = (key: NumericStockKey) => (series ?? []).map(r => r[key])
  // Where the at-risk line actually starts. The status ledger only begins
  // 2026-04-28, so on a report generated before ~Apr 2027 the left of that
  // series is legitimately blank — printed as a footnote so a reader doesn't
  // take the gap for a rendering fault. Keyed on the FIRST row being blank,
  // not on "something is known later": a series that is blank throughout needs
  // the explanation most, and would otherwise silently lose it.
  const atRiskFrom = series?.find(r => r.atRiskYears != null)?.month ?? null
  const atRiskPartial = Boolean(series && series.length > 0 && series[0].atRiskYears == null)
  const asOfLast = series && series.length > 0 ? series[series.length - 1].asOf : null
  return (
    <Document>
      <Page size="A4" style={pdfStyles.page}>
        <Letterhead
          title="Guard Experience Report"
          meta={[
            { label: 'Window', value: data.windowLabel },
            { label: 'Scope', value: data.scopeLabel },
            { label: 'Detachment', value: data.detachmentLabel },
            { label: 'Generated', value: data.generatedAt },
          ]}
        />

        {/* Stock KPIs — "At risk" sits here, not with the flow boxes: it
            measures the workforce as it stands now (matches the page). */}
        <View style={{ flexDirection: 'row', gap: 6, marginTop: 8 }}>
          <Kpi label="Total years" value={data.stock.totalYears.toFixed(0)} />
          <Kpi label="Average" value={`${data.stock.avgYears.toFixed(1)} yrs`} />
          <Kpi label="Median" value={`${data.stock.medianYears.toFixed(1)} yrs`} />
          <Kpi label="Guards counted" value={`${data.stock.counted}`} />
          <Kpi label="At risk (yrs)" value={data.atRiskYears.toFixed(0)} tone="#b45309" />
        </View>

        {/* Flow KPIs */}
        <View style={{ flexDirection: 'row', gap: 6, marginTop: 6 }}>
          <Kpi label="Gained (yrs)" value={data.flow.gainedYears.toFixed(1)} tone={PDF_COLORS.ink} />
          <Kpi label="Lost (yrs)" value={data.flow.lostYears.toFixed(1)} tone={PDF_COLORS.ink} />
          <Kpi label="Net (yrs)" value={`${net >= 0 ? '+' : ''}${net.toFixed(1)}`} tone={net >= 0 ? '#047857' : '#b91c1c'} />
          {/* Undated exits AND back-outs are outside the ratio (a back-out
              never started), so the sub-line reports the denominator rather
              than letting "33%" imply all exits. */}
          <Kpi
            label="Early exits"
            value={data.early.pct == null ? '—' : `${data.early.pct.toFixed(0)}%`}
            tone="#b45309"
            sub={(data.early.dated === 0
              ? `< ${EARLY_EXIT_DAYS}d · no dated exits, 12 mo`
              : `< ${EARLY_EXIT_DAYS}d · ${data.early.early}/${data.early.dated} dated, 12 mo`)
              + (data.early.backouts > 0 ? ` · ${data.early.backouts} back-outs excl.` : '')}
          />
          {/* One decimal — the live rate is well under 1%, and "0%" would
              read as "nobody comes back". Rated over matured exits only
              (183+ days old); the sub-line names the basis. No ≤/≥ glyphs:
              built-in Helvetica (WinAnsi) doesn't carry them. */}
          <Kpi
            label="Boomerang rate"
            value={data.boomerang.pct == null ? '—' : `${data.boomerang.pct.toFixed(1)}%`}
            sub={(data.boomerang.matured === 0
              ? 'back in 6 mo · no exits 6+ mo old, 12 mo'
              : `back in 6 mo · ${data.boomerang.returned}/${data.boomerang.matured} matured, 12 mo`)
              + (data.boomerang.backouts > 0 ? ` · ${data.boomerang.backouts} back-outs excl.` : '')}
          />
        </View>

        {/* Monthly stock — the history of the five boxes above it, which is
            why it sits here rather than after the distribution. Each month is
            a full reconstruction of the roster at that month-end, not an
            accumulation of the gained/lost flow (that would drift and end up
            disagreeing with the headline figures). */}
        <Text style={pdfStyles.title}>Monthly stock — last 12 months</Text>
        {series == null ? (
          <Text style={{ fontSize: 8, color: PDF_COLORS.muted }}>
            The monthly reconstruction could not be built for this report. The figures above are unaffected.
          </Text>
        ) : (
          <>
            <Text style={{ fontSize: 6.5, color: PDF_COLORS.faint, marginBottom: 3 }}>
              Each line runs oldest to newest across the twelve months below; the figure under the label is that
              line&apos;s low to high, which is the scale it is drawn against.
            </Text>
            <View style={{ flexDirection: 'row', gap: 6, marginBottom: 9 }} wrap={false}>
              <SparkCard label="Total exp." values={col('totalYears')} color={PDF_COLORS.navy} fmt={yr0} />
              <SparkCard label="Average" values={col('avgYears')} color={PDF_COLORS.navy} fmt={yr1} />
              <SparkCard label="Median" values={col('medianYears')} color={PDF_COLORS.navy} fmt={yr1} />
              <SparkCard label="New hires" values={col('newHirePct')} color={PDF_COLORS.navy} fmt={pct0} />
              <SparkCard label="Guards" values={col('counted')} color={PDF_COLORS.navy} fmt={int} />
              <SparkCard label="At risk" values={col('atRiskYears')} color="#b45309" fmt={yr0} />
            </View>
            <View style={pdfStyles.table}>
              <View style={pdfStyles.tableHeaderRow}>
                <Text style={[pdfStyles.th, { flex: 1.5 }]}>Month</Text>
                <Text style={[pdfStyles.th, { flex: 1.6, textAlign: 'right' }]}>Total yrs</Text>
                <Text style={[pdfStyles.th, { flex: 1.2, textAlign: 'right' }]}>Average</Text>
                <Text style={[pdfStyles.th, { flex: 1.2, textAlign: 'right' }]}>Median</Text>
                <Text style={[pdfStyles.th, { flex: 1.4, textAlign: 'right' }]}>New hires</Text>
                <Text style={[pdfStyles.th, { flex: 1.3, textAlign: 'right' }]}>Guards</Text>
                <Text style={[pdfStyles.th, { flex: 1.4, textAlign: 'right' }]}>At risk yrs</Text>
              </View>
              {series.map((r, i) => (
                <View key={r.month} style={i % 2 ? pdfStyles.rowAlt : pdfStyles.tableRow} wrap={false}>
                  <Text style={[pdfStyles.td, { flex: 1.5 }]}>{monthTick(r.month)}</Text>
                  <Text style={[pdfStyles.td, { flex: 1.6, textAlign: 'right' }]}>{cell(r.totalYears, yr0)}</Text>
                  <Text style={[pdfStyles.td, { flex: 1.2, textAlign: 'right' }]}>{cell(r.avgYears, yr1)}</Text>
                  <Text style={[pdfStyles.td, { flex: 1.2, textAlign: 'right' }]}>{cell(r.medianYears, yr1)}</Text>
                  <Text style={[pdfStyles.td, { flex: 1.4, textAlign: 'right' }]}>{cell(r.newHirePct, pct0)}</Text>
                  <Text style={[pdfStyles.td, { flex: 1.3, textAlign: 'right' }]}>{cell(r.counted, int)}</Text>
                  <Text style={[pdfStyles.td, { flex: 1.4, textAlign: 'right' }]}>{cell(r.atRiskYears, yr0)}</Text>
                </View>
              ))}
            </View>
            {/* Every caveat the on-screen tiles carry in a caption, a dialog
                note or a tooltip has to be PRINTED here — a PDF is read later,
                detached from the page that would otherwise explain it. */}
            <View style={{ marginTop: 4, gap: 1 }}>
              {asOfLast && (
                <Text style={{ fontSize: 6.5, color: PDF_COLORS.muted }}>
                  Each row is the whole roster reconstructed at that month-end. The last row is dated {asOfLast} —
                  the month still in progress — so it matches the figures at the top of this report.
                </Text>
              )}
              <Text style={{ fontSize: 6.5, color: PDF_COLORS.muted }}>
                New hires is a YEAR-TO-DATE share, so the line restarts every January rather than falling.
              </Text>
              <Text style={{ fontSize: 6.5, color: PDF_COLORS.muted }}>
                A blank cell means the month has no answer, not zero: an empty roster has no average or median
                {atRiskPartial
                  ? `, and Experience at risk is reconstructed from the employee status ledger, which only begins ${atRiskFrom ? monthTick(atRiskFrom) : 'partway through this window'}`
                  : ''}.
              </Text>
              {data.stockSeriesEwOnly && (
                <Text style={{ fontSize: 6.5, color: PDF_COLORS.muted }}>
                  These months count Eagle Watch service only — outside experience has no as-of history to
                  reconstruct from, so they read lower than the scope-wide totals above.
                </Text>
              )}
            </View>
          </>
        )}

        {/* Distribution */}
        <Text style={pdfStyles.title}>Experience distribution</Text>
        <View style={{ gap: 3 }}>
          {data.bands.map(b => (
            <View key={b.band} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Text style={{ fontSize: 8, width: 44, color: PDF_COLORS.muted }}>{BAND_LABELS[b.band]}</Text>
              <View style={{ height: 8, width: `${(b.count / maxBand) * 70}%`, backgroundColor: PDF_COLORS.navy, borderRadius: 2 }} />
              <Text style={{ fontSize: 8, color: PDF_COLORS.ink }}>{b.count}</Text>
            </View>
          ))}
        </View>

        {/* Gained top 10 */}
        <Text style={pdfStyles.title}>Recently gained (top {data.gained.length})</Text>
        <View style={pdfStyles.table}>
          <View style={pdfStyles.tableHeaderRow}>
            <Text style={[pdfStyles.th, { flex: 3 }]}>Name</Text>
            <Text style={[pdfStyles.th, { flex: 2 }]}>Hire date</Text>
            <Text style={[pdfStyles.th, { flex: 2 }]}>Type</Text>
            <Text style={[pdfStyles.th, { flex: 3 }]}>Detachment</Text>
            <Text style={[pdfStyles.th, { flex: 1.4, textAlign: 'right' }]}>Total yrs</Text>
          </View>
          {data.gained.map((r, i) => (
            <View key={r.id} style={i % 2 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text style={[pdfStyles.td, { flex: 3 }]}>{r.name}</Text>
              <Text style={[pdfStyles.td, { flex: 2 }]}>{r.hireDate}</Text>
              <Text style={[pdfStyles.td, { flex: 2 }]}>{r.isRehire ? 'Rehire' : 'New hire'}</Text>
              <Text style={[pdfStyles.td, { flex: 3 }]}>{r.detachment}</Text>
              <Text style={[pdfStyles.td, { flex: 1.4, textAlign: 'right' }]}>{r.totalYears.toFixed(1)}</Text>
            </View>
          ))}
        </View>

        {/* Lost top 10 */}
        <Text style={pdfStyles.title}>Recently lost (top {data.lost.length})</Text>
        <View style={pdfStyles.table}>
          <View style={pdfStyles.tableHeaderRow}>
            <Text style={[pdfStyles.th, { flex: 3 }]}>Name</Text>
            <Text style={[pdfStyles.th, { flex: 2 }]}>Exit date</Text>
            <Text style={[pdfStyles.th, { flex: 2 }]}>Reason</Text>
            <Text style={[pdfStyles.th, { flex: 3 }]}>Last detachment</Text>
            <Text style={[pdfStyles.th, { flex: 1.4, textAlign: 'right' }]}>Yrs lost</Text>
          </View>
          {data.lost.map((r, i) => (
            <View key={r.id} style={i % 2 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text style={[pdfStyles.td, { flex: 3 }]}>{r.name}</Text>
              <Text style={[pdfStyles.td, { flex: 2 }]}>{r.exitDate}</Text>
              {/* Sub-reason rides in the same cell when captured — a separate
                  column would be blank for most rows while the field ramps. */}
              <Text style={[pdfStyles.td, { flex: 2 }]}>
                {exitReasonLabel(r.reason)}{r.subReason ? ` — ${exitSubReasonLabel(r.subReason)}` : ''}
              </Text>
              <Text style={[pdfStyles.td, { flex: 3 }]}>{r.detachment}</Text>
              <Text style={[pdfStyles.td, { flex: 1.4, textAlign: 'right' }]}>{r.totalYearsLost.toFixed(1)}</Text>
            </View>
          ))}
        </View>

        {data.milestones.length > 0 && (
          <>
            <Text style={pdfStyles.title}>Service milestones — {data.milestoneMonthLabel}</Text>
            <View style={{ gap: 2 }}>
              {data.milestones.map(m => (
                <Text key={m.id} style={{ fontSize: 8, color: PDF_COLORS.ink }}>
                  {m.milestoneYears}y · {m.name}{m.code ? ` (${m.code})` : ''} — {m.detachment} · {m.anniversaryDate}
                </Text>
              ))}
            </View>
          </>
        )}

        <View style={pdfStyles.footer}>
          <Text style={pdfStyles.footerText}>Eaglewatch Security Services — Guard Experience</Text>
          <Text style={pdfStyles.footerText}>Generated {data.generatedAt}</Text>
        </View>
      </Page>
    </Document>
  )
}
