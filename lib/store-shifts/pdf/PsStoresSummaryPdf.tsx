// lib/store-shifts/pdf/PsStoresSummaryPdf.tsx
// Branded Stores-summary PDF for the Planet Sports "Store shifts" tab.
// Rendered server-side by the nodejs route handler at:
//   app/dashboard/reports/securityassistant/planet-sports/store-shifts/pdf/route.tsx
//
// PS is day-only and fallback-basis (window OR IDOF), so unlike the McDonald's
// sibling this renders a Brand × Area matrix (not an hours × shift matrix) and
// IDOF-authorized store rows (not window hours).
//
// SERVER-ONLY — uses @react-pdf/renderer + the shared styles module. Never
// import this file (or lib/dashboard/export/pdf/styles) from a 'use client'
// component — the toolbar links to the route instead.

import path from 'path'
import { Document, Page, View, Text, StyleSheet, Font } from '@react-pdf/renderer'
import { pdfStyles, PDF_COLORS, Letterhead } from '@/lib/dashboard/export/pdf/styles'
import type { PsStoresPdfData } from '@/lib/store-shifts/pdf/build-ps'
import { AUTH_LABELS } from '@/lib/store-shifts/auth-labels'
import { authDateLabel } from '@/lib/store-shifts/auth-view'
import { deltaText } from '@/lib/store-shifts/delta-cell'

// See the matching note in lib/mcdo-stores/pdf/StoresSummaryPdf.tsx: the
// shared kit's built-in Helvetica is WinAnsi-only, so the Δ header and the
// data-quality details (which read "IDOF 10h ≠ dominant 12h") need a real
// font. PS is the client that actually produces those ≠ details — it is the
// only one with the fallback basis that raises nonstandard_hours.
const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'), fontWeight: 'bold' },
  ],
})

// Local styles for elements the shared kit doesn't provide (section headings,
// the repeating page footer). Sizing / color follow the kit's existing scale
// (11pt navy bold heading, 7pt faint footer) so the doc reads as one system
// with the rest of lib/dashboard/export/pdf.
const s = StyleSheet.create({
  heading: {
    fontSize: 11,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.navy,
    marginTop: 14,
    marginBottom: 6,
  },
  /** Small explanatory notes (temporary IDOFs left out, closed-since stores, the reconciliation's weekly basis).
   *  Arimo: temporaryNote() carries a U+2212 minus, outside the built-in Helvetica's WinAnsi. */
  authNote: {
    fontSize: 7.5,
    color: PDF_COLORS.muted,
    fontFamily: 'Arimo',
    marginTop: 3,
    marginBottom: 2,
  },
  dqItem: {
    fontSize: 8,
    color: PDF_COLORS.ink,
    paddingVertical: 2,
    fontFamily: 'Arimo', // details carry ≠ — see the Font.register note above
  },
  // Matches the McDo sibling's filterNote style exactly (StoresSummaryPdf.tsx)
  // so a filtered PDF export reads as one system across both clients.
  filterNote: {
    fontSize: 8,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.muted,
    backgroundColor: PDF_COLORS.headerFill,
    borderRadius: 2,
    paddingVertical: 4,
    paddingHorizontal: 6,
    marginBottom: 6,
  },
  /** For a header cell whose label is outside Latin-1 (Δ). Spread AFTER
   *  pdfStyles.th, which pins Helvetica-Bold. */
  thUnicode: { fontFamily: 'Arimo', fontWeight: 'bold' },
  matrixFooterRow: {
    flexDirection: 'row',
    paddingVertical: 4,
    paddingHorizontal: 4,
    borderTopWidth: 1.5,
    borderTopColor: PDF_COLORS.navy,
    backgroundColor: PDF_COLORS.headerFill,
  },
  pageFooter: {
    position: 'absolute',
    bottom: 16,
    left: 28,
    right: 28,
    flexDirection: 'row',
    justifyContent: 'space-between',
    fontSize: 7,
    color: PDF_COLORS.faint,
    borderTopWidth: 0.5,
    borderTopColor: PDF_COLORS.borderLt,
    paddingTop: 4,
  },
})

