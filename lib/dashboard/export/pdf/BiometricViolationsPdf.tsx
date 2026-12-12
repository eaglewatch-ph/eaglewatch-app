// lib/dashboard/export/pdf/BiometricViolationsPdf.tsx
// Branded biometric violations PDF report.
// Rendered server-side by the nodejs route handler at:
//   app/dashboard/admin/manhour/biometrics/export-pdf/route.tsx
//
// SERVER-ONLY — uses @react-pdf/renderer + the shared styles module.

import { Document, Page, View, Text } from '@react-pdf/renderer'
import type { ExportRow } from '@/app/dashboard/admin/manhour/biometrics/export-loader'
import { pdfStyles, Letterhead } from './styles'

// Column flex widths (proportional). Sum = 100 relative units.
const COL = {
  guard:         '22%',
  detachment:    '22%',
  work_date:     '12%',
  shift:         '8%',
  violation_type:'22%',
  status:        '14%',
}

export function BiometricViolationsPdf({
  rows,
  generatedAt,
  filterNote,
}: {
  rows: ExportRow[]
  generatedAt: string
  filterNote?: string
}) {
  const meta: { label: string; value: string }[] = [
    { label: 'Generated', value: generatedAt },
    ...(filterNote ? [{ label: 'Filter', value: filterNote }] : []),
    { label: 'Total Rows', value: String(rows.length) },
  ]

  return (
    <Document>
      <Page size="A4" style={pdfStyles.page}>
        {/* Letterhead + title + meta */}
        <Letterhead title="Biometric Violations Report" meta={meta} />

        {/* Table */}
        {rows.length === 0 ? (
          <Text style={pdfStyles.emptyText}>
            No violations for the selected filter.
          </Text>
        ) : (
          <View style={pdfStyles.table}>
            {/* Header row */}
            <View style={pdfStyles.tableHeaderRow}>
              <Text style={[pdfStyles.th, { width: COL.guard }]}>Guard</Text>
              <Text style={[pdfStyles.th, { width: COL.detachment }]}>Detachment</Text>
              <Text style={[pdfStyles.th, { width: COL.work_date }]}>Work Date</Text>
              <Text style={[pdfStyles.th, { width: COL.shift }]}>Shift</Text>
              <Text style={[pdfStyles.th, { width: COL.violation_type }]}>Violation Type</Text>
              <Text style={[pdfStyles.th, { width: COL.status }]}>Status</Text>
            </View>

            {/* Data rows with zebra striping */}
            {rows.map((row, i) => (
              <View key={i} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
                <Text style={[pdfStyles.td, { width: COL.guard }]}>{row.guard}</Text>
                <Text style={[pdfStyles.td, { width: COL.detachment }]}>{row.detachment}</Text>
                <Text style={[pdfStyles.td, { width: COL.work_date }]}>{row.work_date}</Text>
                <Text style={[pdfStyles.td, { width: COL.shift }]}>{row.shift}</Text>
                <Text style={[pdfStyles.td, { width: COL.violation_type }]}>{row.violation_type}</Text>
                <Text style={[pdfStyles.td, { width: COL.status }]}>{row.status}</Text>
              </View>
            ))}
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
