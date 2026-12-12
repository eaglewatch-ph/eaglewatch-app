// lib/dashboard/export/pdf/PostInspectionsReportPdf.tsx
// PR8 — Post Inspections compliance report, Client + Internal variants.
//
// SERVER-ONLY (imports the pdf style kit, which reads the logo off disk).
// Never import from a 'use client' file — reached only via the export-pdf
// route. Layout mirrors docs/brainstorms/2026-07-09-post-inspections-
// compliance-report-mockup.html — keep the two in lock-step.
//
// Glyph notes (built-in Helvetica / WinAnsi): no '✳' and no '≥' — we use '*'
// and '85%+' instead. No ₱ anywhere, so Arimo is deliberately NOT registered.

import { Document, Page, StyleSheet, Text, View } from '@react-pdf/renderer'
import { Letterhead, PDF_COLORS, pdfStyles } from './styles'
import { KIND_LABELS } from '@/lib/post-inspections/findings'
import { formatCreditedChecks, type SupervisorScorecard } from '@/lib/post-inspections/compliance'
import type {
  AreaRollup, MatrixModel, ReportFinding, ReportModel,
} from '@/lib/post-inspections/report'

const BAND = {
  green:  { bg: '#dcfce7', fg: '#16a34a' },
  amber:  { bg: '#fef3c7', fg: '#d97706' },
  red:    { bg: '#fee2e2', fg: '#dc2626' },
  zero:   { bg: '#1e293b', fg: '#e2e8f0' },
  na:     { bg: '#f1f5f9', fg: '#94a3b8' },
} as const

const GREEN = BAND.green.fg
const AMBER = BAND.amber.fg
const RED = BAND.red.fg

const s = StyleSheet.create({
  internalMark: {
    fontSize: 7.5, color: RED, fontFamily: 'Helvetica-Bold',
    textTransform: 'uppercase' as const, letterSpacing: 0.4, marginTop: 2,
  },
  // Tiles
  tilesRow: { flexDirection: 'row', gap: 8, marginTop: 4, marginBottom: 10 },
  tile: {
    flex: 1, borderWidth: 1, borderColor: PDF_COLORS.borderLt, borderRadius: 6,
    paddingVertical: 6, paddingHorizontal: 9, backgroundColor: PDF_COLORS.rowAlt,
  },
  tileK: {
    fontSize: 6.5, fontFamily: 'Helvetica-Bold', color: PDF_COLORS.faint,
    textTransform: 'uppercase' as const, letterSpacing: 0.4,
  },
  tileV: { fontSize: 15, fontFamily: 'Helvetica-Bold', color: PDF_COLORS.navy, marginTop: 2 },
  tileSub: { fontSize: 6.5, color: PDF_COLORS.muted, marginTop: 1 },
  // Section headings
  sec: {
    fontSize: 9, fontFamily: 'Helvetica-Bold', color: PDF_COLORS.navy,
    textTransform: 'uppercase' as const, letterSpacing: 0.5,
    marginTop: 12, marginBottom: 4, paddingBottom: 2,
    borderBottomWidth: 1.5, borderBottomColor: PDF_COLORS.navy,
  },
  // Matrix
  mxHeaderRow: {
    flexDirection: 'row', backgroundColor: PDF_COLORS.headerFill,
    borderBottomWidth: 1, borderBottomColor: PDF_COLORS.navy,
  },
  mxRow: { flexDirection: 'row', borderBottomWidth: 0.5, borderBottomColor: PDF_COLORS.borderLt },
  mxTh: {
    fontSize: 6.5, fontFamily: 'Helvetica-Bold', color: PDF_COLORS.muted,
    textTransform: 'uppercase' as const, paddingVertical: 3, textAlign: 'center' as const,
  },
  mxArea: {
    fontSize: 7.5, fontFamily: 'Helvetica-Bold', color: PDF_COLORS.ink,
    paddingVertical: 3, paddingLeft: 4,
  },
  mxReq: { fontSize: 7, color: PDF_COLORS.faint, paddingVertical: 3, textAlign: 'center' as const },
  mxCell: { fontSize: 6.5, fontFamily: 'Helvetica-Bold', paddingVertical: 3, textAlign: 'center' as const },
  shiftBand: {
    flexDirection: 'row', backgroundColor: PDF_COLORS.navy,
    paddingVertical: 2.5, paddingLeft: 4,
  },
  shiftBandText: {
    fontSize: 7, fontFamily: 'Helvetica-Bold', color: '#ffffff',
    textTransform: 'uppercase' as const, letterSpacing: 0.5,
  },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 4 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  legendSwatch: { width: 8, height: 8, borderRadius: 2, borderWidth: 0.5, borderColor: PDF_COLORS.borderLt },
  legendText: { fontSize: 6.5, color: PDF_COLORS.muted },
  // Generic table cells (scorecards / rollups / findings) reuse pdfStyles.table*
  num: { textAlign: 'right' as const },
  // Two-column block (internal)
  cols2: { flexDirection: 'row', gap: 16 },
  col: { flex: 1 },
  // Signature block
  sigRow: { flexDirection: 'row', gap: 36, marginTop: 26 },
  sigCol: { flex: 1 },
  sigLine: { borderTopWidth: 1, borderTopColor: PDF_COLORS.ink, marginTop: 24, paddingTop: 3 },
  sigLabel: { fontSize: 7.5, color: PDF_COLORS.muted },
  sigRole: { fontSize: 7, color: PDF_COLORS.faint, marginTop: 1 },
  // Fixed footer
  footer: {
    position: 'absolute', left: 28, right: 28, bottom: 12,
    flexDirection: 'row', justifyContent: 'space-between',
    borderTopWidth: 1, borderTopColor: PDF_COLORS.borderLt, paddingTop: 4,
  },
  truncNote: { fontSize: 7, color: AMBER, marginTop: 4, fontFamily: 'Helvetica-Bold' },
})

