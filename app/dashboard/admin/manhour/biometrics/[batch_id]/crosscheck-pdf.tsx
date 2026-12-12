// crosscheck-pdf.tsx — React-PDF document for the Crosscheck Standards-Violation report.
// Server-only: imported exclusively from export-action.ts (a 'use server' file).
// Never import this from a Client Component.

import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

const s = StyleSheet.create({
  page: { padding: 28, fontFamily: 'Helvetica', fontSize: 9 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    borderBottomWidth: 2,
    paddingBottom: 8,
    marginBottom: 10,
  },
  brandText: { fontSize: 11, fontFamily: 'Helvetica-Bold' },
  title: {
    fontSize: 14,
    fontFamily: 'Helvetica-Bold',
    textAlign: 'center',
    marginBottom: 4,
    letterSpacing: 1,
  },
  subtitle: {
    fontSize: 9,
    textAlign: 'center',
    color: '#444',
    marginBottom: 12,
  },
  tableHeader: {
    flexDirection: 'row',
    backgroundColor: '#e7e5e4', // stone-200
    borderBottomWidth: 1,
    borderBottomColor: '#78716c',
    paddingVertical: 4,
    paddingHorizontal: 4,
  },
  tableRow: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: '#e7e5e4',
    paddingVertical: 3,
    paddingHorizontal: 4,
  },
  tableRowAlt: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: '#e7e5e4',
    backgroundColor: '#fafaf9',
    paddingVertical: 3,
    paddingHorizontal: 4,
  },
  thText: { fontFamily: 'Helvetica-Bold', fontSize: 8 },
  tdText: { fontSize: 8 },
  // Column widths (points, A4 page = 595 - 56 margins = 539 usable)
  colCode:    { width: 48 },
  colName:    { width: 100 },
  colDet:     { width: 90 },
  colDate:    { width: 52 },
  colShift:   { width: 26 },
  colType:    { width: 78 },
  colDetail:  { width: 90 },
  colStatus:  { width: 55 },
  footer: {
    position: 'absolute',
    bottom: 18,
    left: 28,
    right: 28,
    fontSize: 7,
    color: '#888',
    textAlign: 'center',
  },
})

export type CrosscheckViolationRow = {
  guardCode: string
  guardName: string
  detachment: string
  workDate: string
  shift: string
  violationType: string
  detail: string
  status: string
}

type Props = {
  detachmentName: string
  periodStart: string
  periodEnd: string
  violations: CrosscheckViolationRow[]
}

export function CrosscheckPdf({ detachmentName, periodStart, periodEnd, violations }: Props) {
  return (
    <Document>
      <Page size="A4" orientation="landscape" style={s.page}>
        <View style={s.header}>
          <Text style={s.brandText}>Eaglewatch Security Services</Text>
          <Text style={{ fontSize: 8, color: '#555' }}>
            Generated {formatPhtDateTime(new Date(), 'numeric')}
          </Text>
        </View>

        <Text style={s.title}>CROSSCHECK — MANHOUR BIOMETRICS STANDARDS VIOLATIONS</Text>
        <Text style={s.subtitle}>
          {detachmentName} · Period {periodStart} to {periodEnd} · {violations.length} violation{violations.length !== 1 ? 's' : ''}
        </Text>

        {/* Table header */}
        <View style={s.tableHeader}>
          <View style={s.colCode}><Text style={s.thText}>Guard Code</Text></View>
          <View style={s.colName}><Text style={s.thText}>Guard Name</Text></View>
          <View style={s.colDet}><Text style={s.thText}>Detachment</Text></View>
          <View style={s.colDate}><Text style={s.thText}>Work Date</Text></View>
          <View style={s.colShift}><Text style={s.thText}>Shift</Text></View>
          <View style={s.colType}><Text style={s.thText}>Violation Type</Text></View>
          <View style={s.colDetail}><Text style={s.thText}>Detail</Text></View>
          <View style={s.colStatus}><Text style={s.thText}>Status</Text></View>
        </View>

        {/* Table rows */}
        {violations.map((v, i) => (
          <View key={i} style={i % 2 === 0 ? s.tableRow : s.tableRowAlt}>
            <View style={s.colCode}><Text style={s.tdText}>{v.guardCode}</Text></View>
            <View style={s.colName}><Text style={s.tdText}>{v.guardName}</Text></View>
            <View style={s.colDet}><Text style={s.tdText}>{v.detachment}</Text></View>
            <View style={s.colDate}><Text style={s.tdText}>{v.workDate}</Text></View>
            <View style={s.colShift}><Text style={s.tdText}>{v.shift}</Text></View>
            <View style={s.colType}><Text style={s.tdText}>{v.violationType}</Text></View>
            <View style={s.colDetail}><Text style={s.tdText}>{v.detail}</Text></View>
            <View style={s.colStatus}><Text style={s.tdText}>{v.status}</Text></View>
          </View>
        ))}

        {violations.length === 0 && (
          <View style={{ paddingVertical: 20 }}>
            <Text style={{ fontSize: 9, textAlign: 'center', color: '#888' }}>
              No violations for this period.
            </Text>
          </View>
        )}

        <Text style={s.footer}>
          Crosscheck Report · Eaglewatch Security Services · {violations.length} row{violations.length !== 1 ? 's' : ''}
        </Text>
      </Page>
    </Document>
  )
}
