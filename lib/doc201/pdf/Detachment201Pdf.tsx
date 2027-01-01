// lib/doc201/pdf/Detachment201Pdf.tsx
//
// Letterhead chase sheet for a single detachment's 201 File compliance — the
// list a supervisor prints and physically walks the site with. Pure data-in /
// Document-out (no Supabase, no next/headers) so it's directly testable with
// renderToBuffer.
//
// ONE ROW PER GUARD (owner decision 2026-08-27). This replaced three
// route-split matrices — walk-in / clinic / licence — each a full grid of
// every guard × that route's documents. Measured on prod: the split printed
// 3,141 rows for 1,763 chase guards, so 44% of every printed row was a repeat
// of somebody already listed elsewhere on the same sheet, and the supervisor
// met the same person up to three times holding a third of the errand each
// time. Collapsed to one row per guard, 244 of 256 sites fit a single page.
//
// GRID STYLE (owner request 2026-11-09). The per-guard errand used to be one
// free-text NEEDS column ("Police — 1946d over   Barangay — 1938d over …"), which
// is hard to check down. It is now a matrix: one narrow column per SELECTED
// document (the ?types= selection, in DOC201_GRID_KEYS order — the same order
// the on-screen chase grid uses), so a supervisor runs a finger down the
// "Police" column. Still ONE row per guard; the 44% repeat problem above does
// not come back.
//
// The routes still exist — as an on-screen filter chip (see
// lib/doc201/chase-routes.ts and components/doc201/ChaseGrid.tsx) and as the
// `?types=` parameter this route still honours. What changed is that the
// PAPER stopped being organised by them.
//
// Layout mirrors lib/promotion-order/pdf/PromotionOrderSheetV1.tsx's letterhead block
// exactly (493×54 explicit-width banner — a percentage width collapses the
// Image to zero height — + the contact-email line + doubleRule).

import path from 'path'
import { Document, Page, Text, View, Image, StyleSheet, Font } from '@react-pdf/renderer'
import { DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { PAPER_WIDTH_PT, type PaperSize } from './paper'
import { pdfCellFor, type Detachment201PdfChaseRow, type Detachment201PdfCounts, type PdfCell, type PdfCellTone } from './chase-pdf-rows'

// The row model lives in ./chase-pdf-rows (pure, no react-pdf); re-exported so existing imports of this file keep working.
export {
  chaseListRowToPdfRow, pdfCellFor, dayMonthLabel,
  type Detachment201PdfNeed, type Detachment201PdfChaseRow, type Detachment201PdfCounts,
  type PdfCell, type PdfCellLine, type PdfCellTone,
} from './chase-pdf-rows'

const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'), fontWeight: 'bold' },
  ],
})

export interface Detachment201PdfData {
  detachmentName: string
  generatedOn: string
  /** Last-import date label, or null when no 201 list has been imported yet. */
  dataAsOfLabel: string | null
  /** Scope line when a ?types= filter is active (e.g. "Medical documents
   *  (APE, Chest PA)"), null for the full chase list. Rendered under the site
   *  name so a filtered printout can't pass as the full picture. */
  scopeLabel: string | null
  /** Paper the operator chose. LETTER and LEGAL share a width, so this changes
   *  the row budget per page and nothing else about the layout. */
  paper: PaperSize
  /** The SELECTED grid documents (`selection.keys`: DOC201_GRID_KEYS order, never empty) — one matrix column each. Passed down by the route
   *  rather than inferred from the rows, so a document nobody needs chasing today still gets its (blank) column and an excluded one never does. */
  docKeys: readonly Doc201GridKey[]
  counts: Detachment201PdfCounts
  rows: Detachment201PdfChaseRow[]
}

export const COLORS = {
  ink: '#0f172a',
  text: '#1e293b',
  muted: '#475569',
  faint: '#64748b',
  border: '#cbd5e1',
  borderLt: '#e2e8f0',
  rowAlt: '#f3f4f6',
  headerFill: '#f1f5f9',
  red: '#b91c1c',
  amber: '#b45309',
}

