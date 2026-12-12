// @react-pdf/renderer Document for the Duty Detail Order. Mirrors the HTML
// <DdoPage> (components/ddo/DdoPage.tsx) section-for-section so the downloaded
// PDF visually agrees with the on-screen combined print. Keep in lock-step.
//
// Images are pre-resolved to white-flattened JPEG data URLs by the server-only
// renderDdoPdf orchestrator (lib/ddo/pdf/render.tsx) and passed in `images`: the
// fixed banner under BANNER_REF, each signature under signatureKey(slot, ref)
// (signatures come from the private bucket via lib/signatures/resolve.ts).

import { Document, Page, Text, View, Image, StyleSheet, Font } from '@react-pdf/renderer'
import path from 'path'
import {
  DDO_REFERENCE, DDO_PURPOSE, DDO_SPECIFIC_INSTRUCTIONS, DDO_REMARKS_QUOTE, DDO_CLOSING,
} from '@/lib/ddo/constants'
import type { DdoPrintGroup } from '@/lib/ddo/print-groups'
import type { DdoPageData, DdoSignatories } from '@/lib/ddo/types'
import {
  DDO_SIGNATORY_FIELD_SLOTS, lookupSignatureImage, type DdoSignatoryField,
} from '@/lib/signatures/slots'

// Arimo (Apache-2.0, metric-compatible with Arial/Helvetica) — matches the
// HTML's Arial stack and carries glyphs Helvetica lacks. Read from public/ at
// runtime (the proven Vercel-serverless path the logo/banner use).
const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'), fontWeight: 'bold' },
  ],
})

/** The fixed letterhead image (same `/ddo/banner.png` the HTML uses). */
export const BANNER_REF = '/ddo/banner.png'

// A4 portrait = 595.28 × 841.89pt. Page padding 28 (≈10mm) each side →
// inner content width ≈ 539pt. The 9 roster columns sum to 539 (proof below).
const CONTENT_W = 539
const COL = {
  no: 22, name: 119, desig: 72, place: 72, shift: 44,
  kind: 40, makeCal: 56, serial: 64, validity: 50,
} // 22+119+72+72+44+40+56+64+50 = 539  ✓ (== CONTENT_W)

const COLORS = { ink: '#111111', text: '#1a1a1a', sub: '#333333', faint: '#555555', line: '#111111' }

const styles = StyleSheet.create({
  page: { paddingVertical: 26, paddingHorizontal: 28, fontSize: 8.5, fontFamily: 'Arimo', color: COLORS.text },

  banner: { width: CONTENT_W, height: 59, alignSelf: 'center' }, // 539 × (306/2804) ≈ 58.8
  email: { textAlign: 'center', fontSize: 8, color: COLORS.sub, marginTop: 1, marginBottom: 2 },
  title: { textAlign: 'center', fontSize: 13, fontWeight: 'bold', letterSpacing: 0.5, marginTop: 6 },

  noRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 6, fontSize: 10 },
  noRowText: { fontWeight: 'bold' },

  sec: { marginTop: 6, lineHeight: 1.3 },
  lbl: { fontWeight: 'bold' },

  table: { marginTop: 6, borderWidth: 1, borderColor: COLORS.line, borderBottomWidth: 0 },
  thRow: { flexDirection: 'row' },
  th: { borderRightWidth: 1, borderBottomWidth: 1, borderColor: COLORS.line, paddingVertical: 2, paddingHorizontal: 2, fontSize: 7.5, fontWeight: 'bold', textAlign: 'center' },
  thGroup: { borderRightWidth: 1, borderBottomWidth: 1, borderColor: COLORS.line, paddingVertical: 2, fontSize: 7.5, fontWeight: 'bold', textAlign: 'center' },
  thSub: { borderRightWidth: 1, borderBottomWidth: 1, borderColor: COLORS.line, paddingVertical: 2, paddingHorizontal: 1, fontSize: 7, fontWeight: 'bold', textAlign: 'center' },
  tr: { flexDirection: 'row' },
  td: { borderRightWidth: 1, borderBottomWidth: 1, borderColor: COLORS.line, paddingVertical: 2, paddingHorizontal: 2, fontSize: 7.5, textAlign: 'center' },
  tdLeft: { textAlign: 'left' },
  emptyRow: { borderRightWidth: 1, borderBottomWidth: 1, borderColor: COLORS.line, paddingVertical: 3, paddingHorizontal: 3, fontSize: 8, fontStyle: 'italic', color: COLORS.faint, width: CONTENT_W },

  instr: { marginTop: 8, fontSize: 8 },
  instrLine: { marginTop: 3, lineHeight: 1.3 },
  remark: { marginTop: 8, fontSize: 8, fontWeight: 'bold', textAlign: 'center' },

  signGrid: { marginTop: 20, flexDirection: 'row', flexWrap: 'wrap' },
  signCell: { width: '50%', paddingHorizontal: 14, marginBottom: 18, alignItems: 'center' },
  sigWrap: { height: 36, justifyContent: 'flex-end', alignItems: 'center' },
  sigImg: { height: 30 },        // fixed height, auto width (% width collapses)
  sigImgLg: { height: 38 },      // ops manager scans small → render larger
  sigName: { fontWeight: 'bold', borderTopWidth: 1, borderTopColor: COLORS.line, paddingTop: 2, marginTop: 2, textAlign: 'center', width: '100%' },
  sigTitle: { fontSize: 8, color: COLORS.sub, textAlign: 'center' },
  sigSopn: { fontSize: 7, color: COLORS.faint, textAlign: 'center' },

  pageFoot: { marginTop: 12, textAlign: 'right', fontSize: 8, color: COLORS.faint },

  voidStamp: {
    position: 'absolute', top: '42%', left: '12%', right: '12%', textAlign: 'center',
    fontSize: 58, fontWeight: 'bold', color: '#dc2626', opacity: 0.16, transform: 'rotate(-26deg)',
  },
})

