// components/reports/dar/PdfPhysicalSheet.tsx
//
// Physical sign-in / sign-out sheet — professionally formatted paper backup.
//
// Layout per shift page:
//   ┌─────────────────────────────────────────────────────────────────┐
//   │ [LOGO]   EAGLEWATCH SECURITY SERVICES                           │
//   │          Daily Activity Report — Physical Sign-In Sheet         │
//   ├─────────────────────────────────────────────────────────────────┤
//   │ Detachment: X       Date: 2026-05-29       Shift: Day           │
//   │ Batch: B3   Period: 0511   Cut-off: May 18 – Jun 02             │
//   ├─────────────────────────────────────────────────────────────────┤
//   │ Legend / instructions                                            │
//   ├─────────────────────────────────────────────────────────────────┤
//   │ # | Post | Assigned (forecast) | Actual | In | Out | Sig | Note  │
//   │ ╱ |  ╱   |         ╱           |        |    |     |     |       │
//   └─────────────────────────────────────────────────────────────────┘
//        ___ Detachment Supervisor       ___ Client Acknowledgement
//                                                Page X of Y

import { Document, Page, Text, View, Image, StyleSheet } from '@react-pdf/renderer'
import type { ComponentProps } from 'react'
import path from 'node:path'

const LOGO_PATH = path.join(process.cwd(), 'public', 'logo.png')

// Every Text on this sheet goes through SheetText: no hyphenation. A word too long for its column is cut into pieces
// with an empty syllable between them (react-pdf's break without a hyphen), so it wraps instead of spilling into the
// next column. Per Text on purpose: Font.registerHyphenationCallback would change every other PDF in the process.
function SheetText({ longWord = 12, ...props }: ComponentProps<typeof Text> & { longWord?: number }) {
  return (
    <Text
      {...props}
      hyphenationCallback={(word: string) => word.length <= longWord
        ? [word]
        : (word.match(new RegExp(`.{1,${longWord}}`, 'g')) ?? [word]).flatMap((piece, i) => (i ? ['', piece] : [piece]))}
    />
  )
}