/* ─────────────────────── column arithmetic (exported) ───────────────────────
 *
 * Exported so Detachment201Pdf.test.ts asserts against the REAL numbers — a
 * test that re-declares them passes happily while the styles below walk off
 * the page. That is not hypothetical: the pre-portrait version of this test
 * asserted against LANDSCAPE's width and stayed green for a release after the
 * sheet went portrait.
 *
 * COLUMN ORDER (owner request 2026-11-12): # | Guard | document columns… | In date | Done.
 * The fixed columns are the row number, the "In date" tally and the Done tick
 * box. The document columns share what is left equally, and the name column
 * takes the remainder, so the whole row can never sum past the page; see
 * chaseGridLayout. The checks with teeth are on the DERIVED widths: a wider
 * fixed column shrinks the document columns, and nine of them must still hold
 * the cell vocabulary (see pdfCellFor) at 7pt, measured with the real Arimo
 * advance widths in the test.
 *
 * ORIENTATION (decision 2026-11-09): PORTRAIT, kept. Nine document columns (the
 * license training certificate joined 2026-12) + number + name + tally + tick fit the 552pt budget at 41pt per document column
 * and 115pt of name (it was 47 / 108 at eight; the widest cell token, "1946d over", is 36.6pt bold at 7pt, so 41 still holds it on one
 * line at full 7pt text) (the hand-written DATE column that used to take 40pt is
 * gone, owner 2026-11-11: it was always empty, and a sign-off block closes
 * each site instead; the number column took 16pt and the Done column shrank
 * 30 -> 20 once it no longer sat beside "Guard", both to their measured widths
 * plus 1pt in hand: 16 + 115 + 9 * 41 + 32 + 20 = 552). Landscape would have bought 180pt more width at the cost of a
 * quarter of the rows per page across a pack of hundreds of pages, and LEGAL
 * would then be a different WIDTH from LETTER, breaking the one-set-of-widths
 * guarantee in paper.ts. With fewer documents selected the columns widen
 * (capped at PDF_DOC_COL_MAX_W; the name column absorbs the rest).
 *
 * ROWS PER PAGE: a guard row is two lines tall (name over code, ~24pt).
 * Measured on rendered sheets (Detachment201Pdf.test.ts, "rows per page"). A
 * guard is never torn across a page break (wrap={false}) and the header row
 * repeats (fixed), so the sheet degrades to a slightly short page, never a
 * split guard. The sign-off block shares a wrap={false} View with the LAST
 * guard so it can never be left alone on a page.
 */
export const PDF_PAGE_PADDING_X = 30
/** 612pt wide, less 30pt of padding each side. LETTER and LEGAL share this
 *  width — only the page HEIGHT differs — so one set of columns serves both.
 *  See lib/doc201/pdf/paper.ts:PAPER_WIDTH_PT. */
export const PDF_USABLE_W = PAPER_WIDTH_PT - PDF_PAGE_PADDING_X * 2
/** Row number, first column: 1, 2, 3… per table (the pack restarts at 1 for every site). Right-aligned digits sized for three: "198" /
 *  "888" are 12.5pt at 7.5pt, plus PDF_NUM_PAD_RIGHT and the 0.5pt rule = 15pt, so 16pt leaves ~1pt in hand (the test measures it with the real font). */
export const PDF_NUM_COL_W = 16
/** "Spoken to" tick box, LAST column. Per GUARD, not per document (owner decision): the supervisor ticks a person off once, having
 *  covered everything on their row. It no longer sits beside "Guard", and the title-case bold 7pt "Done" header is 17.5pt of ink; with
 *  the two 0.5pt rules that is 18.5pt, so 20pt leaves 1.5pt in hand and holds the centred 9pt tick box (measured in the test). */
export const PDF_TICK_COL_W = 20
/** "In date": `5 of 8`, right-aligned (~19pt of ink at 7.5pt). The bold 7pt header ("In date", ~22.6pt) stays on ONE line. */
export const PDF_OK_COL_W = 32
/** Narrowest the guard-name column may get (it is the remainder column; its width at 9 documents is 115pt). 108pt is 102.5pt of text (less
 *  the 0.5pt rule and the paddings), which holds "Dela Cruz, Juan Miguel S." (97.4pt bold at 8pt) and other 24-25 character names on one
 *  line; a longer name wraps to a second line, which the variable row height absorbs. */
