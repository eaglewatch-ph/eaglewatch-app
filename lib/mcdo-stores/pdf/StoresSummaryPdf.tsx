// lib/mcdo-stores/pdf/StoresSummaryPdf.tsx
// Branded Stores-summary PDF for the McDonald's "Store shifts" tab.
// Rendered server-side by the nodejs route handler at:
//   app/dashboard/reports/securityassistant/mcdonalds/store-shifts/pdf/route.tsx
//
// SERVER-ONLY — uses @react-pdf/renderer + the shared styles module. Never
// import this file (or lib/dashboard/export/pdf/styles) from a 'use client'
// component — the toolbar links to the route instead.

import path from 'path'
import { Document, Page, View, Text, StyleSheet, Font } from '@react-pdf/renderer'
import { pdfStyles, PDF_COLORS, Letterhead } from '@/lib/dashboard/export/pdf/styles'
import type { StoresPdfData } from '@/lib/store-shifts/pdf/build'
import { AUTH_LABELS, idofPostsWeekLabel } from '@/lib/store-shifts/auth-labels'
import { deltaText } from '@/lib/store-shifts/delta-cell'

// The shared kit renders in the BUILT-IN Helvetica, whose WinAnsi encoding
// cannot represent any glyph outside Latin-1. Two places on this sheet need
// one: the Δ column header, and the data-quality details, which read
// "Day window 12h ≠ authorized IDOF 10h". Without a real font those render as
// mojibake — Δ was shipping as a stray ” quote mark. Arimo is already vendored
// for exactly this reason elsewhere (the ₱ sign) and is metrically compatible
// with Helvetica/Arial, so swapping it in on those two elements alone changes
// no layout. Scoped rather than applied kit-wide: pdfStyles backs seven other
// documents that are fine as they are.
const FONT_DIR = path.join(process.cwd(), 'public', 'fonts')
Font.register({
  family: 'Arimo',
  fonts: [
    { src: path.join(FONT_DIR, 'Arimo-Regular.ttf'), fontWeight: 'normal' },
    { src: path.join(FONT_DIR, 'Arimo-Bold.ttf'), fontWeight: 'bold' },
  ],
})

