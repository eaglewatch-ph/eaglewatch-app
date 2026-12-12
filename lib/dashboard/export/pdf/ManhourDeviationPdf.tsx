// lib/dashboard/export/pdf/ManhourDeviationPdf.tsx
// Branded manpower deviation PDF report.
// Rendered server-side by the nodejs route handler at:
//   app/dashboard/admin/deployment/manpower-deviation/export-pdf/route.tsx
//
// SERVER-ONLY — uses @react-pdf/renderer + the shared styles module.

import { Document, Page, View, Text } from '@react-pdf/renderer'
import { pdfStyles, Letterhead } from './styles'

export type ManhourDeviationRow = {
  detachment: string
  /** Billed — permanent IDOF authorization only. */
  authorized: number
  /** Signed temporary authorization: augmentation (tenant-paid, +) or
   *  temporary reduction (−). Kept separate from `authorized`. */
  temporary: number
  actual: number
  deviation: number
  /** null = zero authorization (nothing to divide by) → "—". */
  pct: number | null
  drift?: boolean
}

// Column flex widths (proportional). Sum = 100 relative units.
// detachment 28 + authorized 12 + temporary 12 + actual 12 + deviation 12 + pct 12 + drift 12 = 100
const COL = {
  detachment:  '28%',
  authorized:  '12%',
  temporary:   '12%',
  actual:      '12%',
  deviation:   '12%',
  pct:         '12%',
  drift:       '12%',
}

export function ManhourDeviationPdf({
  rows,
  generatedAt,
  periodNote,
}: {
  rows: ManhourDeviationRow[]
  generatedAt: string
  periodNote?: string
}) {
  const meta: { label: string; value: string }[] = [
    { label: 'Generated', value: generatedAt },
    ...(periodNote ? [{ label: 'Period', value: periodNote }] : []),
    { label: 'Total Rows', value: String(rows.length) },
  ]

  return (
    <Document>
      <Page size="A4" style={pdfStyles.page}>
        {/* Letterhead + title + meta */}
        <Letterhead title="Manpower Deviation Report" meta={meta} />

        {/* Table */}
        {rows.length === 0 ? (
          <Text style={pdfStyles.emptyText}>
            No deviation data for the selected period.
          </Text>
        ) : (
          <View style={pdfStyles.table}>
            {/* Header row */}
            <View style={pdfStyles.tableHeaderRow}>
              <Text style={[pdfStyles.th, { width: COL.detachment }]}>Detachment</Text>
              <Text style={[pdfStyles.th, { width: COL.authorized, textAlign: 'right' }]}>Billed (h)</Text>
              <Text style={[pdfStyles.th, { width: COL.temporary, textAlign: 'right' }]}>Temporary (h)</Text>
              <Text style={[pdfStyles.th, { width: COL.actual, textAlign: 'right' }]}>Actual (h)</Text>
              <Text style={[pdfStyles.th, { width: COL.deviation, textAlign: 'right' }]}>Deviation (h)</Text>
              <Text style={[pdfStyles.th, { width: COL.pct, textAlign: 'right' }]}>Deviation %</Text>
              <Text style={[pdfStyles.th, { width: COL.drift, textAlign: 'center' }]}>Drift</Text>
            </View>

            {/* Data rows with zebra striping */}
            {rows.map((row, i) => (
              <View key={i} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
                <Text style={[pdfStyles.td, { width: COL.detachment }]}>{row.detachment}</Text>
                <Text style={[pdfStyles.td, { width: COL.authorized, textAlign: 'right' }]}>
                  {row.authorized}
                </Text>
                <Text style={[pdfStyles.td, { width: COL.temporary, textAlign: 'right' }]}>
                  {row.temporary === 0 ? '—' : row.temporary > 0 ? `+${row.temporary}` : String(row.temporary)}
                </Text>
                <Text style={[pdfStyles.td, { width: COL.actual, textAlign: 'right' }]}>
                  {row.actual}
                </Text>
                <Text style={[pdfStyles.td, { width: COL.deviation, textAlign: 'right' }]}>
                  {row.deviation >= 0 ? `+${row.deviation}` : String(row.deviation)}
                </Text>
                <Text style={[pdfStyles.td, { width: COL.pct, textAlign: 'right' }]}>
                  {row.pct == null ? '—' : row.pct >= 0 ? `+${row.pct}%` : `${row.pct}%`}
                </Text>
                <Text style={[pdfStyles.td, { width: COL.drift, textAlign: 'center' }]}>
                  {row.drift ? '⚠' : '—'}
                </Text>
              </View>
            ))}
          </View>
        )}

        {/* Drift tally summary */}
        {rows.length > 0 && (
          <View style={{ marginTop: 8 }}>
            <Text style={pdfStyles.footerText}>
              Drift-affected detachments: {rows.filter((r) => r.drift).length} of {rows.length}
            </Text>
            <Text style={pdfStyles.footerText}>
              Billed = permanent IDOF only. Temporary = augmentation (tenant-paid, +) or temporary reduction (−).
              Deviation is judged against billed + temporary.
            </Text>
          </View>
        )}

        {/* Footer */}
        <View style={pdfStyles.footer}>
          <Text style={pdfStyles.footerText}>Official — Internal Use Only</Text>
          <Text style={pdfStyles.footerText}>Eaglewatch Security Services</Text>
        </View>
      </Page>
    </Document>
  )
}
