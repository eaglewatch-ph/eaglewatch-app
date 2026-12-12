// lib/accessibility/pdf/AccessibilityChasePdf.tsx
//
// Letterhead "Accessibility chase list" PDF: the guards who cannot confirm their profile today (no working login, never confirmed, or expired),
// grouped by detachment so a supervisor can be handed their own page. Pure data-in / Document-out (no Supabase) so it renders under test.
//
//   AccessibilityChasePdf      cover index (ranked detachments) + one page-run per detachment; a single detachment prints no cover
//   AccessibilityChaseListPdf  `?layout=list`: ONE continuous table, "Guard - Detachment" in the name cell
//
// Reuses the 201 chase pack's building blocks (letterhead, tiles, sign-off, footer, cover index styles) so both packs read alike; only the
// table differs: # | Guard | Code | Last confirmed | Expired | Reason | Spoken to. Reason is short (the dates have their own columns).

import { Document, Page, Text, View, StyleSheet } from '@react-pdf/renderer'
import {
  Letterhead, SheetTitle, StatTiles, ChaseMetaLine, ChaseSignOff, ChasePageFooter,
  COLORS, PDF_NUM_COL_W, PDF_NUM_PAD_RIGHT, PDF_USABLE_W, PDF_NAME_PAD_LEFT,
} from '@/lib/doc201/pdf/Detachment201Pdf'
import { bulkStyles } from '@/lib/doc201/pdf/BulkChase201Pdf'
import type { PaperSize } from '@/lib/doc201/pdf/paper'

export interface AccessibilityChasePdfData {
  generatedOn: string
  paper: PaperSize
  detachments: Array<{
    name: string
    counts: { noAccount: number; never: number; expired: number }
    /** `status` (No account / Never submitted / Expired) is for the Excel Status column; the PDF prints the reason. */
    guards: Array<{
      name: string; code: string; reason: string; status: string
      /** "Nov 3, 2026" or "—". */
      lastConfirmed: string
      /** Expired bucket only: the day the 15-day cycle ran out ("Oct 27, 2026"), else "—". */
      expiredOn: string
      /** "28 days ago" beside expiredOn; '' when there is no expired date. */
      expiredAgo: string
    }>
  }>
}

export const ACCESSIBILITY_CHASE_TITLE = 'Accessibility chase list'
export const ACCESSIBILITY_NAME_HEADER = 'Guard - Detachment'

// Column widths: # | Guard (the remainder) | Code | Last confirmed | Expired | Reason | Spoken to. The tick column is wider than the 201 pack's "Done" column because its
// header reads "Spoken to"; the guard column takes what is left so the row can never sum past the page.
const CODE_W = 66
const LAST_W = 64
const EXPIRED_W = 64
const REASON_W = 92
const TICK_W = 46
const NAME_W = PDF_USABLE_W - PDF_NUM_COL_W - CODE_W - LAST_W - EXPIRED_W - REASON_W - TICK_W
const RULE_W = 0.5

const styles = StyleSheet.create({
  tableHead: { flexDirection: 'row', backgroundColor: COLORS.headerFill, borderBottomWidth: 1.5, borderBottomColor: COLORS.ink },
  thCell: { borderLeftWidth: RULE_W, borderLeftColor: COLORS.border, paddingVertical: 3, justifyContent: 'center' },
  th: { fontWeight: 'bold', fontSize: 7, color: COLORS.ink },
  tr: { flexDirection: 'row', borderBottomWidth: 0.5, borderBottomColor: COLORS.borderLt },
  trAlt: { backgroundColor: COLORS.rowAlt },
  td: { borderLeftWidth: RULE_W, borderLeftColor: COLORS.border, paddingVertical: 3.5 },
  tdLast: { borderRightWidth: RULE_W, borderRightColor: COLORS.border },
  numCell: { fontSize: 7.5, color: COLORS.faint, textAlign: 'right', paddingRight: PDF_NUM_PAD_RIGHT },
  guardName: { fontSize: 8, fontWeight: 'bold', color: COLORS.ink },
  code: { fontSize: 7, color: COLORS.faint, fontFamily: 'Courier' },
  reason: { fontSize: 7.5, color: COLORS.text },
  date: { fontSize: 7.5, color: COLORS.text },
  dateAgo: { fontSize: 6.5, color: COLORS.faint },
  tickBox: { width: 9, height: 9, borderWidth: 0.75, borderColor: COLORS.muted, marginTop: 0.5, alignSelf: 'center' },
})