// ── Column widths (proportional, sum = 100 per table) ──────────────────────
// Matrix widths are computed at render time since the area count is dynamic
// (PS has 2-4 areas); the fixed columns (brand/total/sites) share the rest.
// The off-today Sites header ("Sites on Sep 1, 2026") is long and wraps to two lines, so Sites gets the width and a left
// gutter keeps it clear of the Total header beside it. Five areas (4 + Other) still get 10% each.
const MATRIX_FIXED = { brand: 22, total: 11, sites: 17 } // % — remainder split across areas
const SITES_GUTTER = 8 // pt of left padding on the Sites column (header + body)
// Scheduled / Authorized headers are the long shared labels (auth-labels.ts) and wrap onto two lines, so they get the width.
const MH_COL = { region: '22%', scheduled: '28%', authorized: '32%', delta: '18%' }
const REL_COL = { region: '50%', total: '50%' }
// Brand and Area carry the long real values ("Abercrombie & Fitch", "Mindanao") and must stay on one line, so they get the width.
// `authorized` carries the long shared headcount label ("Authorized (permanent IDOF) (today)"), which wraps to two lines, and its
// figure is right-aligned, so it needs less than it looks. The store column holds a two-line name ("PS Store 172 Building A Level / 3"); narrower
// than ~23% the renderer hyphenates mid-word. Widths sum to 100 (pinned by the test).
// BASIS_GUTTER separates the right-aligned authorized figure from the left-aligned basis text beside it.
export const STORE_COL = { store: '23%', brand: '15%', region: '9%', city: '11%', authorized: '21%', basis: '8%', relievers: '6%', coverage: '7%' }
const BASIS_GUTTER = 8 // pt of left padding on the Basis column (header + body)
const STORE_GUTTER = 6 // pt of right padding on the Store column, so a long wrapped name never touches the Brand text
// Store, Brand and Area values wrap at spaces only: react-pdf's default hyphenator would split a longer name mid-word
// ("Lev-el") — and the Store gutter above is what pushes a long name's last word onto the next line.
const noHyphens = (word: string) => [word]

function SectionHeading({ children }: { children: string }) {
  return <Text style={s.heading}>{children}</Text>
}