function Sign({ name, title, src, large = false }: { name: string; title: string; src: string | null; large?: boolean }) {
  return (
    <View style={styles.signCell}>
      <View style={styles.sigWrap}>
        {src ? <Image src={src} style={large ? styles.sigImgLg : styles.sigImg} /> : null}
      </View>
      <Text style={styles.sigName}>{name}</Text>
      <Text style={styles.sigTitle}>{title}</Text>
      <Text style={styles.sigSopn}>(Signature Over Printed Name)</Text>
    </View>
  )
}

function DdoSheet({
  data, images, voidLabel, startNumber, pageNumber, pageCount,
}: {
  data: DdoPageData
  images: Record<string, string>
  voidLabel: string | null
  startNumber: number
  pageNumber: number
  pageCount: number
}) {
  const s: DdoSignatories = data.signatories
  const banner = images[BANNER_REF]
  const sig = (ref: string, field: DdoSignatoryField) =>
    lookupSignatureImage(images, DDO_SIGNATORY_FIELD_SLOTS[field], ref)
  const placeUpper = (data.place ?? '').toUpperCase()
  return (
    <Page size="A4" style={styles.page} wrap>
      {voidLabel ? <Text style={styles.voidStamp} fixed>{voidLabel}</Text> : null}
      {banner ? <Image src={banner} style={styles.banner} /> : null}
      {data.agencyEmail ? <Text style={styles.email}>Email: {data.agencyEmail}</Text> : null}

      <Text style={styles.title}>DUTY DETAIL ORDER</Text>
      <View style={styles.noRow}>
        <Text style={styles.noRowText}><Text style={styles.lbl}>Duty Order No.</Text> {data.ddoNo}</Text>
        <Text style={styles.noRowText}><Text style={styles.lbl}>Date:</Text> {data.dateLong}</Text>
      </View>

      <Text style={styles.sec}><Text style={styles.lbl}>1. Reference: </Text>{DDO_REFERENCE}</Text>
      <Text style={styles.sec}><Text style={styles.lbl}>2. Purpose of Detail: </Text>{DDO_PURPOSE}</Text>
      <Text style={styles.sec}><Text style={styles.lbl}>3. Duration / Inclusive Dates of Detail: </Text>{data.durationLabel}.</Text>
      <Text style={styles.sec}>
        <Text style={styles.lbl}>4. </Text>The following security personnel is/are hereby assigned to render post
        security service duties in place/s indicated and are hereby issued agency/company/government owned firearms:
      </Text>

      {/* 9-column roster table */}
      <View style={styles.table}>
        <View style={styles.thRow}>
          <Text style={[styles.th, { width: COL.no }]}>No.</Text>
          <Text style={[styles.th, { width: COL.name }]}>Guard&rsquo;s Name</Text>
          <Text style={[styles.th, { width: COL.desig }]}>Designation</Text>
          <Text style={[styles.th, { width: COL.place }]}>Place of Guard&rsquo;s Duty</Text>
          <Text style={[styles.th, { width: COL.shift }]}>Time of Shift</Text>
          <Text style={[styles.thGroup, { width: COL.kind + COL.makeCal + COL.serial + COL.validity, borderRightWidth: 0 }]}>Firearms Information</Text>
        </View>
        <View style={styles.thRow}>
          <Text style={[styles.thSub, { width: COL.no, borderColor: '#ffffff00' }]}> </Text>
          <Text style={[styles.thSub, { width: COL.name, borderColor: '#ffffff00' }]}> </Text>
          <Text style={[styles.thSub, { width: COL.desig, borderColor: '#ffffff00' }]}> </Text>
          <Text style={[styles.thSub, { width: COL.place, borderColor: '#ffffff00' }]}> </Text>
          <Text style={[styles.thSub, { width: COL.shift, borderColor: '#ffffff00' }]}> </Text>
          <Text style={[styles.thSub, { width: COL.kind }]}>Kind</Text>
          <Text style={[styles.thSub, { width: COL.makeCal }]}>Make/Cal</Text>
          <Text style={[styles.thSub, { width: COL.serial }]}>FAs Serial #</Text>
          <Text style={[styles.thSub, { width: COL.validity, borderRightWidth: 0 }]}>FAs Lic. Validity</Text>
        </View>
        {data.rows.length === 0 ? (
          <View style={styles.tr}><Text style={styles.emptyRow}>No posted personnel.</Text></View>
        ) : (
          data.rows.map((row, i) => (
            <View key={i} style={styles.tr} wrap={false}>
              <Text style={[styles.td, { width: COL.no }]}>{startNumber + i}</Text>
              <Text style={[styles.td, styles.tdLeft, { width: COL.name }]}>{row.name}</Text>
              <Text style={[styles.td, { width: COL.desig }]}>{row.designation}</Text>
              <Text style={[styles.td, { width: COL.place }]}>{placeUpper}</Text>
              <Text style={[styles.td, { width: COL.shift }]}>{data.shiftLabel}</Text>
              <Text style={[styles.td, { width: COL.kind }]}>{row.firearm.kind}</Text>
              <Text style={[styles.td, { width: COL.makeCal }]}>{row.firearm.makeCal}</Text>
              <Text style={[styles.td, { width: COL.serial }]}>{row.firearm.serial}</Text>
              <Text style={[styles.td, { width: COL.validity, borderRightWidth: 0 }]}>{row.firearm.validity}</Text>
            </View>
          ))
        )}
      </View>

      {/* 5. Specific instructions */}
      <View style={styles.instr}>
        <Text><Text style={styles.lbl}>5. Specific Instructions:</Text></Text>
        {DDO_SPECIFIC_INSTRUCTIONS.map((line, i) => <Text key={i} style={styles.instrLine}>{line}</Text>)}
        <Text style={styles.remark}>&ldquo;{DDO_REMARKS_QUOTE}&rdquo;</Text>
      </View>

      <Text style={styles.sec}><Text style={styles.lbl}>6. </Text>{DDO_CLOSING}</Text>

      {/* Signatories — 2×2 grid (additional two are render-time toggleable) */}
      <View style={styles.signGrid}>
        <Sign name={s.presidentName} title={s.presidentTitle} src={sig(s.presidentSignatureUrl, 'presidentSignatureUrl')} />
        <Sign name={s.opsManagerName} title={s.opsManagerTitle} src={sig(s.opsManagerSignatureUrl, 'opsManagerSignatureUrl')} large />
        {data.showCustodian !== false ? (
          <Sign name={s.custodianName} title={s.custodianTitle} src={sig(s.custodianSignatureUrl, 'custodianSignatureUrl')} />
        ) : null}
        {data.showAdminOfficer !== false ? (
          <Sign name={s.adminOfficerName} title={s.adminOfficerTitle} src={sig(s.adminOfficerSignatureUrl, 'adminOfficerSignatureUrl')} />
        ) : null}
      </View>

      <Text style={styles.pageFoot}>Page {pageNumber} of {pageCount}</Text>
    </Page>
  )
}

export default function DdoPdf({ groups, images }: { groups: DdoPrintGroup[]; images: Record<string, string> }) {
  return (
    <Document>
      {groups.flatMap((g, gi) => {
        // Roster serials restart per DDO; "Page X of Y" is per DDO (mirrors
        // CombinedDdoPrintView).
        let acc = 0
        const starts = g.pages.map((p) => { const start = acc + 1; acc += p.rows.length; return start })
        return g.pages.map((p, i) => (
          <DdoSheet
            key={`${gi}-${i}`}
            data={p}
            images={images}
            voidLabel={g.voidLabel}
            startNumber={starts[i]}
            pageNumber={i + 1}
            pageCount={g.pages.length}
          />
        ))
      })}
    </Document>
  )
}