const s = StyleSheet.create({
  page: {
    paddingTop: 24, paddingBottom: 32, paddingHorizontal: 28,
    fontSize: 9, fontFamily: 'Helvetica', color: '#1a1a1a',
  },

  // --- header band ---
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 6 },
  logo: { width: 38, height: 38 },
  brandText: { flexDirection: 'column' },
  brandName: { fontSize: 12, fontWeight: 'bold', letterSpacing: 0.4, color: '#0b2545' },
  brandTagline: { fontSize: 8, color: '#475569' },
  titleBand: {
    marginTop: 4,
    paddingTop: 6,
    paddingBottom: 6,
    borderTopWidth: 1.5, borderTopColor: '#0b2545',
    borderBottomWidth: 0.75, borderBottomColor: '#0b2545',
  },
  title: { fontSize: 13, fontWeight: 'bold', color: '#0b2545' },
  subtitle: { fontSize: 9, color: '#475569', marginTop: 1 },

  // --- meta strip ---
  metaStrip: {
    marginTop: 8, marginBottom: 6,
    paddingVertical: 5, paddingHorizontal: 8,
    backgroundColor: '#f1f5f9',
    borderLeftWidth: 3, borderLeftColor: '#0b2545',
  },
  // Fixed-width columns, so a long value wraps inside its own box. Row 1: site + client. Row 2: date + payroll period.
  metaRow: { flexDirection: 'row' },
  metaRowSecond: { marginTop: 4 },
  metaCol: { flexDirection: 'column', paddingRight: 10 },
  metaHalf: { width: '50%' },
  metaDate: { width: 150 },
  metaBatch: { width: 60 },
  metaPeriod: { width: 70 },
  metaCutoff: { flex: 1 },
  metaLabel: { fontSize: 7, color: '#64748b', textTransform: 'uppercase', letterSpacing: 0.4 },
  metaValue: { fontSize: 10, fontWeight: 'bold', color: '#0b2545' },

  shiftBadge: {
    marginTop: 4, marginBottom: 8,
    alignSelf: 'flex-start',
    paddingVertical: 3, paddingHorizontal: 8,
    backgroundColor: '#0b2545', color: '#ffffff',
    fontSize: 10, fontWeight: 'bold', letterSpacing: 0.6,
    borderRadius: 2,
  },

  legend: {
    fontSize: 8, color: '#475569', marginBottom: 6,
    fontStyle: 'italic',
  },

  // --- table ---
  // Row min-height tuned for 100-guard detachments: each row is tall enough
  // to write in legibly but small enough to fit ~20 rows per portrait page.
  // The outer border is drawn by the rows themselves: a border on the table View runs on to the foot of every
  // page it spills over, below the last row.
  row: {
    flexDirection: 'row', minHeight: 22,
    borderBottomWidth: 1, borderBottomColor: '#1a1a1a',
    borderLeftWidth: 1, borderLeftColor: '#1a1a1a',
    borderRightWidth: 1, borderRightColor: '#1a1a1a',
  },
  headerRow: { backgroundColor: '#0b2545', minHeight: 18 },
  hcell: {
    paddingVertical: 3, paddingHorizontal: 3,
    fontWeight: 'bold', fontSize: 7,
    color: '#ffffff',
    borderRightWidth: 0.75, borderRightColor: '#ffffff',
    justifyContent: 'center',
  },
  cell: {
    paddingVertical: 3, paddingHorizontal: 3,
    fontSize: 8,
    borderRightWidth: 1, borderRightColor: '#1a1a1a',
    justifyContent: 'center',
  },
  // alternate row tint for readability — keep subtle so handwriting reads clean.
  rowAlt: { backgroundColor: '#fafafa' },

  // Column widths sum: 18 + 80 + 78 + 80 + 40 + 80 + 40 + 80 + 54 = 550pt.
  // LETTER portrait = 612pt wide; 28pt page margin × 2 = usable 556pt, 554pt inside the table's 1pt side borders.
  // Keep the sum within 554: react-pdf silently compresses an over-wide row.
  numCol:    { width: 18, textAlign: 'right' },
  postCol:   { width: 80 },
  guardCol:  { width: 78 },
  actualCol: { width: 80 },
  timeCol:   { width: 40, textAlign: 'center' },
  signCol:   { width: 80 },
  noteCol:   { width: 54, borderRightWidth: 0 },

  smallNote: { fontSize: 7, color: '#94a3b8' },

  // --- area title band (grouped print only; no-op on the flat path) ---
  areaBand: {
    flexDirection: 'row', alignItems: 'center',
    minHeight: 16,
    paddingVertical: 3, paddingHorizontal: 6,
    backgroundColor: '#e2e8f0',
    borderBottomWidth: 1, borderBottomColor: '#1a1a1a',
    borderLeftWidth: 3, borderLeftColor: '#0b2545',
    borderRightWidth: 1, borderRightColor: '#1a1a1a',
  },
  areaBandText: { fontSize: 7, fontWeight: 'bold', color: '#0b2545', textTransform: 'uppercase', letterSpacing: 0.4 },

  // --- signatures ---
  signRow: {
    marginTop: 32, flexDirection: 'row',
    justifyContent: 'space-between', fontSize: 9,
  },
  signBox: { width: 220, alignItems: 'center' },
  signLine: {
    width: 220,
    borderTopWidth: 1, borderTopColor: '#1a1a1a',
    paddingTop: 3, marginTop: 28,
    textAlign: 'center', fontSize: 9, fontWeight: 'bold',
  },
  signCaption: { textAlign: 'center', fontSize: 7, color: '#64748b', marginTop: 1 },

  // --- footer ---
  pageFooter: {
    position: 'absolute',
    bottom: 16, left: 28, right: 28,
    flexDirection: 'row', justifyContent: 'space-between',
    fontSize: 7, color: '#94a3b8',
    borderTopWidth: 0.5, borderTopColor: '#cbd5e1',
    paddingTop: 4,
  },
})