export const PDF_NAME_COL_MIN_W = 108
/** Widest a document column grows when few documents are selected. */
export const PDF_DOC_COL_MAX_W = 72
/** Left padding of the name column's header and body text (one number, so they cannot drift apart). */
export const PDF_NAME_PAD_LEFT = 4
/** Side padding of a document cell. A token must fit docW - 2 * this, and the test keeps a further 0.5pt in hand. */
export const PDF_DOC_CELL_PAD_X = 1
/** Right padding of the name column: 1pt, like a document cell's, since the next cell opens with its own rule. */
export const PDF_NAME_PAD_RIGHT = 1
/** Right padding of the row number (and of its header "#"), between the digits and the rule that follows. */
export const PDF_NUM_PAD_RIGHT = 2

/** Column widths for a sheet with `n` selected documents. The document columns are equal and as wide as the budget
 *  allows (floored to a whole point, capped at PDF_DOC_COL_MAX_W); the name column is whatever is left, so
 *  number + name + n * doc + tally + tick is always exactly PDF_USABLE_W. */
export function chaseGridLayout(n: number): { docW: number; nameW: number } {
  const count = Math.max(1, n)
  const fixed = PDF_NUM_COL_W + PDF_TICK_COL_W + PDF_OK_COL_W
  const room = PDF_USABLE_W - fixed - PDF_NAME_COL_MIN_W
  const docW = Math.min(PDF_DOC_COL_MAX_W, Math.floor(room / count))
  const nameW = PDF_USABLE_W - fixed - docW * count
  return { docW, nameW }
}

/** Thickness of the vertical column rules. A document cell's text budget (CELL_TEXT_BUDGET_PT) already deducts it. */
const RULE_W = 0.5

