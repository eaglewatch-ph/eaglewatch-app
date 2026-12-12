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
import path from 'node:path'

const LOGO_PATH = path.join(process.cwd(), 'public', 'logo.png')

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
    borderTop: 1.5,
    borderBottom: 0.75,
    borderColor: '#0b2545',
  },
  title: { fontSize: 13, fontWeight: 'bold', color: '#0b2545' },
  subtitle: { fontSize: 9, color: '#475569', marginTop: 1 },

  // --- meta strip ---
  metaRow: {
    flexDirection: 'row',
    marginTop: 8, marginBottom: 6,
    paddingVertical: 5, paddingHorizontal: 8,
    backgroundColor: '#f1f5f9',
    borderRadius: 2,
    borderLeft: 3, borderColor: '#0b2545',
  },
  metaCol: { flexDirection: 'column', marginRight: 14 },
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
  table: { borderTop: 1, borderLeft: 1, borderRight: 1, borderColor: '#1a1a1a' },
  row: { flexDirection: 'row', borderBottom: 1, borderColor: '#1a1a1a', minHeight: 22 },
  headerRow: { backgroundColor: '#0b2545', minHeight: 18 },
  hcell: {
    paddingVertical: 3, paddingHorizontal: 3,
    fontWeight: 'bold', fontSize: 7,
    color: '#ffffff',
    borderRight: 0.75, borderColor: '#ffffff',
    justifyContent: 'center',
  },
  cell: {
    paddingVertical: 3, paddingHorizontal: 3,
    fontSize: 8,
    borderRight: 1, borderColor: '#1a1a1a',
    justifyContent: 'center',
  },
  // alternate row tint for readability — keep subtle so handwriting reads clean.
  rowAlt: { backgroundColor: '#fafafa' },

  // Column widths sum: 18 + 52 + 68 + 78 + 46 + 88 + 46 + 88 + 54 = 538pt.
  // LETTER portrait = 612pt wide; 28pt page margin × 2 = usable 556pt. Fits.
  numCol:    { width: 18, textAlign: 'right' },
  postCol:   { width: 52 },
  guardCol:  { width: 68 },
  actualCol: { width: 78 },
  timeCol:   { width: 46, textAlign: 'center' },
  signCol:   { width: 88 },
  noteCol:   { width: 54 },

  smallNote: { fontSize: 7, color: '#94a3b8' },

  // --- area title band (grouped print only; no-op on the flat path) ---
  areaBand: {
    flexDirection: 'row', alignItems: 'center',
    minHeight: 16,
    paddingVertical: 3, paddingHorizontal: 6,
    backgroundColor: '#e2e8f0',
    borderBottomWidth: 1, borderBottomColor: '#1a1a1a',
    borderLeftWidth: 3, borderLeftColor: '#0b2545',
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
    borderTop: 1, borderColor: '#1a1a1a',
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
    borderTop: 0.5, borderColor: '#cbd5e1',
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
    <View style={s.metaRow}>
      <View style={s.metaCol}>
        <Text style={s.metaLabel}>Detachment</Text>
        <Text style={s.metaValue}>{props.detachmentName}</Text>
      </View>
      {props.clientName && (
        <View style={s.metaCol}>
          <Text style={s.metaLabel}>Client</Text>
          <Text style={s.metaValue}>{props.clientName}</Text>
        </View>
      )}
      <View style={s.metaCol}>
        <Text style={s.metaLabel}>Date</Text>
        <Text style={s.metaValue}>{dateLabel}</Text>
      </View>
      {props.batchNumber != null && (
        <View style={s.metaCol}>
          <Text style={s.metaLabel}>Batch</Text>
          <Text style={s.metaValue}>B{props.batchNumber}</Text>
        </View>
      )}
      {props.periodCode && (
        <View style={s.metaCol}>
          <Text style={s.metaLabel}>Period</Text>
          <Text style={s.metaValue}>{props.periodCode}</Text>
        </View>
      )}
      {cutoff && (
        <View style={s.metaCol}>
          <Text style={s.metaLabel}>Cut-off</Text>
          <Text style={s.metaValue}>{cutoff}</Text>
        </View>
      )}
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
          <Text style={s.brandName}>EAGLEWATCH SECURITY SERVICES</Text>
          <Text style={s.brandTagline}>Operations · Daily Activity Report</Text>
        </View>
      </View>

      {/* Title band */}
      <View style={s.titleBand}>
        <Text style={s.title}>Daily Activity Report — Physical Sign-In Sheet</Text>
        <Text style={s.subtitle}>Paper backup for guards to record actual time in / out and sign.</Text>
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

      <Text style={s.shiftBadge}>
        {props.shift === 'DS' ? 'DAY SHIFT' : 'NIGHT SHIFT'}
      </Text>

      <Text style={s.legend}>
        Guards: write your actual time in / time out, then sign. The pre-printed guard is the assigned roster — if you covered for someone else, write your own name in the Actual Guard column.
      </Text>

      <View style={s.table}>
        {/* `fixed` so the header row repeats on every page when the table
            spills (large detachments with 100+ guards). */}
        <View style={[s.row, s.headerRow]} fixed>
          <Text style={[s.hcell, s.numCol]}>#</Text>
          <Text style={[s.hcell, s.postCol]}>Post</Text>
          <Text style={[s.hcell, s.guardCol]}>Assigned (forecast)</Text>
          <Text style={[s.hcell, s.actualCol]}>Actual (printed name)</Text>
          <Text style={[s.hcell, s.timeCol]}>Time In</Text>
          <Text style={[s.hcell, s.signCol]}>Signature In</Text>
          <Text style={[s.hcell, s.timeCol]}>Time Out</Text>
          <Text style={[s.hcell, s.signCol]}>Signature Out</Text>
          <Text style={[s.hcell, s.noteCol]}>Notes</Text>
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
                <Text style={s.areaBandText}>{item.areaName}</Text>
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
              <Text style={[s.cell, s.numCol]}>{num}</Text>
              <View style={[s.cell, s.postCol]}>
                <Text>{r.post_code}</Text>
                <Text style={s.smallNote}>{r.post_name}</Text>
                {r.is_historical && <Text style={s.smallNote}>Deactivated post — historical only</Text>}
              </View>
              <View style={[s.cell, s.guardCol]}>
                <Text>{r.forecastGuard ?? '(unassigned)'}</Text>
                {r.forecastStatus && r.forecastStatus !== 'present' && (
                  <Text style={s.smallNote}>{r.forecastStatus}</Text>
                )}
              </View>
              <Text style={[s.cell, s.actualCol]}> </Text>
              <Text style={[s.cell, s.timeCol]}> </Text>
              <Text style={[s.cell, s.signCol]}> </Text>
              <Text style={[s.cell, s.timeCol]}> </Text>
              <Text style={[s.cell, s.signCol]}> </Text>
              <Text style={[s.cell, s.noteCol]}> </Text>
            </View>
          )
        })}
      </View>

      {/* Signatures */}
      <View style={s.signRow}>
        <View style={s.signBox}>
          <Text style={s.signLine}>Detachment Supervisor</Text>
          <Text style={s.signCaption}>Signature over printed name</Text>
        </View>
        <View style={s.signBox}>
          <Text style={s.signLine}>Client Acknowledgement</Text>
          <Text style={s.signCaption}>Signature over printed name</Text>
        </View>
      </View>

      {/* Footer */}
      <View style={s.pageFooter} fixed>
        <Text>Eaglewatch Security Services · DAR Physical Sign-In Sheet</Text>
        <Text render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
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