const noHyphenation = (word: string): string[] => [word]

interface TableRow { name: string; code: string; reason: string; lastConfirmed: string; expiredOn: string; expiredAgo: string }

/** # | Guard | Code | Last confirmed | Expired | Reason | Spoken to. The head repeats on every page, a row is never torn across a page break, and the sign-off block rides
 *  with the LAST row so it can never sit alone on a page (same rules as the 201 chase table). */
function ChaseTable({ rows, nameHeader = 'Guard' }: { rows: TableRow[]; nameHeader?: string }) {
  return (
    <View>
      <View style={styles.tableHead} fixed>
        <View style={[styles.thCell, { width: PDF_NUM_COL_W }]}><Text style={[styles.th, { textAlign: 'right', paddingRight: PDF_NUM_PAD_RIGHT }]}>#</Text></View>
        <View style={[styles.thCell, { width: NAME_W }]}><Text style={[styles.th, { paddingLeft: PDF_NAME_PAD_LEFT }]}>{nameHeader}</Text></View>
        <View style={[styles.thCell, { width: CODE_W }]}><Text style={[styles.th, { paddingLeft: 3 }]}>Code</Text></View>
        <View style={[styles.thCell, { width: LAST_W }]}><Text style={[styles.th, { paddingLeft: 3 }]}>Last confirmed</Text></View>
        <View style={[styles.thCell, { width: EXPIRED_W }]}><Text style={[styles.th, { paddingLeft: 3 }]}>Expired</Text></View>
        <View style={[styles.thCell, { width: REASON_W }]}><Text style={[styles.th, { paddingLeft: 3 }]}>Reason</Text></View>
        <View style={[styles.thCell, styles.tdLast, { width: TICK_W }]}><Text style={[styles.th, { textAlign: 'center' }]}>Spoken to</Text></View>
      </View>
      {rows.map((r, i) => (
        <View key={`${r.name}-${i}`} wrap={false}>
          <View style={[styles.tr, i % 2 === 1 ? styles.trAlt : {}]}>
            <View style={[styles.td, { width: PDF_NUM_COL_W }]}><Text style={styles.numCell}>{i + 1}</Text></View>
            <View style={[styles.td, { width: NAME_W, paddingLeft: PDF_NAME_PAD_LEFT, paddingRight: 1 }]}>
              <Text style={styles.guardName} hyphenationCallback={noHyphenation}>{r.name}</Text>
            </View>
            <View style={[styles.td, { width: CODE_W, paddingLeft: 3 }]}><Text style={styles.code}>{r.code}</Text></View>
            <View style={[styles.td, { width: LAST_W, paddingLeft: 3, paddingRight: 2 }]}><Text style={styles.date}>{r.lastConfirmed}</Text></View>
            <View style={[styles.td, { width: EXPIRED_W, paddingLeft: 3, paddingRight: 2 }]}>
              <Text style={styles.date}>{r.expiredOn}</Text>
              {r.expiredAgo !== '' && <Text style={styles.dateAgo}>{r.expiredAgo}</Text>}
            </View>
            <View style={[styles.td, { width: REASON_W, paddingLeft: 3, paddingRight: 2 }]}><Text style={styles.reason}>{r.reason}</Text></View>
            <View style={[styles.td, styles.tdLast, { width: TICK_W, paddingVertical: 4 }]}><View style={styles.tickBox} /></View>
          </View>
          {i === rows.length - 1 && <ChaseSignOff />}
        </View>
      ))}
    </View>
  )
}

function totalsOf(data: AccessibilityChasePdfData) {
  return data.detachments.reduce(
    (t, d) => ({ noAccount: t.noAccount + d.counts.noAccount, never: t.never + d.counts.never, expired: t.expired + d.counts.expired, guards: t.guards + d.guards.length }),
    { noAccount: 0, never: 0, expired: 0, guards: 0 },
  )
}

const tone = (n: number, color: string) => (n > 0 ? color : COLORS.faint)