const styles = StyleSheet.create({
  page: { paddingTop: 36, paddingBottom: 36, paddingHorizontal: PDF_PAGE_PADDING_X, fontSize: 8, fontFamily: 'Arimo', color: COLORS.text },

  // Letterhead — see PromotionOrderPdf.tsx: explicit numeric width, a
  // percentage width collapses the Image to zero height.
  letterhead: { paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: COLORS.border },
  banner: { width: 493, height: 54, alignSelf: 'center' },
  contactEmail: { fontSize: 7.5, color: COLORS.muted, textAlign: 'center', marginTop: 4 },
  doubleRule: { marginTop: 2, borderTopWidth: 1, borderTopColor: COLORS.ink },

  // Title block: what this is, then WHICH site (large), then the scope when filtered.
  titleWrap: { marginTop: 12, marginBottom: 6, alignItems: 'center' },
  docTitle: { fontSize: 9, fontWeight: 'bold', color: COLORS.muted, textTransform: 'uppercase', letterSpacing: 0.8 },
  siteTitle: { fontSize: 16, fontWeight: 'bold', color: COLORS.ink, textAlign: 'center', marginTop: 2 },
  scopeNote: { fontSize: 8, color: COLORS.amber, textAlign: 'center', marginTop: 2 },

  // Stat boxes
  statRow: { flexDirection: 'row', marginBottom: 5 },
  statBox: { flex: 1, borderWidth: 0.75, borderColor: COLORS.border, borderRadius: 2, paddingVertical: 4, paddingHorizontal: 2, alignItems: 'center', backgroundColor: COLORS.headerFill },
  statGap: { width: 5 },
  statNum: { fontSize: 14, fontWeight: 'bold', color: COLORS.ink },
  statLabel: { fontSize: 6.5, color: COLORS.muted, textAlign: 'center', marginTop: 1 },
  statSub: { fontSize: 6, color: COLORS.faint, textAlign: 'center', marginTop: 0.5 },

  meta: { fontSize: 7.5, color: COLORS.faint, textAlign: 'center', marginBottom: 3 },
  legend: { fontSize: 7, color: COLORS.muted, textAlign: 'center', marginBottom: 8 },
  legendRed: { color: COLORS.red, fontWeight: 'bold' },
  legendAmber: { color: COLORS.amber, fontWeight: 'bold' },

  emptyNote: { fontSize: 8.5, color: COLORS.faint, marginTop: 10, marginBottom: 6 },

  // No margin below the table: react-pdf counts a container's bottom margin as part of its "presence" and moves the WHOLE table to the next page when
  // only that margin would spill over (19 guards + sign-off on LETTER printed a blank first page).
  table: {},
  // ONE header style for every column (7pt bold, Title case) and every header sits in a cell that stretches the full height of the header
  // row, its label centred vertically (a two-line "Neuro-" / "Psych" header does not push the one-line ones to the bottom). The cells carry
  // the rules and the vertical padding, like the body cells, so the column rules run unbroken.
  tableHead: { flexDirection: 'row', backgroundColor: COLORS.headerFill, borderBottomWidth: 1.5, borderBottomColor: COLORS.ink },
  thCell: { borderLeftWidth: RULE_W, borderLeftColor: COLORS.border, paddingVertical: 3, justifyContent: 'center' },
  th: { fontWeight: 'bold', fontSize: 7, color: COLORS.ink },

  // Cells carry the vertical padding (not the row) so the column rules run unbroken from one row to the next.
  tr: { flexDirection: 'row', borderBottomWidth: 0.5, borderBottomColor: COLORS.borderLt },
  trAlt: { backgroundColor: COLORS.rowAlt },
  // Every body cell opens with the column rule; the LAST column also closes the grid on the right.
  tdRule: { borderLeftWidth: RULE_W, borderLeftColor: COLORS.border },
  tdLast: { borderRightWidth: RULE_W, borderRightColor: COLORS.border },

  // A real empty box, not a glyph: Arimo has no ballot-box character, and a
  // missing glyph renders as a blank — an invisible tick column would defeat
  // the point of printing the sheet.
  tickBox: { width: 9, height: 9, borderWidth: 0.75, borderColor: COLORS.muted, marginTop: 4.5, alignSelf: 'center' },

  numCell: { fontSize: 7.5, color: COLORS.faint, textAlign: 'right', paddingRight: PDF_NUM_PAD_RIGHT },

  guardName: { fontSize: 8, fontWeight: 'bold', color: COLORS.ink },
  guardCode: { fontSize: 7, color: COLORS.faint, fontFamily: 'Courier' },
  // Arimo explicitly: it is nested inside the Courier code line.
  guardRole: { fontSize: 7, fontWeight: 'normal', color: COLORS.faint, fontFamily: 'Arimo' },

  // One document cell: up to two short centred lines (see pdfCellFor). Blank = nothing to chase (Arimo has no check-mark glyph, so a "tick"
  // would print as a silent blank anyway; an empty cell is the honest "all clear" and keeps the column quiet to scan).
  tdDoc: { paddingHorizontal: PDF_DOC_CELL_PAD_X, paddingVertical: 3.5, justifyContent: 'flex-start' },
  cellLine: { fontSize: 7, textAlign: 'center', maxLines: 1, textOverflow: 'ellipsis' },
  toneRed: { color: COLORS.red, fontWeight: 'bold' },
  toneAmber: { color: COLORS.amber, fontWeight: 'normal' },
  toneMuted: { color: COLORS.faint, fontWeight: 'normal' },

  // A full-width line under a row (documents without a column): continues the grid's side rules and closes the row.
  noteRow: { paddingLeft: PDF_NUM_COL_W + PDF_NAME_PAD_LEFT, paddingRight: 4, paddingBottom: 3.5, borderLeftWidth: RULE_W, borderLeftColor: COLORS.border, borderRightWidth: RULE_W, borderRightColor: COLORS.border, borderBottomWidth: 0.5, borderBottomColor: COLORS.borderLt },
  noteText: { fontSize: 7, color: COLORS.muted },

  okCount: { fontSize: 7.5, color: COLORS.faint, textAlign: 'right', paddingRight: 3 },

  // Sign-off: drawn rules, not an underscore run (same reason the tick box is a View: anything the supervisor is meant to write ON has to
  // be a border, not a character).
  signOff: { flexDirection: 'row', alignItems: 'flex-end', marginTop: 16, paddingHorizontal: 3 },
  signField: { flexDirection: 'row', alignItems: 'flex-end' },
  signLabel: { fontSize: 8, fontWeight: 'bold', color: COLORS.muted },
  signRule: { flex: 1, height: 12, marginLeft: 4, borderBottomWidth: 0.75, borderBottomColor: COLORS.muted },

  footer: { position: 'absolute', bottom: 18, left: PDF_PAGE_PADDING_X, right: PDF_PAGE_PADDING_X, flexDirection: 'row', justifyContent: 'space-between' },
  footerSite: { width: 400, fontSize: 7.5, color: COLORS.faint, maxLines: 1, textOverflow: 'ellipsis' },
  footerPage: { fontSize: 7.5, color: COLORS.faint, textAlign: 'right' },
})

