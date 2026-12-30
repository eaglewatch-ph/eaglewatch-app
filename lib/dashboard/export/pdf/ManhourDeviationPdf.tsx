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
  /** Why the hours differ (see lib/deviations/shift-hours.ts): nothing filed, filed short, worked above. */
  noRecord: number
  short: number
  extra: number
  drift?: boolean
}

// Column flex widths (proportional). Sum = 100 relative units.
// detachment 20.5 + authorized 8.5 + temporary 10.5 + actual 8.5 + deviation 9.5 + pct 9.5 + noRecord 9 + short 8.5
// + extra 8.5 + drift 7 = 100
const COL = {
  detachment:  '20.5%',
  authorized:  '8.5%',
  temporary:   '10.5%',
  actual:      '8.5%',
  deviation:   '9.5%',
  pct:         '9.5%',
  noRecord:    '9%',
  short:       '8.5%',
  extra:       '8.5%',
  drift:       '7%',
}

// Hours to one decimal; a difference carries its sign, zero carries none.
const hrs = (n: number) => n.toFixed(1)
const signed = (n: number) => (n > 0 ? '+' : '') + hrs(n)

export function ManhourDeviationPdf({
  rows,
  generatedAt,
  periodNote,
  countedThroughNote,
  nothingCounted,
}: {
  rows: ManhourDeviationRow[]
  generatedAt: string
  periodNote?: string
  /** Set when the figures stop before the period end, or a finished day still has a shift left out. */
  countedThroughNote?: string
  /** No day of the period has finished yet: there are no figures to print. */
  nothingCounted?: boolean
}) {
  const showRows = !nothingCounted && rows.length > 0
  const meta: { label: string; value: string }[] = [
    { label: 'Generated', value: generatedAt },
    ...(periodNote ? [{ label: 'Period', value: periodNote }] : []),
    ...(countedThroughNote ? [{ label: 'Counted through', value: countedThroughNote }] : []),
    { label: 'Total Rows', value: String(showRows ? rows.length : 0) },
  ]

  return (
    <Document>
      <Page size="A4" style={pdfStyles.page}>
        {/* Letterhead + title + meta */}
        <Letterhead title="Manpower Deviation Report" meta={meta} />

        {/* Table */}
        {!showRows ? (
          <Text style={pdfStyles.emptyText}>
            {nothingCounted ? 'No finished shifts in this period yet.' : 'No deviation data for the selected period.'}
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
              <Text style={[pdfStyles.th, { width: COL.noRecord, textAlign: 'right' }]}>No record (h)</Text>
              <Text style={[pdfStyles.th, { width: COL.short, textAlign: 'right' }]}>Short (h)</Text>
              <Text style={[pdfStyles.th, { width: COL.extra, textAlign: 'right' }]}>Extra (h)</Text>
              <Text style={[pdfStyles.th, { width: COL.drift, textAlign: 'center' }]}>Drift</Text>
            </View>

            {/* Data rows with zebra striping */}
            {rows.map((row, i) => (
              <View key={i} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
                <Text style={[pdfStyles.td, { width: COL.detachment }]}>{row.detachment}</Text>
                <Text style={[pdfStyles.td, { width: COL.authorized, textAlign: 'right' }]}>
                  {hrs(row.authorized)}
                </Text>
                <Text style={[pdfStyles.td, { width: COL.temporary, textAlign: 'right' }]}>
                  {row.temporary ? signed(row.temporary) : '—'}
                </Text>
                <Text style={[pdfStyles.td, { width: COL.actual, textAlign: 'right' }]}>
                  {hrs(row.actual)}
                </Text>
                <Text style={[pdfStyles.td, { width: COL.deviation, textAlign: 'right' }]}>
                  {signed(row.deviation)}
                </Text>
                <Text style={[pdfStyles.td, { width: COL.pct, textAlign: 'right' }]}>
                  {row.pct == null ? '—' : row.pct >= 0 ? `+${row.pct}%` : `${row.pct}%`}
                </Text>
                <Text style={[pdfStyles.td, { width: COL.noRecord, textAlign: 'right' }]}>{row.noRecord ? hrs(row.noRecord) : '—'}</Text>
                <Text style={[pdfStyles.td, { width: COL.short, textAlign: 'right' }]}>{row.short ? hrs(row.short) : '—'}</Text>
                <Text style={[pdfStyles.td, { width: COL.extra, textAlign: 'right' }]}>{row.extra ? hrs(row.extra) : '—'}</Text>
                <Text style={[pdfStyles.td, { width: COL.drift, textAlign: 'center' }]}>
                  {row.drift ? '⚠' : '—'}
                </Text>
              </View>
            ))}
          </View>
        )}

        {/* Drift tally summary */}
        {showRows && (
          <View style={{ marginTop: 8 }}>
            <Text style={pdfStyles.footerText}>
              Drift-affected detachments: {rows.filter((r) => r.drift).length} of {rows.length}
            </Text>
            <Text style={pdfStyles.footerText}>
              Billed = permanent IDOF only. Temporary = augmentation (tenant-paid, +) or temporary reduction (−).
              Deviation is judged against billed + temporary.
            </Text>
            <Text style={pdfStyles.footerText}>
              No record = authorized shift with nothing filed. Short = filed below authorized. Extra = above it. Deviation = extra – no record – short (each rounded to 0.1 h).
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