const AREA_W = 16 // % — area label column
const REQ_W = 6   // % — req/day column

/** Same wording as the on-screen scorecards and Checks filed tile: '<credited>/<required>' with the over-filing as a separate '+N extra'. */
export function creditedChecksText(credited: number, required: number, filed: number): { main: string; extra: string | null } {
  const { text, extra } = formatCreditedChecks(credited, required, filed)
  return { main: text, extra: extra > 0 ? `+${extra} extra` : null }
}

/** Per-area Checks column wording: same credited/required + '+N extra' treatment as the scorecards. */
export function areaRollupChecksText(r: AreaRollup): { main: string; extra: string | null } {
  return creditedChecksText(r.credited, r.required, r.filed)
}

function Tiles({ model }: { model: ReportModel }) {
  const t = model.tiles
  const checks = creditedChecksText(t.totalCredited, t.totalRequired, t.totalFiled)
  const overallColor = t.overallPct === null ? PDF_COLORS.navy : t.overallPct >= model.targetPct ? GREEN : AMBER
  return (
    <View style={s.tilesRow} wrap={false}>
      <View style={s.tile}>
        <Text style={s.tileK}>{t.shiftLabel ? `Overall (${t.shiftLabel})` : 'Overall compliance'}</Text>
        <Text style={[s.tileV, { color: overallColor }]}>{t.overallPct === null ? '—' : `${t.overallPct}%`}</Text>
        <Text style={s.tileSub}>vs {model.targetPct}% target</Text>
      </View>
      <View style={s.tile}>
        <Text style={s.tileK}>Checks filed</Text>
        <Text style={s.tileV}>{checks.main}</Text>
        <Text style={s.tileSub}>{checks.extra ? `period to date · ${checks.extra} (not scored)` : 'period to date'}</Text>
      </View>
      <View style={s.tile}>
        <Text style={s.tileK}>Zero-check area-days</Text>
        <Text style={[s.tileV, { color: t.zeroAreaDays > 0 ? RED : GREEN }]}>{String(t.zeroAreaDays)}</Text>
        <Text style={s.tileSub}>area x day with 0 rounds</Text>
      </View>
      <View style={s.tile}>
        <Text style={s.tileK}>Findings</Text>
        <Text style={s.tileV}>
          <Text style={{ color: RED }}>{t.serious}</Text> serious · <Text style={{ color: AMBER }}>{t.warning}</Text> warn
        </Text>
        <Text style={s.tileSub}>this period</Text>
      </View>
      {t.openFindings !== null && (
        <View style={s.tile}>
          <Text style={s.tileK}>Open findings</Text>
          <Text style={[s.tileV, { color: t.openFindings > 0 ? RED : GREEN }]}>{String(t.openFindings)}</Text>
          <Text style={s.tileSub}>needs review</Text>
        </View>
      )}
    </View>
  )
}