const TONE_STYLE: Record<PdfCellTone, typeof styles.toneRed> = { red: styles.toneRed, amber: styles.toneAmber, muted: styles.toneMuted }

/** Never hyphenate a cell or header word mid-way: a word either fits the line or the cell truncates. */
const noHyphenation = (word: string): string[] => [word]

/** Column header text. A hyphenated label ("Neuro-Psych", ~44pt bold at 7pt) breaks AFTER its hyphen on purpose: left to react-pdf it
 *  hyphenates mid-word ("Neu-ro-Psych") in a narrow column. */
function headerLabel(k: Doc201GridKey): string {
  return DOC201_GRID_SHORT_LABELS[k].replace('-', '-\n')
}

/** The colour key, printed under the sheet header (and under each site's heading in the pack). */
export function ChaseLegend({ align = 'center' }: { align?: 'center' | 'left' }) {
  return (
    <Text style={[styles.legend, { textAlign: align }]}>
      <Text style={styles.legendRed}>Red</Text>
      {' = not filed or expired 1 yr+ · '}
      <Text style={styles.legendAmber}>Amber</Text>
      {' = expired under 1 yr or due within 30 days · pending = renewal under review, do not chase it · In date = by expiry · blank = nothing needed'}
    </Text>
  )
}

/** A legend line under a sheet's header: plain text with red / amber words picked out. Same look as ChaseLegend; the Hard copies pack has its own wording. */
export function LegendLine({ parts, align = 'center' }: { parts: ReadonlyArray<string | { text: string; tone: 'red' | 'amber' }>; align?: 'center' | 'left' }) {
  return (
    <Text style={[styles.legend, { textAlign: align }]}>
      {parts.map((p, i) => typeof p === 'string'
        ? p
        : <Text key={i} style={p.tone === 'red' ? styles.legendRed : styles.legendAmber}>{p.text}</Text>)}
    </Text>
  )
}

/** The title block of a single-site sheet: what this is, WHICH site (large; omitted when `siteName` is empty, as on a compiled list with no label), then the scope when filtered. */
export function SheetTitle({ title, siteName, scopeLabel }: { title: string; siteName: string; scopeLabel: string | null }) {
  return (
    <View style={styles.titleWrap}>
      <Text style={styles.docTitle}>{title}</Text>
      {siteName ? <Text style={styles.siteTitle}>{siteName}</Text> : null}
      {scopeLabel ? <Text style={styles.scopeNote}>{scopeLabel}</Text> : null}
    </View>
  )
}

/** A row of small stat boxes (number over label). The one tile layout of every 201 sheet: the compliance sheets (ChaseStats) and the Hard copies pack. */
export function StatTiles({ boxes }: { boxes: ReadonlyArray<{ n: number | string; label: string; color: string; sub?: string }> }) {
  return (
    <View style={styles.statRow}>
      {boxes.map((b, i) => (
        <View key={b.label} style={{ flexDirection: 'row', flex: 1 }}>
          {i > 0 && <View style={styles.statGap} />}
          <View style={styles.statBox}>
            <Text style={[styles.statNum, { color: b.color }]}>{b.n}</Text>
            <Text style={styles.statLabel}>{b.label}</Text>
            {b.sub && <Text style={styles.statSub}>{b.sub}</Text>}
          </View>
        </View>
      ))}
    </View>
  )
}