export function PsStoresSummaryPdf({ data, generatedAt }: { data: PsStoresPdfData; generatedAt: string }) {
  const meta = [
    { label: 'Generated', value: generatedAt },
    { label: 'Roster as of', value: data.refDate },
    // The KPI strip + store list are the roster of the day above; the Brand × Area matrix, the Authorized man-hours
    // column and relievers are the IDOF ledger on this date.
    { label: 'Authorized as of', value: data.authIsToday ? `${data.authAsOf} (today)` : data.authAsOf },
  ]

  const areaWidthPct = (100 - MATRIX_FIXED.brand - MATRIX_FIXED.total - MATRIX_FIXED.sites) / Math.max(1, data.matrixAreas.length)
  const areaWidth = `${areaWidthPct}%`

  return (
    <Document>
      <Page size="A4" style={pdfStyles.page}>
        <Letterhead title="Planet Sports Stores — Shift Count" meta={meta} />
        {data.closedNote && <Text style={s.authNote}>{data.closedNote}</Text>}

        {/* KPI strip */}
        <View style={pdfStyles.metaRow}>
          <View style={pdfStyles.metaCol}>
            <Text style={pdfStyles.metaLabel}>{data.authIsToday ? 'Authorized posts:' : 'Authorized posts (today):'}</Text>
            <Text style={pdfStyles.metaValue}>{data.totals.posts}</Text>
          </View>
          <View style={pdfStyles.metaCol}>
            <Text style={pdfStyles.metaLabel}>{data.authIsToday ? 'Stores with a post:' : 'Stores with a post (today):'}</Text>
            <Text style={pdfStyles.metaValue}>{`${data.totals.stores} of ${data.totals.storesListed}`}</Text>
          </View>
          <View style={pdfStyles.metaCol}>
            <Text style={pdfStyles.metaLabel}>{data.authIsToday ? 'Man-hrs/day (IDOF):' : 'Man-hrs/day (IDOF, today):'}</Text>
            <Text style={pdfStyles.metaValue}>{data.totals.authManHours}</Text>
          </View>
          <View style={pdfStyles.metaCol}>
            <Text style={pdfStyles.metaLabel}>{data.authIsToday ? 'Net relievers:' : 'Net relievers (today):'}</Text>
            <Text style={pdfStyles.metaValue}>{data.totals.relievers}</Text>
          </View>
          <View style={pdfStyles.metaCol}>
            <Text style={pdfStyles.metaLabel}>{data.authIsToday ? 'Vacancies:' : 'Vacancies (today):'}</Text>
            <Text style={pdfStyles.metaValue}>{data.totals.vacancies}</Text>
          </View>
        </View>

        {/* Brand × Area matrix */}
        <SectionHeading>Brand × Area</SectionHeading>
        <View style={pdfStyles.table}>
          <View style={pdfStyles.tableHeaderRow}>
            <Text style={[pdfStyles.th, { width: `${MATRIX_FIXED.brand}%` }]}>Brand</Text>
            {data.matrixAreas.map((a) => (
              <Text key={a} style={[pdfStyles.th, { width: areaWidth, textAlign: 'right' }]}>{a}</Text>
            ))}
            <Text style={[pdfStyles.th, { width: `${MATRIX_FIXED.total}%`, textAlign: 'right' }]}>Total</Text>
            <Text style={[pdfStyles.th, { width: `${MATRIX_FIXED.sites}%`, paddingLeft: SITES_GUTTER, textAlign: 'right' }]}>{data.authIsToday ? 'Sites' : `Sites on ${authDateLabel(data.authAsOf)}`}</Text>
          </View>
          {data.matrixRows.map((row, i) => (
            <View key={row.brand} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text style={[pdfStyles.td, { width: `${MATRIX_FIXED.brand}%` }]}>{row.brand}</Text>
              {row.cells.map((n, j) => (
                <Text key={j} style={[pdfStyles.td, { width: areaWidth, textAlign: 'right' }]}>{n === 0 ? '—' : n}</Text>
              ))}
              <Text style={[pdfStyles.td, { width: `${MATRIX_FIXED.total}%`, textAlign: 'right' }]}>{row.total}</Text>
              <Text style={[pdfStyles.td, { width: `${MATRIX_FIXED.sites}%`, paddingLeft: SITES_GUTTER, textAlign: 'right' }]}>{row.siteCount}</Text>
            </View>
          ))}
          <View style={s.matrixFooterRow}>
            <Text style={[pdfStyles.td, { width: `${MATRIX_FIXED.brand}%`, fontFamily: 'Helvetica-Bold' }]}>All brands</Text>
            {data.matrixFooter.cells.map((n, j) => (
              <Text key={j} style={[pdfStyles.td, { width: areaWidth, textAlign: 'right', fontFamily: 'Helvetica-Bold' }]}>{n}</Text>
            ))}
            <Text style={[pdfStyles.td, { width: `${MATRIX_FIXED.total}%`, textAlign: 'right', fontFamily: 'Helvetica-Bold' }]}>{data.matrixFooter.grandTotal}</Text>
            <Text style={[pdfStyles.td, { width: `${MATRIX_FIXED.sites}%`, paddingLeft: SITES_GUTTER, textAlign: 'right', fontFamily: 'Helvetica-Bold' }]}>{data.matrixFooter.totalSites}</Text>
          </View>
        </View>

        {/* Contracted man-hours / day (day-only) */}
        <SectionHeading>Contracted man-hours / day</SectionHeading>
        <View style={pdfStyles.table}>
          <View style={pdfStyles.tableHeaderRow}>
            <Text style={[pdfStyles.th, { width: MH_COL.region }]}>Area</Text>
            <Text style={[pdfStyles.th, { width: MH_COL.scheduled, textAlign: 'right' }]}>{AUTH_LABELS.scheduledManHours}</Text>
            <Text style={[pdfStyles.th, { width: MH_COL.authorized, textAlign: 'right' }]}>{AUTH_LABELS.authorizedManHours}</Text>
            <Text style={[pdfStyles.th, s.thUnicode, { width: MH_COL.delta, textAlign: 'right' }]}>Δ</Text>
          </View>
          {data.manHours.map((row, i) => (
            <View key={row.region} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text style={[pdfStyles.td, { width: MH_COL.region }]}>{row.region}</Text>
              <Text style={[pdfStyles.td, { width: MH_COL.scheduled, textAlign: 'right' }]}>{row.scheduled}</Text>
              <Text style={[pdfStyles.td, { width: MH_COL.authorized, textAlign: 'right' }]}>{row.authorized}</Text>
              <Text style={[pdfStyles.td, { width: MH_COL.delta, textAlign: 'right' }]}>
                {deltaText(row.delta)}
              </Text>
            </View>
          ))}
        </View>

        {data.tempNote && <Text style={s.authNote}>{data.tempNote}</Text>}
        {data.coverageNote && <Text style={s.authNote}>{data.coverageNote}</Text>}

        {/* Required relievers */}
        <SectionHeading>Required relievers</SectionHeading>
        <View style={pdfStyles.table}>
          <View style={pdfStyles.tableHeaderRow}>
            <Text style={[pdfStyles.th, { width: REL_COL.region }]}>Area</Text>
            <Text style={[pdfStyles.th, { width: REL_COL.total, textAlign: 'right' }]}>Relievers</Text>
          </View>
          {data.relievers.map((row, i) => (
            <View key={row.region} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text style={[pdfStyles.td, { width: REL_COL.region }]}>{row.region}</Text>
              <Text style={[pdfStyles.td, { width: REL_COL.total, textAlign: 'right' }]}>{row.total}</Text>
            </View>
          ))}
        </View>

        {/* Store list */}
        <SectionHeading>{`Store list (${data.stores.length})`}</SectionHeading>
        {data.filterNote && <Text style={s.filterNote}>{data.filterNote}</Text>}
        <View style={pdfStyles.table}>
          {/* `fixed` so the header row repeats on every page when the table spills. */}
          <View style={pdfStyles.tableHeaderRow} fixed>
            <Text style={[pdfStyles.th, { width: STORE_COL.store, paddingRight: STORE_GUTTER }]}>Store</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.brand }]}>Brand</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.region }]}>Area</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.city }]}>City</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.authorized, textAlign: 'right' }]}>{data.authIsToday ? AUTH_LABELS.authorizedHeadcount : `${AUTH_LABELS.authorizedHeadcount} (today)`}</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.basis, paddingLeft: BASIS_GUTTER }]}>Basis</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.relievers, textAlign: 'right' }]}>Rel.</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.coverage, textAlign: 'center' }]}>Cov.</Text>
          </View>
          {data.stores.map((row, i) => (
            <View key={`${row.name}-${i}`} wrap={false} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text hyphenationCallback={noHyphens} style={[pdfStyles.td, { width: STORE_COL.store, paddingRight: STORE_GUTTER }]}>{row.name}</Text>
              <Text hyphenationCallback={noHyphens} style={[pdfStyles.td, { width: STORE_COL.brand }]}>{row.brand}</Text>
              <Text hyphenationCallback={noHyphens} style={[pdfStyles.td, { width: STORE_COL.region }]}>{row.region}</Text>
              <Text style={[pdfStyles.td, { width: STORE_COL.city }]}>{row.city}</Text>
              <Text style={[pdfStyles.td, { width: STORE_COL.authorized, textAlign: 'right' }]}>{row.authorized}</Text>
              <Text style={[pdfStyles.td, { width: STORE_COL.basis, paddingLeft: BASIS_GUTTER }]}>{row.basis}</Text>
              <Text style={[pdfStyles.td, { width: STORE_COL.relievers, textAlign: 'right' }]}>{row.relievers}</Text>
              <Text style={[pdfStyles.td, { width: STORE_COL.coverage, textAlign: 'center' }]}>{row.coverage}</Text>
            </View>
          ))}
        </View>

        {/* Data quality */}
        {data.dq.length > 0 && (
          <>
            <SectionHeading>{`Data quality (${data.dq.length})`}</SectionHeading>
            {data.dq.map((d, i) => (
              <Text key={i} style={s.dqItem}>{`${d.store} · ${d.region} — ${d.detail}`}</Text>
            ))}
          </>
        )}

        {/* Footer — repeats on every page (fixed) with Page X of Y. */}
        <View style={s.pageFooter} fixed>
          <Text>Eaglewatch Security Services — Internal Use Only</Text>
          <Text render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
        </View>
      </Page>
    </Document>
  )
}
