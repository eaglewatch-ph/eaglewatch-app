import { StyleSheet } from '@react-pdf/renderer'

export const s = StyleSheet.create({
  page: { paddingHorizontal: 18, paddingVertical: 16, fontFamily: 'Helvetica', fontSize: 7, color: '#000' },
  letterhead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end',
              borderBottomWidth: 1.5, borderColor: '#0b2545', paddingBottom: 4, marginBottom: 5 },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  logo: { width: 30, height: 30 },
  brandName: { fontSize: 11, fontFamily: 'Helvetica-Bold', color: '#0b2545', letterSpacing: 0.3 },
  brandTagline: { fontSize: 6.5, color: '#475569', marginTop: 1 },
  titleRight: { alignItems: 'flex-end' },
  title: { fontSize: 12, fontFamily: 'Helvetica-Bold', letterSpacing: 0.5, color: '#0b2545' },
  rev: { fontSize: 6, color: '#555', marginTop: 1 },
  meta: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, fontSize: 7.5, marginBottom: 4 },
  metaLabel: { fontFamily: 'Helvetica-Bold' },
  headRow: { flexDirection: 'row', backgroundColor: '#f2f2f2', borderBottomWidth: 0.75, borderColor: '#000' },
  row: { flexDirection: 'row', borderBottomWidth: 0.5, borderColor: '#000' },
  cell: { borderRightWidth: 0.5, borderColor: '#000', paddingVertical: 1.5, paddingHorizontal: 1, textAlign: 'center' },
  cellName: { borderRightWidth: 0.5, borderColor: '#000', paddingVertical: 1.5, paddingHorizontal: 2, textAlign: 'left' },
  headCell: { fontFamily: 'Helvetica-Bold', fontSize: 6.5 },
  sectionHead: { borderBottomWidth: 0.5, borderColor: '#000', paddingVertical: 2, paddingHorizontal: 2, fontFamily: 'Helvetica-Bold', color: '#0b2545' },
  subtotal: { flexDirection: 'row', borderBottomWidth: 0.75, borderColor: '#000', backgroundColor: '#f7f7f7', fontFamily: 'Helvetica-Bold' },
  dayoff: { backgroundColor: '#cccccc', fontFamily: 'Helvetica-Bold' },
  totals: { flexDirection: 'row', borderTopWidth: 1, borderColor: '#000', backgroundColor: '#ececec', fontFamily: 'Helvetica-Bold' },
  sigFooter: { flexDirection: 'row', marginTop: 8, borderWidth: 0.5, borderColor: '#000' },
  sigCell: { flex: 1, borderRightWidth: 0.5, borderColor: '#000', padding: 4 },
  sigRole: { fontFamily: 'Helvetica-Bold', fontSize: 7 },
  sigLine: { borderBottomWidth: 0.5, borderColor: '#000', minHeight: 16, marginTop: 10 },
  sigCaption: { fontSize: 6, color: '#333' },
  preview: { position: 'absolute', top: 40, left: 0, right: 0, textAlign: 'center', color: '#d11', fontSize: 28, opacity: 0.25, fontFamily: 'Helvetica-Bold' },
})

// Fixed column widths (percent). Date columns share the remaining width.
export const COL = { no: 3, dayoff: 6, code: 7, last: 11, first: 11, mi: 4, shift: 5, reg: 6, ot: 5, total: 6, sig: 9 }
export const FIXED_PCT = Object.values(COL).reduce((a, b) => a + b, 0)