/** Four small stat boxes (GUARD counts, the document total in small print under three of them): what the sheet asks of the supervisor at a glance. Shared by the single sheet and each site's page in the pack. */
export function ChaseStats({ counts }: { counts: Detachment201PdfCounts }) {
  return (
    <StatTiles
      boxes={[
        { n: counts.guards, label: 'Guards to see', color: COLORS.ink },
        { n: counts.expiredGuards, label: 'Guards w/ expired', sub: `(${counts.expiredDocs} docs)`, color: counts.expiredGuards > 0 ? COLORS.red : COLORS.faint },
        { n: counts.missingGuards, label: 'Not filed', sub: `(${counts.missingDocs} docs)`, color: counts.missingGuards > 0 ? COLORS.red : COLORS.faint },
        { n: counts.expiringGuards, label: 'Expiring ≤30d', sub: `(${counts.expiringDocs} docs)`, color: counts.expiringGuards > 0 ? COLORS.amber : COLORS.faint },
      ]}
    />
  )
}

/** "Generated … · Data as of …" — one muted line. */
export function ChaseMetaLine({ generatedOn, dataAsOfLabel, align = 'center' }: { generatedOn: string; dataAsOfLabel: string | null; align?: 'center' | 'left' }) {
  return <Text style={[styles.meta, { textAlign: align }]}>{`Generated ${generatedOn}${dataAsOfLabel ? ` · ${dataAsOfLabel}` : ''}`}</Text>
}

/** Checked by / Date / Signature, closing each site. */
export function ChaseSignOff() {
  return (
    <View style={styles.signOff}>
      <View style={[styles.signField, { flex: 5 }]}>
        <Text style={styles.signLabel}>Checked by</Text>
        <View style={styles.signRule} />
      </View>
      <View style={[styles.signField, { flex: 3, marginLeft: 14 }]}>
        <Text style={styles.signLabel}>Date</Text>
        <View style={styles.signRule} />
      </View>
      <View style={[styles.signField, { flex: 5, marginLeft: 14 }]}>
        <Text style={styles.signLabel}>Signature</Text>
        <View style={styles.signRule} />
      </View>
    </View>
  )
}

/** The footer of every body page: the site name on the left (one line, clamped so a long name can never push the page number off) and
 *  "Page n of N" on the right. One component for the single sheet AND the pack's site pages, so a loose page always says whose it is.
 *  The pack's cover carries none. */
export function ChasePageFooter({ siteName }: { siteName: string }) {
  return (
    <View style={styles.footer} fixed>
      <Text style={styles.footerSite}>{siteName}</Text>
      <Text render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} style={styles.footerPage} />
    </View>
  )
}

/** One printed row of the grid: who, one cell per document column (same order as `docKeys`), the tally column's text, and an optional full-width
 *  line under the row (the Hard copies pack lists documents that have no column there). */
export interface ChaseGridRow {
  name: string
  roleTag?: string
  guardCode: string | null
  cells: readonly PdfCell[]
  tally: string
  note?: string | null
}

/** The chase list itself: a matrix with one column per selected document, one row per guard, the sign-off block after the last guard.
 *  Exported so BulkChase201Pdf renders the identical table under its own per-detachment header — a page torn out of the pack has
 *  to read exactly like that site's own printout. */
export function ChaseListTable({ rows, docKeys, signOff = true, nameHeader, wholeWordNames }: { rows: Detachment201PdfChaseRow[]; docKeys: readonly Doc201GridKey[]; signOff?: boolean; nameHeader?: string; wholeWordNames?: boolean }) {
  // Called as a function (not mounted as <ChaseGridTable>) so the element tree stays exactly the one this component always returned.
  return ChaseGridTable({
    docKeys,
    tallyHeader: 'In date',
    signOff,
    nameHeader,
    wholeWordNames,
    rows: rows.map((r) => {
      const needByKey = new Map(r.needs.map((n) => [n.key, n]))
      const pendingKeys = new Set(r.pending.map((p) => p.key))
      return {
        name: r.name, roleTag: r.roleTag, guardCode: r.guardCode,
        cells: docKeys.map((k) => pdfCellFor(needByKey.get(k), pendingKeys.has(k))),
        tally: r.okCount == null ? '—' : `${r.okCount} of ${docKeys.length}`,
      }
    }),
  })
}