// Local styles for elements the shared kit doesn't provide (multi-section
// headings, the store-list flags line, the repeating page footer). Sizing /
// color follow the kit's existing scale (11pt navy bold heading, 7pt faint
// footer) so the doc reads as one system with the rest of lib/dashboard/export/pdf.
const s = StyleSheet.create({
  heading: {
    fontSize: 11,
    fontFamily: 'Helvetica-Bold',
    color: PDF_COLORS.navy,
    marginTop: 14,
    marginBottom: 6,
  },
  storeFlags: {
    fontSize: 7,
    color: PDF_COLORS.faint,
    marginTop: 1,
  },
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
  /** For a header cell whose label is outside Latin-1 (Δ). Spread AFTER
   *  pdfStyles.th, which pins Helvetica-Bold. */
  thUnicode: { fontFamily: 'Arimo', fontWeight: 'bold' },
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
const MATRIX_COL = { region: '22%', length: '15%', shift: '21%', posts: '14%', guards: '14%', regionPosts: '14%' }
// Scheduled / Authorized headers are the long shared labels (auth-labels.ts) and wrap onto two lines, so they get the width.
const MH_COL = { region: '20%', scheduled: '22%', authorized: '24%', delta: '12%', weekly: '22%' }
const REL_COL = { region: '40%', day: '20%', night: '20%', total: '20%' }
const RECON_COL = { region: '24%', schedDay: '19%', idofDay: '19%', schedNight: '19%', idofNight: '19%' }
// Re-proportioned (sum = 100) to make room for the SA column: store/city/
// region/relievers/coverage each trimmed a few points, day/night trimmed
// slightly, to fit `sa` without overflowing the page width.
// Widths sum to 100%. The SA column was added by taking slack from the
// numeric/short columns (Rel. holds "0.4", Cov. holds "3/3", Region holds at
// most "Region 3") rather than from Store — at 19% the longest store names
// ("McDo Store 074") ran flush into the City column with no gutter.
const STORE_COL = { store: '24%', city: '9%', region: '8%', sa: '22%', day: '13%', night: '13%', relievers: '5%', coverage: '6%' }

function SectionHeading({ children }: { children: string }) {
  return <Text style={s.heading}>{children}</Text>
}

export function StoresSummaryPdf({ data, generatedAt }: { data: StoresPdfData; generatedAt: string }) {
  const meta = [
    { label: 'Generated', value: generatedAt },
    { label: 'Roster as of', value: data.refDate },
    // Scheduled columns + the KPI strip are the roster of the day above; the Authorized columns, relievers and
    // the IDOF side of the reconciliation are the IDOF ledger on this date.
    { label: 'Authorized as of', value: data.authIsToday ? `${data.authAsOf} (today)` : data.authAsOf },
    { label: 'Posts', value: String(data.totals.posts) },
    { label: 'Stores with a post', value: `${data.totals.stores} of ${data.totals.storesListed}` },
    { label: 'Vacancies', value: String(data.totals.vacancies) },
  ]

  return (
    <Document>
      <Page size="A4" style={pdfStyles.page}>
        <Letterhead title="McDonald's Stores — Shift Count" meta={meta} />
        {data.closedNote && <Text style={s.authNote}>{data.closedNote}</Text>}

        {/* KPI strip */}
        <View style={pdfStyles.metaRow}>
          <View style={pdfStyles.metaCol}>
            <Text style={pdfStyles.metaLabel}>Day:</Text>
            <Text style={pdfStyles.metaValue}>{data.totals.day}</Text>
          </View>
          <View style={pdfStyles.metaCol}>
            <Text style={pdfStyles.metaLabel}>Night:</Text>
            <Text style={pdfStyles.metaValue}>{data.totals.night}</Text>
          </View>
          <View style={pdfStyles.metaCol}>
            <Text style={pdfStyles.metaLabel}>Man-hrs/day:</Text>
            <Text style={pdfStyles.metaValue}>{data.totals.manHours}</Text>
          </View>
          <View style={pdfStyles.metaCol}>
            <Text style={pdfStyles.metaLabel}>{data.authIsToday ? 'Net relievers:' : 'Net relievers (today):'}</Text>
            <Text style={pdfStyles.metaValue}>{data.totals.relievers}</Text>
          </View>
          <View style={pdfStyles.metaCol}>
            <Text style={pdfStyles.metaLabel}>Slots:</Text>
            <Text style={pdfStyles.metaValue}>{data.totals.slots}</Text>
          </View>
        </View>

        {/* Shift count matrix */}
        <SectionHeading>Shift count</SectionHeading>
        <View style={pdfStyles.table}>
          <View style={pdfStyles.tableHeaderRow}>
            <Text style={[pdfStyles.th, { width: MATRIX_COL.region }]}>Region</Text>
            <Text style={[pdfStyles.th, { width: MATRIX_COL.length }]}>Length</Text>
            <Text style={[pdfStyles.th, { width: MATRIX_COL.shift }]}>Shift</Text>
            <Text style={[pdfStyles.th, { width: MATRIX_COL.posts, textAlign: 'right' }]}>Posts</Text>
            <Text style={[pdfStyles.th, { width: MATRIX_COL.guards, textAlign: 'right' }]}>Guards</Text>
            <Text style={[pdfStyles.th, { width: MATRIX_COL.regionPosts, textAlign: 'right' }]}>Region posts</Text>
          </View>
          {data.matrix.map((row, i) => (
            <View key={i} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text style={[pdfStyles.td, { width: MATRIX_COL.region }]}>{row.regionTotal != null ? row.region : ''}</Text>
              <Text style={[pdfStyles.td, { width: MATRIX_COL.length }]}>{row.hours} Hrs</Text>
              <Text style={[pdfStyles.td, { width: MATRIX_COL.shift }]}>{row.shift}</Text>
              <Text style={[pdfStyles.td, { width: MATRIX_COL.posts, textAlign: 'right' }]}>{row.count}</Text>
              <Text style={[pdfStyles.td, { width: MATRIX_COL.guards, textAlign: 'right' }]}>{row.count}</Text>
              <Text style={[pdfStyles.td, { width: MATRIX_COL.regionPosts, textAlign: 'right' }]}>
                {row.regionTotal != null ? String(row.regionTotal) : ''}
              </Text>
            </View>
          ))}
        </View>

        {/* Contracted man-hours / day */}
        <SectionHeading>Contracted man-hours / day</SectionHeading>
        <View style={pdfStyles.table}>
          <View style={pdfStyles.tableHeaderRow}>
            <Text style={[pdfStyles.th, { width: MH_COL.region }]}>Region</Text>
            <Text style={[pdfStyles.th, { width: MH_COL.scheduled, textAlign: 'right' }]}>{AUTH_LABELS.scheduledManHours}</Text>
            <Text style={[pdfStyles.th, { width: MH_COL.authorized, textAlign: 'right' }]}>{AUTH_LABELS.authorizedManHours}</Text>
            <Text style={[pdfStyles.th, s.thUnicode, { width: MH_COL.delta, textAlign: 'right' }]}>Δ</Text>
            <Text style={[pdfStyles.th, { width: MH_COL.weekly, textAlign: 'right' }]}>Sched. / week</Text>
          </View>
          {data.manHours.map((row, i) => (
            <View key={i} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text style={[pdfStyles.td, { width: MH_COL.region }]}>{row.region}</Text>
              <Text style={[pdfStyles.td, { width: MH_COL.scheduled, textAlign: 'right' }]}>{row.scheduled}</Text>
              <Text style={[pdfStyles.td, { width: MH_COL.authorized, textAlign: 'right' }]}>{row.authorized}</Text>
              <Text style={[pdfStyles.td, { width: MH_COL.delta, textAlign: 'right' }]}>
                {deltaText(row.delta)}
              </Text>
              <Text style={[pdfStyles.td, { width: MH_COL.weekly, textAlign: 'right' }]}>{row.weekly}</Text>
            </View>
          ))}
        </View>

        {data.tempNote && <Text style={s.authNote}>{data.tempNote}</Text>}
        {data.coverageNote && <Text style={s.authNote}>{data.coverageNote}</Text>}

        {/* Required relievers */}
        <SectionHeading>Required relievers</SectionHeading>
        <View style={pdfStyles.table}>
          <View style={pdfStyles.tableHeaderRow}>
            <Text style={[pdfStyles.th, { width: REL_COL.region }]}>Region</Text>
            <Text style={[pdfStyles.th, { width: REL_COL.day, textAlign: 'right' }]}>Day</Text>
            <Text style={[pdfStyles.th, { width: REL_COL.night, textAlign: 'right' }]}>Night</Text>
            <Text style={[pdfStyles.th, { width: REL_COL.total, textAlign: 'right' }]}>Total</Text>
          </View>
          {data.relievers.map((row, i) => (
            <View key={i} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text style={[pdfStyles.td, { width: REL_COL.region }]}>{row.region}</Text>
              <Text style={[pdfStyles.td, { width: REL_COL.day, textAlign: 'right' }]}>{row.day}</Text>
              <Text style={[pdfStyles.td, { width: REL_COL.night, textAlign: 'right' }]}>{row.night}</Text>
              <Text style={[pdfStyles.td, { width: REL_COL.total, textAlign: 'right' }]}>{row.total}</Text>
            </View>
          ))}
        </View>

        {/* Scheduled vs IDOF-authorized */}
        <SectionHeading>Scheduled vs IDOF-authorized</SectionHeading>
        {/* Schedules are not per weekday, so the IDOF columns keep the week's presence (spec §6). */}
        <Text style={s.authNote}>{idofPostsWeekLabel(data.authAsOf)}</Text>
        <View style={pdfStyles.table}>
          <View style={pdfStyles.tableHeaderRow}>
            <Text style={[pdfStyles.th, { width: RECON_COL.region }]}>Region</Text>
            <Text style={[pdfStyles.th, { width: RECON_COL.schedDay, textAlign: 'right' }]}>Sched day</Text>
            <Text style={[pdfStyles.th, { width: RECON_COL.idofDay, textAlign: 'right' }]}>IDOF day</Text>
            <Text style={[pdfStyles.th, { width: RECON_COL.schedNight, textAlign: 'right' }]}>Sched night</Text>
            <Text style={[pdfStyles.th, { width: RECON_COL.idofNight, textAlign: 'right' }]}>IDOF night</Text>
          </View>
          {data.recon.map((row, i) => (
            <View key={i} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <Text style={[pdfStyles.td, { width: RECON_COL.region }]}>{row.region}</Text>
              <Text style={[pdfStyles.td, { width: RECON_COL.schedDay, textAlign: 'right' }]}>{row.schedDay}</Text>
              <Text style={[pdfStyles.td, { width: RECON_COL.idofDay, textAlign: 'right' }]}>{row.idofDay}</Text>
              <Text style={[pdfStyles.td, { width: RECON_COL.schedNight, textAlign: 'right' }]}>{row.schedNight}</Text>
              <Text style={[pdfStyles.td, { width: RECON_COL.idofNight, textAlign: 'right' }]}>{row.idofNight}</Text>
            </View>
          ))}
        </View>

        {/* Store list */}
        <SectionHeading>{`Store list (${data.stores.length})`}</SectionHeading>
        {data.filterNote && <Text style={s.filterNote}>{data.filterNote}</Text>}
        <View style={pdfStyles.table}>
          {/* `fixed` so the header row repeats on every page when the table
              spills (McDo runs ~120+ store posts). */}
          <View style={pdfStyles.tableHeaderRow} fixed>
            <Text style={[pdfStyles.th, { width: STORE_COL.store }]}>Store</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.city }]}>City</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.region }]}>Region</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.sa }]}>SA</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.day }]}>Day</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.night }]}>Night</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.relievers, textAlign: 'right' }]}>Rel.</Text>
            <Text style={[pdfStyles.th, { width: STORE_COL.coverage, textAlign: 'center' }]}>Cov.</Text>
          </View>
          {data.stores.map((row, i) => (
            <View key={i} wrap={false} style={i % 2 === 1 ? pdfStyles.rowAlt : pdfStyles.tableRow}>
              <View style={{ width: STORE_COL.store }}>
                <Text style={pdfStyles.td}>{row.name}</Text>
                {row.flags && <Text style={s.storeFlags}>{row.flags}</Text>}
              </View>
              <Text style={[pdfStyles.td, { width: STORE_COL.city }]}>{row.city}</Text>
              <Text style={[pdfStyles.td, { width: STORE_COL.region }]}>{row.region}</Text>
              <Text style={[pdfStyles.td, { width: STORE_COL.sa }]}>{row.sa}</Text>
              <Text style={[pdfStyles.td, { width: STORE_COL.day }]}>{row.day}</Text>
              <Text style={[pdfStyles.td, { width: STORE_COL.night }]}>{row.night}</Text>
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