function CountTiles({ c }: { c: { noAccount: number; never: number; expired: number } }) {
  return (
    <StatTiles
      boxes={[
        { n: c.noAccount, label: 'No account', color: tone(c.noAccount, COLORS.red) },
        { n: c.never, label: 'Never submitted', color: tone(c.never, COLORS.red) },
        { n: c.expired, label: 'Expired', color: tone(c.expired, COLORS.amber) },
      ]}
    />
  )
}

export default function AccessibilityChasePdf({ data }: { data: AccessibilityChasePdfData }) {
  const totals = totalsOf(data)
  const single = data.detachments.length === 1
  return (
    <Document title={ACCESSIBILITY_CHASE_TITLE}>
      {!single && (
        <Page size={data.paper} style={bulkStyles.page}>
          <Letterhead />
          <SheetTitle title={ACCESSIBILITY_CHASE_TITLE} siteName="" scopeLabel={null} />
          <CountTiles c={totals} />
          <ChaseMetaLine generatedOn={data.generatedOn} dataAsOfLabel={null} />
          <Text style={bulkStyles.subtitle}>{`${data.detachments.length} detachments · ${totals.guards} roster staff to chase`}</Text>
          <View style={bulkStyles.idxHead} fixed>
            <Text style={[bulkStyles.idxRank, bulkStyles.idxTh]}>#</Text>
            <Text style={[bulkStyles.idxName, bulkStyles.idxTh]}>Detachment</Text>
            <Text style={[bulkStyles.idxNum, bulkStyles.idxTh]}>No account</Text>
            <Text style={[bulkStyles.idxNum, bulkStyles.idxTh]}>Never submitted</Text>
            <Text style={[bulkStyles.idxNum, bulkStyles.idxTh]}>Expired</Text>
            <Text style={[bulkStyles.idxNum, bulkStyles.idxTh]}>Staff</Text>
          </View>
          {data.detachments.map((d, i) => (
            <View key={`${d.name}-${i}`} style={bulkStyles.idxRow} wrap={false}>
              <Text style={bulkStyles.idxRank}>{i + 1}</Text>
              <Text style={bulkStyles.idxName}>{d.name}</Text>
              <Text style={[bulkStyles.idxNum, { color: COLORS.red }]}>{d.counts.noAccount}</Text>
              <Text style={[bulkStyles.idxNum, { color: COLORS.red }]}>{d.counts.never}</Text>
              <Text style={[bulkStyles.idxNum, { color: COLORS.amber }]}>{d.counts.expired}</Text>
              <Text style={bulkStyles.idxNum}>{d.guards.length}</Text>
            </View>
          ))}
          {/* No footer on the cover: it is the pack's front sheet, not a detachment's page. */}
        </Page>
      )}
      {data.detachments.map((d, i) => (
        <Page key={`${d.name}-${i}`} size={data.paper} style={bulkStyles.page}>
          {single ? (
            <>
              <Letterhead />
              <SheetTitle title={ACCESSIBILITY_CHASE_TITLE} siteName={d.name} scopeLabel={null} />
              <ChaseMetaLine generatedOn={data.generatedOn} dataAsOfLabel={null} />
            </>
          ) : (
            <Text style={bulkStyles.detHead}>{i + 1}. {d.name}</Text>
          )}
          <CountTiles c={d.counts} />
          <ChaseTable rows={d.guards} />
          <ChasePageFooter siteName={d.name} />
        </Page>
      ))}
    </Document>
  )
}

/** `?layout=list`: every guard of every chosen detachment in ONE table, the name cell reading "Guard - Detachment". */
export function AccessibilityChaseListPdf({ data }: { data: AccessibilityChasePdfData }) {
  const totals = totalsOf(data)
  const rows = data.detachments.flatMap((d) => d.guards.map((g) => ({ ...g, name: `${g.name} - ${d.name}` })))
  return (
    <Document title={ACCESSIBILITY_CHASE_TITLE}>
      <Page size={data.paper} style={bulkStyles.page}>
        <Letterhead />
        <SheetTitle title={ACCESSIBILITY_CHASE_TITLE} siteName="" scopeLabel={null} />
        <CountTiles c={totals} />
        <ChaseMetaLine generatedOn={data.generatedOn} dataAsOfLabel={null} />
        <ChaseTable rows={rows} nameHeader={ACCESSIBILITY_NAME_HEADER} />
        <ChasePageFooter siteName={ACCESSIBILITY_CHASE_TITLE} />
      </Page>
    </Document>
  )
}