/** The grid both packs print: # | Guard | one column per document | a tally column | Done. The head repeats on every page (fixed), a row is never
 *  torn across a page break, every second row is shaded, and the sign-off block rides with the LAST row. The compliance sheets and the Hard
 *  copies pack differ only in their cells and the tally column's header ("In date" / "Owed"). `nameHeader` is "Guard" except on the compiled
 *  lists, whose name cell also carries the detachment ("Guard - Detachment") and is long enough to wrap: `wholeWordNames` makes it wrap at
 *  spaces only, never "Mcd Ak- lan". The document columns cannot give the name column more width: they are already the 41pt that the cell
 *  vocabulary needs at nine documents (see CELL_TEXT_BUDGET_PT), and with fewer documents chaseGridLayout already widens the name. */
export function ChaseGridTable({ rows, docKeys, tallyHeader, signOff = true, nameHeader = 'Guard', wholeWordNames = false }: { rows: readonly ChaseGridRow[]; docKeys: readonly Doc201GridKey[]; tallyHeader: string; signOff?: boolean; nameHeader?: string; wholeWordNames?: boolean }) {
  const { docW, nameW } = chaseGridLayout(docKeys.length)
  return (
    <View style={styles.table}>
      <View style={styles.tableHead} fixed>
        {/* Header cell alignment matches its column's body cells: # and In date right, Guard left (same padding as the name text), documents
            and Done centred. "Done", not a ✓ glyph — Arimo has no U+2713 either (same reason the box below is drawn rather than typed),
            and a missing glyph prints as a silent blank. */}
        <View style={[styles.thCell, { width: PDF_NUM_COL_W }]}><Text style={[styles.th, { textAlign: 'right', paddingRight: PDF_NUM_PAD_RIGHT }]}>#</Text></View>
        <View style={[styles.thCell, { width: nameW }]}><Text style={[styles.th, { paddingLeft: PDF_NAME_PAD_LEFT }]}>{nameHeader}</Text></View>
        {docKeys.map((k) => (
          <View key={k} style={[styles.thCell, { width: docW, paddingHorizontal: PDF_DOC_CELL_PAD_X }]}>
            <Text style={[styles.th, { textAlign: 'center' }]} hyphenationCallback={noHyphenation}>{headerLabel(k)}</Text>
          </View>
        ))}
        <View style={[styles.thCell, { width: PDF_OK_COL_W }]}><Text style={[styles.th, { textAlign: 'right', paddingRight: 3 }]}>{tallyHeader}</Text></View>
        <View style={[styles.thCell, styles.tdLast, { width: PDF_TICK_COL_W }]}><Text style={[styles.th, { textAlign: 'center' }]}>Done</Text></View>
      </View>
      {rows.map((r, i) => {
        const alt = i % 2 === 1 ? styles.trAlt : {}
        const last = i === rows.length - 1
        return (
          // wrap={false}: a guard row must not be torn across a page break — half a guard's errand at the foot
          // of one page is worse than a short page. The LAST guard also holds the sign-off block, so the block can never sit alone on a page.
          <View key={`${r.name}-${i}`} wrap={false}>
            <View style={[styles.tr, alt, r.note ? { borderBottomWidth: 0 } : {}]}>
              <View style={[styles.tdRule, { width: PDF_NUM_COL_W, paddingVertical: 3.5 }]}>
                <Text style={styles.numCell}>{i + 1}</Text>
              </View>
              <View style={[styles.tdRule, { width: nameW, paddingLeft: PDF_NAME_PAD_LEFT, paddingRight: PDF_NAME_PAD_RIGHT, paddingVertical: 3.5 }]}>
                <Text style={styles.guardName} hyphenationCallback={wholeWordNames ? noHyphenation : undefined}>{r.name}</Text>
                {/* The role tag rides on the code line, not after the name: "(Supervisor)" after a long name broke mid-word
                    ("Su-pervisor") in a narrow name column; on the code line it fits on one line and the name keeps the full width. A Courier 7pt
                    code is 4.2pt a character and "  ·  Supervisor" 43.6pt, so against the 102.5pt of name text at the 108pt minimum the tag stays on
                    the line for codes up to 14 characters (12 measured in the test; real codes are shorter). */}
                {(r.guardCode || r.roleTag) && (
                  <Text style={styles.guardCode}>
                    {r.guardCode ?? ''}
                    {r.roleTag ? <Text style={styles.guardRole}>{`${r.guardCode ? '  ·  ' : ''}${r.roleTag}`}</Text> : null}
                  </Text>
                )}
              </View>
              {docKeys.map((k, ci) => {
                const cell = r.cells[ci] ?? {}
                return (
                  <View key={k} style={[styles.tdRule, styles.tdDoc, { width: docW }]}>
                    {cell.line1 && <Text style={[styles.cellLine, TONE_STYLE[cell.line1.tone]]} hyphenationCallback={noHyphenation}>{cell.line1.text}</Text>}
                    {cell.line2 && <Text style={[styles.cellLine, TONE_STYLE[cell.line2.tone]]} hyphenationCallback={noHyphenation}>{cell.line2.text}</Text>}
                  </View>
                )
              })}
              <View style={[styles.tdRule, { width: PDF_OK_COL_W, paddingVertical: 3.5 }]}>
                <Text style={styles.okCount}>{r.tally}</Text>
              </View>
              <View style={[styles.tdRule, styles.tdLast, { width: PDF_TICK_COL_W }]}>
                <View style={styles.tickBox} />
              </View>
            </View>
            {r.note ? (
              <View style={[styles.noteRow, alt]}>
                <Text style={styles.noteText}>{r.note}</Text>
              </View>
            ) : null}
            {last && signOff && <ChaseSignOff />}
          </View>
        )
      })}
    </View>
  )
}