export type PhysicalSheetRow = {
  post_code: string
  post_name: string
  forecastGuard?: string
  forecastStatus?: string
  area_name?: string | null   // area grouping — null/undefined = ungrouped
  area_sort?: number | null   // ordering key; null sorts first (ungrouped)
  area_color?: string | null  // hex accent for the title band
  // A deactivated post kept on the sheet only because it has an entry on
  // this date — see lib/dar/effective-posts.ts.
  is_historical?: boolean
}

export type PdfPhysicalSheetData = {
  detachmentName: string
  workDate: string
  dsRows: PhysicalSheetRow[]
  nsRows: PhysicalSheetRow[]
  // Payroll context — printed in the meta strip when available.
  batchNumber?: number | null
  periodCode?: string | null
  cutoffStart?: string | null
  cutoffEnd?: string | null
  // Optional — used in the supervisor signature line.
  supervisorName?: string
  clientName?: string
}

function MetaStrip(props: {
  detachmentName: string
  workDate: string
  shift: 'DS' | 'NS'
  batchNumber?: number | null
  periodCode?: string | null
  cutoffStart?: string | null
  cutoffEnd?: string | null
  clientName?: string
}) {
  const cutoff = props.cutoffStart && props.cutoffEnd
    ? formatCutoff(props.cutoffStart, props.cutoffEnd)
    : null
  const dateLabel = formatWorkDateWithDay(props.workDate)
  return (
    <View style={s.metaStrip}>
      <View style={s.metaRow}>
        <View style={[s.metaCol, s.metaHalf]}>
          <SheetText style={s.metaLabel}>Detachment</SheetText>
          <SheetText style={s.metaValue} longWord={30}>{props.detachmentName}</SheetText>
        </View>
        {props.clientName && (
          <View style={[s.metaCol, s.metaHalf]}>
            <SheetText style={s.metaLabel}>Client</SheetText>
            <SheetText style={s.metaValue} longWord={30}>{props.clientName}</SheetText>
          </View>
        )}
      </View>
      <View style={[s.metaRow, s.metaRowSecond]}>
        <View style={[s.metaCol, s.metaDate]}>
          <SheetText style={s.metaLabel}>Date</SheetText>
          <SheetText style={s.metaValue} longWord={30}>{dateLabel}</SheetText>
        </View>
        {props.batchNumber != null && (
          <View style={[s.metaCol, s.metaBatch]}>
            <SheetText style={s.metaLabel}>Batch</SheetText>
            <SheetText style={s.metaValue} longWord={30}>B{props.batchNumber}</SheetText>
          </View>
        )}
        {props.periodCode && (
          <View style={[s.metaCol, s.metaPeriod]}>
            <SheetText style={s.metaLabel}>Period</SheetText>
            <SheetText style={s.metaValue} longWord={30}>{props.periodCode}</SheetText>
          </View>
        )}
        {cutoff && (
          <View style={[s.metaCol, s.metaCutoff]}>
            <SheetText style={s.metaLabel}>Cut-off</SheetText>
            <SheetText style={s.metaValue} longWord={30}>{cutoff}</SheetText>
          </View>
        )}
      </View>
    </View>
  )
}