function MatrixTable({ matrix }: { matrix: MatrixModel }) {
  const dayW = (100 - AREA_W - REQ_W) / Math.max(1, matrix.days.length)
  return (
    <View>
      <View style={s.mxHeaderRow} fixed>
        <Text style={[s.mxTh, { width: `${AREA_W}%`, textAlign: 'left', paddingLeft: 4 }]}>Area</Text>
        <Text style={[s.mxTh, { width: `${REQ_W}%` }]}>Req/day</Text>
        {matrix.days.map((d) => (
          <Text key={d} style={[s.mxTh, { width: `${dayW}%` }]}>{String(Number(d.slice(8, 10)))}</Text>
        ))}
      </View>
      {matrix.sections.map((section) => (
        <View key={section.shift}>
          <View style={s.shiftBand} wrap={false}>
            <Text style={s.shiftBandText}>{section.shift === 'DS' ? 'Day Shift' : 'Night Shift'}</Text>
          </View>
          {section.rows.map((row) => (
            <View key={`${section.shift}-${row.areaCode}-${row.areaName}`} style={s.mxRow} wrap={false}>
              <Text style={[s.mxArea, { width: `${AREA_W}%` }]}>{row.areaCode} — {row.areaName}</Text>
              <Text style={[s.mxReq, { width: `${REQ_W}%` }]}>{String(row.reqPerDay)}</Text>
              {row.cells.map((c, i) => {
                if (!c) {
                  return <Text key={i} style={[s.mxCell, { width: `${dayW}%`, backgroundColor: BAND.na.bg, color: BAND.na.fg }]}> </Text>
                }
                if (c.future) {
                  return <Text key={i} style={[s.mxCell, { width: `${dayW}%`, color: PDF_COLORS.faintest }]}>·</Text>
                }
                const band = BAND[c.band]
                const style = c.dimmed
                  ? { width: `${dayW}%`, backgroundColor: '#ffffff', color: PDF_COLORS.faintest }
                  : { width: `${dayW}%`, backgroundColor: band.bg, color: band.fg }
                return <Text key={i} style={[s.mxCell, style]}>{c.label}{c.star ? '*' : ''}</Text>
              })}
            </View>
          ))}
        </View>
      ))}
      <View style={s.legend}>
        <View style={s.legendItem}><View style={[s.legendSwatch, { backgroundColor: BAND.green.bg }]} /><Text style={s.legendText}>85%+</Text></View>
        <View style={s.legendItem}><View style={[s.legendSwatch, { backgroundColor: BAND.amber.bg }]} /><Text style={s.legendText}>60–84%</Text></View>
        <View style={s.legendItem}><View style={[s.legendSwatch, { backgroundColor: BAND.red.bg }]} /><Text style={s.legendText}>1–59%</Text></View>
        <View style={s.legendItem}><View style={[s.legendSwatch, { backgroundColor: BAND.zero.bg }]} /><Text style={s.legendText}>0 filed</Text></View>
        <View style={s.legendItem}><Text style={s.legendText}>* no DAR / post unmanned · x/y = filed / required (over-filing shown, e.g. 5/4) · grey x/y = shift in progress, not counted yet · dot = shift not started</Text></View>
      </View>
    </View>
  )
}