/** Letterhead block (banner + contact line + double rule) — exported so the
 *  bulk chase pack's cover page renders the identical header. */
export function Letterhead() {
  const bannerPath = path.join(process.cwd(), 'public', 'letterhead-banner.png')
  return (
    <>
      <View style={styles.letterhead}>
        <Image src={bannerPath} style={styles.banner} />
        <Text style={styles.contactEmail}>Email: eaglewatch9002@eaglewatch.ph</Text>
      </View>
      <View style={styles.doubleRule} />
    </>
  )
}

/** Shared empty state — a clean site still gets a valid, useful sheet rather
 *  than an error, because "as of today, nothing to chase" is a real answer a
 *  supervisor may need on paper. It carries the sign-off too: the supervisor still attests they checked. */
export function ChaseListEmpty({ scoped, message }: { scoped: boolean; message?: string }) {
  const what = scoped ? 'the selected documents' : 'all 201 documents'
  const note = message ?? `Nothing to chase — every active guard here is current on ${what}.`
  return (
    <View wrap={false}>
      <Text style={styles.emptyNote}>{note}</Text>
      <ChaseSignOff />
    </View>
  )
}

export default function Detachment201Pdf({ data }: { data: Detachment201PdfData }) {
  return (
    <Document title={`201 File Compliance — ${data.detachmentName}${data.scopeLabel ? ` — ${data.scopeLabel}` : ''}`}>
      {/* PORTRAIT, for the whole document (never flipped mid-way). The grid
          fits portrait: number + name + nine document columns at 41pt
          each + tally + Done = the 552pt budget (see the column arithmetic above).
          Landscape would spend a quarter of every page's height to buy width
          the sheet no longer needs, across a pack that runs to hundreds of
          pages. BulkChase201Pdf's cover AND body stay portrait with it: a
          printed bundle that flips orientation mid-way is worse than wasted
          margin. */}
      <Page size={data.paper} style={styles.page}>
        <Letterhead />

        <SheetTitle title="201 File Compliance" siteName={data.detachmentName} scopeLabel={data.scopeLabel} />
        <ChaseStats counts={data.counts} />
        <ChaseMetaLine generatedOn={data.generatedOn} dataAsOfLabel={data.dataAsOfLabel} />
        <ChaseLegend />

        {data.rows.length === 0
          ? <ChaseListEmpty scoped={data.scopeLabel != null} />
          : <ChaseListTable rows={data.rows} docKeys={data.docKeys} />}

        <ChasePageFooter siteName={data.detachmentName} />
      </Page>
    </Document>
  )
}