const MONTHS = ['', 'Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
const WEEKDAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']

function formatShortDate(iso: string): string {
  // 'YYYY-MM-DD' → 'Mon DD'
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso
  const [, m, d] = iso.split('-')
  return `${MONTHS[Number(m)] ?? m} ${Number(d)}`
}

function formatCutoff(start: string, end: string): string {
  // 'May 18 – Jun 2, 2026' when same year; otherwise spell both years.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return `${start} – ${end}`
  const startY = start.slice(0, 4)
  const endY = end.slice(0, 4)
  if (startY === endY) return `${formatShortDate(start)} – ${formatShortDate(end)}, ${endY}`
  return `${formatShortDate(start)}, ${startY} – ${formatShortDate(end)}, ${endY}`
}

function formatWorkDateWithDay(iso: string): string {
  // 'YYYY-MM-DD' → 'Monday · 2026-05-29'
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso
  // Anchor to PHT-noon UTC so DOW is stable across timezones (CLAUDE.md #5).
  const dow = new Date(iso + 'T12:00:00Z').getUTCDay()
  return `${WEEKDAYS[dow]} · ${iso}`
}

// --- area grouping (pure) ---
// Detects grouping, stable-sorts rows into (area_sort asc, ungrouped-first,
// input-order-within-area) order, and interleaves area title-band markers.
// The `#` counter stays a continuous running count across the whole sheet.
type SheetItem =
  | { kind: 'band'; areaName: string; areaColor: string | null }
  | { kind: 'row'; row: PhysicalSheetRow; num: number }

function buildSheetItems(rows: PhysicalSheetRow[]): SheetItem[] {
  const grouped = rows.some((r) => r.area_name != null)
  if (!grouped) {
    return rows.map((row, i) => ({ kind: 'row', row, num: i + 1 }))
  }
  const indexed = rows.map((row, i) => ({ row, i }))
  indexed.sort((a, b) => {
    const as = a.row.area_sort ?? -Infinity
    const bs = b.row.area_sort ?? -Infinity
    return as !== bs ? as - bs : a.i - b.i
  })
  const items: SheetItem[] = []
  let lastAreaName: string | null = null
  let num = 0
  for (const { row } of indexed) {
    const areaName = row.area_name ?? null
    if (areaName !== null && areaName !== lastAreaName) {
      items.push({ kind: 'band', areaName, areaColor: row.area_color ?? null })
    }
    num += 1
    items.push({ kind: 'row', row, num })
    lastAreaName = areaName
  }
  return items
}

// Only a 6-digit hex is safe to inline as a CSS-style border color; anything
// else (null, a non-hex form) falls back to the brand navy so the style stays
// valid (mirrors lib/detachment-areas/palette.ts:areaAccentTint's guard).
function bandAccentColor(color: string | null | undefined): string {
  return color && /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#0b2545'
}

function ShiftPage(props: PdfPhysicalSheetData & { shift: 'DS' | 'NS'; rows: PhysicalSheetRow[] }) {
  return (
    <Page size="LETTER" orientation="portrait" style={s.page}>
      {/* Brand row */}
      <View style={s.brandRow}>
        <Image src={LOGO_PATH} style={s.logo} />
        <View style={s.brandText}>
          <SheetText longWord={30} style={s.brandName}>EAGLEWATCH SECURITY SERVICES</SheetText>
          <SheetText longWord={30} style={s.brandTagline}>Operations · Daily Activity Report</SheetText>
        </View>
      </View>

      {/* Title band */}
      <View style={s.titleBand}>
        <SheetText longWord={30} style={s.title}>Daily Activity Report — Physical Sign-In Sheet</SheetText>
        <SheetText longWord={30} style={s.subtitle}>Paper backup for guards to record actual time in / out and sign.</SheetText>
      </View>

      {/* Meta strip */}
      <MetaStrip
        detachmentName={props.detachmentName}
        workDate={props.workDate}
        shift={props.shift}
        batchNumber={props.batchNumber}
        periodCode={props.periodCode}
        cutoffStart={props.cutoffStart}
        cutoffEnd={props.cutoffEnd}
        clientName={props.clientName}
      />

      <SheetText style={s.shiftBadge}>
        {props.shift === 'DS' ? 'DAY SHIFT' : 'NIGHT SHIFT'}
      </SheetText>

      <SheetText longWord={30} style={s.legend}>
        Guards: write your actual time in / time out, then sign. The pre-printed guard is the assigned roster — if you covered for someone else, write your own name in the Actual Guard column.
      </SheetText>

      <View>
        {/* `fixed` so the header row repeats on every page when the table
            spills (large detachments with 100+ guards). */}
        <View style={[s.row, s.headerRow]} fixed>
          <SheetText style={[s.hcell, s.numCol]}>#</SheetText>
          <SheetText style={[s.hcell, s.postCol]}>Post</SheetText>
          <SheetText style={[s.hcell, s.guardCol]}>Assigned (forecast)</SheetText>
          <SheetText style={[s.hcell, s.actualCol]}>Actual (printed name)</SheetText>
          <SheetText style={[s.hcell, s.timeCol]}>Time In</SheetText>
          <SheetText style={[s.hcell, s.signCol]}>Signature In</SheetText>
          <SheetText style={[s.hcell, s.timeCol]}>Time Out</SheetText>
          <SheetText style={[s.hcell, s.signCol]}>Signature Out</SheetText>
          <SheetText style={[s.hcell, s.noteCol]}>Notes</SheetText>
        </View>

        {buildSheetItems(props.rows).map((item, idx) => {
          if (item.kind === 'band') {
            return (
              <View
                key={`band-${item.areaName}-${idx}`}
                wrap={false}
                minPresenceAhead={44}
                style={[s.areaBand, { borderLeftColor: bandAccentColor(item.areaColor) }]}
              >
                <SheetText longWord={30} style={s.areaBandText}>{item.areaName}</SheetText>
              </View>
            )
          }
          const { row: r, num } = item
          return (
            <View
              key={`${r.post_code}-${idx}`}
              wrap={false}
              style={[s.row, num % 2 === 0 ? s.rowAlt : {}]}
            >
              <SheetText style={[s.cell, s.numCol]}>{num}</SheetText>
              <View style={[s.cell, s.postCol]}>
                <SheetText>{r.post_code}</SheetText>
                <SheetText style={s.smallNote}>{r.post_name}</SheetText>
                {r.is_historical && <SheetText style={s.smallNote}>Deactivated post — historical only</SheetText>}
              </View>
              <View style={[s.cell, s.guardCol]}>
                <SheetText>{r.forecastGuard ?? '(unassigned)'}</SheetText>
                {r.forecastStatus && r.forecastStatus !== 'present' && (
                  <SheetText style={s.smallNote}>{r.forecastStatus}</SheetText>
                )}
              </View>
              <SheetText style={[s.cell, s.actualCol]}> </SheetText>
              <SheetText style={[s.cell, s.timeCol]}> </SheetText>
              <SheetText style={[s.cell, s.signCol]}> </SheetText>
              <SheetText style={[s.cell, s.timeCol]}> </SheetText>
              <SheetText style={[s.cell, s.signCol]}> </SheetText>
              <SheetText style={[s.cell, s.noteCol]}> </SheetText>
            </View>
          )
        })}
      </View>

      {/* Signatures */}
      <View style={s.signRow} wrap={false}>
        <View style={s.signBox}>
          <SheetText style={s.signLine}>Detachment Supervisor</SheetText>
          <SheetText style={s.signCaption}>Signature over printed name</SheetText>
        </View>
        <View style={s.signBox}>
          <SheetText style={s.signLine}>Client Acknowledgement</SheetText>
          <SheetText style={s.signCaption}>Signature over printed name</SheetText>
        </View>
      </View>

      {/* Footer */}
      <View style={s.pageFooter} fixed>
        <SheetText>Eaglewatch Security Services · DAR Physical Sign-In Sheet</SheetText>
        <SheetText render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
      </View>
    </Page>
  )
}

export function PdfPhysicalSheet({ data }: { data: PdfPhysicalSheetData }) {
  return (
    <Document>
      <ShiftPage {...data} shift="DS" rows={data.dsRows} />
      <ShiftPage {...data} shift="NS" rows={data.nsRows} />
    </Document>
  )
}

/**
 * Multi-detachment variant: one combined PDF containing every detachment's
 * 2 shift pages (DS then NS). Used by SO-type supervisors who handle 2-10
 * detachments and want a single print job for the whole shift.
 */
export function PdfPhysicalSheetMulti({ items }: { items: PdfPhysicalSheetData[] }) {
  return (
    <Document>
      {items.flatMap((data) => [
        <ShiftPage key={`${data.detachmentName}-DS`} {...data} shift="DS" rows={data.dsRows} />,
        <ShiftPage key={`${data.detachmentName}-NS`} {...data} shift="NS" rows={data.nsRows} />,
      ])}
    </Document>
  )
}