function pctColor(pct: number | null): string {
  if (pct === null) return PDF_COLORS.faint
  if (pct >= 85) return GREEN
  if (pct >= 60) return AMBER
  return RED
}

/** '<credited>/<required> checks' plus a muted '+N extra' when more were filed than counted toward the score. */
function ChecksCell({ card, width }: { card: SupervisorScorecard; width: number }) {
  const { main, extra } = creditedChecksText(card.credited, card.required, card.filed)
  return (
    <Text style={[pdfStyles.td, s.num, { width: `${width}%` }]}>
      {main} checks
      {extra ? <Text style={{ color: PDF_COLORS.faint, fontSize: 6.5 }}> {extra}</Text> : null}
    </Text>
  )
}

function ScorecardTable({ cards, internal }: { cards: SupervisorScorecard[]; internal: boolean }) {
  const widths = internal ? [36, 14, 14, 24, 12] : [44, 16, 28, 12]
  const headers = internal
    ? ['Supervisor', 'Area-days', 'Zero-days', 'Checks', '%']
    : ['Supervisor', 'Area-days', 'Checks', 'Compliance']
  return (
    <View style={pdfStyles.table}>
      <View style={pdfStyles.tableHeaderRow} fixed>
        {headers.map((h, i) => (
          <Text key={h} style={[pdfStyles.th, { width: `${widths[i]}%` }, i > 0 ? s.num : {}]}>{h}</Text>
        ))}
      </View>
      {cards.map((c, idx) => (
        <View key={c.employeeId} style={idx % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow} wrap={false}>
          <Text style={[pdfStyles.td, { width: `${widths[0]}%` }, c.employeeId.startsWith('__') ? { color: PDF_COLORS.faint } : {}]}>{c.name}</Text>
          <Text style={[pdfStyles.td, s.num, { width: `${widths[1]}%` }]}>{String(c.areaDays)}</Text>
          {internal && <Text style={[pdfStyles.td, s.num, { width: `${widths[2]}%` }]}>{String(c.zeroDays)}</Text>}
          <ChecksCell card={c} width={widths[internal ? 3 : 2]} />
          <Text style={[pdfStyles.td, s.num, { width: `${widths[internal ? 4 : 3]}%`, fontFamily: 'Helvetica-Bold', color: pctColor(c.pct) }]}>
            {c.pct === null ? '—' : `${c.pct}%`}
          </Text>
        </View>
      ))}
    </View>
  )
}

const FINDING_DATE_FMT = (d: string) => {
  const [, m, day] = d.split('-').map(Number)
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${day}`
}

function KeyFindings({ model }: { model: ReportModel }) {
  const { top, rest, serious, warning } = model.findingsSummary
  if (top.length === 0) {
    // `top` excludes resolved findings — distinguish "nothing happened" from
    // "everything raised was already addressed".
    const total = serious + warning
    return total > 0 ? (
      <Text style={pdfStyles.emptyText}>
        All {total} finding{total === 1 ? '' : 's'} this period have been resolved — details in the Internal Ops Record.
      </Text>
    ) : (
      <Text style={pdfStyles.emptyText}>No findings recorded this period.</Text>
    )
  }
  const widths = [10, 26, 12, 52]
  return (
    <View style={pdfStyles.table}>
      <View style={pdfStyles.tableHeaderRow} fixed>
        {['Date', 'Area / Post', 'Severity', 'Issue'].map((h, i) => (
          <Text key={h} style={[pdfStyles.th, { width: `${widths[i]}%` }]}>{h}</Text>
        ))}
      </View>
      {top.map((f, idx) => (
        <View key={f.id} style={idx % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow} wrap={false}>
          <Text style={[pdfStyles.td, { width: `${widths[0]}%` }]}>{FINDING_DATE_FMT(f.date)}</Text>
          <Text style={[pdfStyles.td, { width: `${widths[1]}%` }]}>{f.areaPost}</Text>
          <Text style={[pdfStyles.td, { width: `${widths[2]}%`, fontFamily: 'Helvetica-Bold', color: f.severity === 'serious' ? RED : AMBER }]}>
            {f.severity === 'serious' ? 'Serious' : 'Warning'}
          </Text>
          <Text style={[pdfStyles.td, { width: `${widths[3]}%` }]}>{f.title}</Text>
        </View>
      ))}
      {rest > 0 && (
        <Text style={[pdfStyles.td, { color: PDF_COLORS.faint, marginTop: 3, fontSize: 7.5 }]}>
          + {rest} more finding{rest === 1 ? '' : 's'} — full list in the Internal Ops Record.
        </Text>
      )}
    </View>
  )
}

function FullFindings({ model }: { model: ReportModel }) {
  if (model.findings.length === 0) return <Text style={pdfStyles.emptyText}>No findings recorded this period.</Text>
  const widths = [8, 6, 20, 12, 10, 10, 34]
  return (
    <View style={pdfStyles.table}>
      <View style={pdfStyles.tableHeaderRow} fixed>
        {['Date', 'Shift', 'Area / Post', 'Kind', 'Severity', 'Status', 'Description'].map((h, i) => (
          <Text key={h} style={[pdfStyles.th, { width: `${widths[i]}%` }]}>{h}</Text>
        ))}
      </View>
      {model.findings.map((f, idx) => (
        <View key={f.id} style={idx % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow} wrap={false}>
          <Text style={[pdfStyles.td, { width: `${widths[0]}%` }]}>{FINDING_DATE_FMT(f.date)}</Text>
          <Text style={[pdfStyles.td, { width: `${widths[1]}%` }]}>{f.shift ?? '—'}</Text>
          <Text style={[pdfStyles.td, { width: `${widths[2]}%` }]}>{f.areaPost}</Text>
          <Text style={[pdfStyles.td, { width: `${widths[3]}%` }]}>{KIND_LABELS[f.kind]}</Text>
          <Text style={[pdfStyles.td, { width: `${widths[4]}%`, fontFamily: 'Helvetica-Bold', color: f.severity === 'serious' ? RED : AMBER }]}>
            {f.severity === 'serious' ? 'Serious' : 'Warning'}
          </Text>
          <Text style={[pdfStyles.td, { width: `${widths[5]}%` }]}>
            {f.status === 'open' ? 'Open' : f.status === 'reviewed' ? 'Reviewed' : 'Resolved'}
          </Text>
          <Text style={[pdfStyles.td, { width: `${widths[6]}%` }]}>{f.title}</Text>
        </View>
      ))}
      {model.findingsTruncated && (
        <Text style={s.truncNote}>Findings list truncated at the report cap — narrow the period for the full set.</Text>
      )}
    </View>
  )
}

function AreaChecksCell({ rollup, width }: { rollup: AreaRollup; width: number }) {
  const { main, extra } = areaRollupChecksText(rollup)
  return (
    <Text style={[pdfStyles.td, s.num, { width: `${width}%` }]}>
      {main}
      {extra ? <Text style={{ color: PDF_COLORS.faint, fontSize: 6.5 }}> {extra}</Text> : null}
    </Text>
  )
}

function AreaRollupTable({ model }: { model: ReportModel }) {
  const rollups = model.areaRollups ?? []
  const widths = [34, 10, 12, 20, 12, 12]
  return (
    <View style={pdfStyles.table}>
      <View style={pdfStyles.tableHeaderRow} fixed>
        {['Area', 'Shift', 'Days', 'Checks', 'Zero', '%'].map((h, i) => (
          <Text key={h} style={[pdfStyles.th, { width: `${widths[i]}%` }, i > 1 ? s.num : {}]}>{h}</Text>
        ))}
      </View>
      {rollups.map((r, idx) => (
        <View key={`${r.shift}-${r.areaCode}-${r.areaName}`} style={idx % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow} wrap={false}>
          <Text style={[pdfStyles.td, { width: `${widths[0]}%` }]}>{r.areaCode} — {r.areaName}</Text>
          <Text style={[pdfStyles.td, { width: `${widths[1]}%` }]}>{r.shift}</Text>
          <Text style={[pdfStyles.td, s.num, { width: `${widths[2]}%` }]}>{String(r.days)}</Text>
          <AreaChecksCell rollup={r} width={widths[3]} />
          <Text style={[pdfStyles.td, s.num, { width: `${widths[4]}%` }]}>{String(r.zeroDays)}</Text>
          <Text style={[pdfStyles.td, s.num, { width: `${widths[5]}%`, fontFamily: 'Helvetica-Bold', color: pctColor(r.pct) }]}>
            {r.pct === null ? '—' : `${r.pct}%`}
          </Text>
        </View>
      ))}
    </View>
  )
}

function SignatureBlock() {
  const slots = [
    ['Prepared by', 'Manhour / Compliance Officer'],
    ['Noted by', 'Operations Manager'],
    ['Received by', 'Client Representative'],
  ]
  return (
    <View style={s.sigRow} wrap={false}>
      {slots.map(([label, role]) => (
        <View key={label} style={s.sigCol}>
          <View style={s.sigLine}><Text style={s.sigLabel}>{label}</Text></View>
          <Text style={s.sigRole}>{role}</Text>
        </View>
      ))}
    </View>
  )
}

export function PostInspectionsReportPdf({ model, generatedAt }: { model: ReportModel; generatedAt: string }) {
  const internal = model.variant === 'internal'
  const meta = [
    { label: 'Detachment', value: model.detachmentName },
    { label: 'Period', value: model.periodLabel },
    ...(internal && model.filters
      ? [
          { label: 'Shift filter', value: model.filters.shiftLabel },
          { label: 'Supervisor filter', value: model.filters.supervisorLabel },
        ]
      : []),
    { label: 'Target', value: `${model.targetPct}%` },
    { label: 'Generated', value: generatedAt },
  ]
  const footerLeft = internal
    ? `EagleWatch Security Services — Internal Ops Record · Filters: ${model.filters?.shiftLabel ?? 'All'} · ${model.filters?.supervisorLabel ?? 'All'} supervisors`
    : 'EagleWatch Security Services — Post Inspection Compliance'
  const empty = model.matrix.sections.length === 0
  return (
    <Document>
      <Page size="A4" orientation="landscape" style={[pdfStyles.page, { paddingBottom: 34 }]}>
        <Letterhead
          title={internal ? 'POST INSPECTION COMPLIANCE — INTERNAL OPS RECORD' : 'POST INSPECTION COMPLIANCE REPORT'}
          meta={meta}
        />
        {internal && <Text style={s.internalMark}>Internal document — not for client distribution</Text>}

        {empty ? (
          <Text style={pdfStyles.emptyText}>No inspection data for this period.</Text>
        ) : (
          <>
            <Tiles model={model} />

            {internal ? (
              <View style={s.cols2}>
                <View style={s.col}>
                  <Text style={s.sec}>Supervisor scorecards (full)</Text>
                  <ScorecardTable cards={model.scorecards} internal />
                </View>
                <View style={s.col}>
                  <Text style={s.sec}>Compliance by area — condensed</Text>
                  <AreaRollupTable model={model} />
                </View>
              </View>
            ) : null}

            <Text style={s.sec}>Compliance matrix — areas x days</Text>
            <MatrixTable matrix={model.matrix} />

            {!internal && (
              <>
                <Text style={s.sec}>Supervisor accountability</Text>
                <ScorecardTable cards={model.scorecards} internal={false} />
                <Text style={s.sec}>Key findings this period</Text>
                <KeyFindings model={model} />
                <SignatureBlock />
              </>
            )}

            {internal && (
              <>
                <Text style={s.sec}>Findings — full list ({model.findings.length})</Text>
                <FullFindings model={model} />
              </>
            )}
          </>
        )}

        <View style={s.footer} fixed>
          <Text style={pdfStyles.footerText}>{footerLeft}</Text>
          <Text
            style={pdfStyles.footerText}
            render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages} · Generated ${generatedAt} (PHT)`}
          />
        </View>
      </Page>
    </Document>
  )
}
