// components/reports/dar/PdfMatrix.tsx
//
// Forecast / actuals matrix PDF. One page per detachment. Designed to mirror
// the physical sign-in sheet's professional styling (logo, brand band, meta
// strip, signature footer) so the two PDFs read as a coordinated set.
//
// Layout:
//   ┌─────────────────────────────────────────────────────────────────┐
//   │ [LOGO]   EAGLEWATCH SECURITY SERVICES                           │
//   │          Daily Activity Report — Forecast / Actuals             │
//   ├─────────────────────────────────────────────────────────────────┤
//   │ Detachment   Client   Date(Day · YYYY-MM-DD)   Batch   Period   │
//   │ Cut-off                                                          │
//   ├─────────────────────────────────────────────────────────────────┤
//   │ # | Post | DS — Guard / Status / IN → OUT | NS — same           │
//   │ ╱ |  ╱   |          ╱                     |       ╱              │
//   └─────────────────────────────────────────────────────────────────┘
//        ___ Detachment Supervisor       ___ Client Acknowledgement
//                                                Page X of Y

import { Document, Page, Text, View, Image, StyleSheet } from '@react-pdf/renderer';
import path from 'node:path';
import { formatPhtTime } from '@/lib/dar/pht-time';

const LOGO_PATH = path.join(process.cwd(), 'public', 'logo.png');

const s = StyleSheet.create({
  page: {
    paddingTop: 24, paddingBottom: 32, paddingHorizontal: 28,
    fontSize: 9, fontFamily: 'Helvetica', color: '#1a1a1a',
  },

  // --- header band ---
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 6 },
  logo: { width: 38, height: 38 },
  brandText: { flexDirection: 'column' },
  brandName: { fontSize: 12, fontWeight: 'bold', letterSpacing: 0.4, color: '#0b2545' },
  brandTagline: { fontSize: 8, color: '#475569' },
  titleBand: {
    marginTop: 4, paddingTop: 6, paddingBottom: 6,
    borderTopWidth: 1.5, borderTopColor: '#0b2545', borderBottomWidth: 0.75, borderBottomColor: '#0b2545',
  },
  title: { fontSize: 13, fontWeight: 'bold', color: '#0b2545' },
  subtitle: { fontSize: 9, color: '#475569', marginTop: 1 },

  // --- meta strip ---
  metaRow: {
    flexDirection: 'row', flexWrap: 'wrap',
    marginTop: 8, marginBottom: 6,
    paddingVertical: 5, paddingHorizontal: 8,
    backgroundColor: '#f1f5f9',
    borderRadius: 2,
    borderLeftWidth: 3, borderLeftColor: '#0b2545',
  },
  metaCol: { flexDirection: 'column', marginRight: 14, marginBottom: 2 },
  metaLabel: { fontSize: 7, color: '#64748b', textTransform: 'uppercase', letterSpacing: 0.4 },
  metaValue: { fontSize: 10, fontWeight: 'bold', color: '#0b2545' },

  // --- table ---
  // The outer border is drawn by the rows themselves: a border on the table View runs on to the foot of every
  // page it spills over. react-pdf does not draw the numeric `borderTop: 1` shorthand, so widths are spelled out.
  row: {
    flexDirection: 'row', minHeight: 22,
    borderBottomWidth: 1, borderBottomColor: '#1a1a1a',
    borderLeftWidth: 1, borderLeftColor: '#1a1a1a',
    borderRightWidth: 1, borderRightColor: '#1a1a1a',
  },
  headerRow: { backgroundColor: '#0b2545', minHeight: 18 },
  hcell: {
    paddingVertical: 3, paddingHorizontal: 4,
    fontWeight: 'bold', fontSize: 8,
    color: '#ffffff',
    borderRightWidth: 0.75, borderRightColor: '#ffffff',
    justifyContent: 'center',
  },
  cell: {
    paddingVertical: 4, paddingHorizontal: 4,
    fontSize: 9,
    borderRightWidth: 1, borderRightColor: '#1a1a1a',
    justifyContent: 'center',
  },
  rowAlt: { backgroundColor: '#fafafa' },

  // Column widths sum: 22 + 200 + 232 + 232 = 686pt.
  // LETTER landscape = 792pt wide; 28pt page margin × 2 = usable 736pt. Fits.
  numCol:  { width: 22, textAlign: 'right' },
  postCol: { width: 200 },
  dsCol:   { width: 232 },
  nsCol:   { width: 232, flexGrow: 1, borderRightWidth: 0 },

  smallNote: { fontSize: 8, color: '#94a3b8' },

  // --- area title band (grouped print only; no-op on the flat path) ---
  areaBand: {
    flexDirection: 'row', alignItems: 'center',
    minHeight: 16,
    paddingVertical: 3, paddingHorizontal: 6,
    backgroundColor: '#e2e8f0',
    borderBottomWidth: 1, borderBottomColor: '#1a1a1a',
    borderLeftWidth: 3, borderLeftColor: '#0b2545',
    borderRightWidth: 1, borderRightColor: '#1a1a1a',
  },
  areaBandText: { fontSize: 8, fontWeight: 'bold', color: '#0b2545', textTransform: 'uppercase', letterSpacing: 0.4 },

  emptyState: {
    marginTop: 12, paddingVertical: 24,
    textAlign: 'center', fontSize: 10, color: '#94a3b8',
    borderWidth: 1, borderColor: '#cbd5e1', borderStyle: 'dashed',
  },

  // --- signatures ---
  signRow: {
    marginTop: 32, flexDirection: 'row',
    justifyContent: 'space-between', fontSize: 9,
  },
  signBox: { width: 240, alignItems: 'center' },
  signLine: {
    width: 240,
    borderTopWidth: 1, borderTopColor: '#1a1a1a',
    paddingTop: 3, marginTop: 28,
    textAlign: 'center', fontSize: 9, fontWeight: 'bold',
  },
  signCaption: { textAlign: 'center', fontSize: 7, color: '#64748b', marginTop: 1 },

  // --- footer ---
  pageFooter: {
    position: 'absolute',
    bottom: 16, left: 28, right: 28,
    flexDirection: 'row', justifyContent: 'space-between',
    fontSize: 7, color: '#94a3b8',
    borderTopWidth: 0.5, borderTopColor: '#cbd5e1',
    paddingTop: 4,
  },
});

export type PdfMatrixData = {
  detachmentName: string;
  workDate: string;
  rows: Array<{
    post_name: string;
    ds?: { guard?: string; in?: string; out?: string; status: string };
    ns?: { guard?: string; in?: string; out?: string; status: string };
    area_name?: string | null;   // area grouping — null/undefined = ungrouped
    area_sort?: number | null;   // ordering key; null sorts first (ungrouped)
    area_color?: string | null;  // hex accent for the title band
    // A deactivated post kept on the sheet only because it has an entry on
    // this date — see lib/dar/effective-posts.ts.
    is_historical?: boolean;
  }>;
  // Payroll context — printed in the meta strip when available.
  batchNumber?: number | null;
  periodCode?: string | null;
  cutoffStart?: string | null;
  cutoffEnd?: string | null;
  // Optional — printed in the meta strip and supervisor signature line.
  supervisorName?: string;
  clientName?: string;
};

const MONTHS = ['', 'Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const WEEKDAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];

function formatShortDate(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const [, m, d] = iso.split('-');
  return `${MONTHS[Number(m)] ?? m} ${Number(d)}`;
}

function formatCutoff(start: string, end: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return `${start} – ${end}`;
  const startY = start.slice(0, 4);
  const endY = end.slice(0, 4);
  if (startY === endY) return `${formatShortDate(start)} – ${formatShortDate(end)}, ${endY}`;
  return `${formatShortDate(start)}, ${startY} – ${formatShortDate(end)}, ${endY}`;
}

function formatWorkDateWithDay(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  // Anchor to PHT-noon UTC so DOW is stable across timezones (CLAUDE.md #5).
  const dow = new Date(iso + 'T12:00:00Z').getUTCDay();
  return `${WEEKDAYS[dow]} · ${iso}`;
}

const formatTime = (iso?: string) => iso ? formatPhtTime(iso) : '—';

// --- area grouping (pure) ---
// Detects grouping, stable-sorts rows into (area_sort asc, ungrouped-first,
// input-order-within-area) order, and interleaves area title-band markers.
// The `#` counter stays a continuous running count across the whole sheet.
type MatrixRow = PdfMatrixData['rows'][number];
type MatrixItem =
  | { kind: 'band'; areaName: string; areaColor: string | null }
  | { kind: 'row'; row: MatrixRow; num: number };

function buildMatrixItems(rows: MatrixRow[]): MatrixItem[] {
  const grouped = rows.some((r) => r.area_name != null);
  if (!grouped) {
    return rows.map((row, i) => ({ kind: 'row', row, num: i + 1 }));
  }
  const indexed = rows.map((row, i) => ({ row, i }));
  indexed.sort((a, b) => {
    const as = a.row.area_sort ?? -Infinity;
    const bs = b.row.area_sort ?? -Infinity;
    return as !== bs ? as - bs : a.i - b.i;
  });
  const items: MatrixItem[] = [];
  let lastAreaName: string | null = null;
  let num = 0;
  for (const { row } of indexed) {
    const areaName = row.area_name ?? null;
    if (areaName !== null && areaName !== lastAreaName) {
      items.push({ kind: 'band', areaName, areaColor: row.area_color ?? null });
    }
    num += 1;
    items.push({ kind: 'row', row, num });
    lastAreaName = areaName;
  }
  return items;
}

// Only a 6-digit hex is safe to inline as a CSS-style border color; anything
// else (null, a non-hex form) falls back to the brand navy so the style stays
// valid (mirrors lib/detachment-areas/palette.ts:areaAccentTint's guard).
function bandAccentColor(color: string | null | undefined): string {
  return color && /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#0b2545';
}

function MetaStrip(props: Pick<
  PdfMatrixData,
  'detachmentName' | 'workDate' | 'batchNumber' | 'periodCode' | 'cutoffStart' | 'cutoffEnd' | 'clientName'
>) {
  const cutoff = props.cutoffStart && props.cutoffEnd
    ? formatCutoff(props.cutoffStart, props.cutoffEnd)
    : null;
  return (
    <View style={s.metaRow}>
      <View style={s.metaCol}>
        <Text style={s.metaLabel}>Detachment</Text>
        <Text style={s.metaValue}>{props.detachmentName}</Text>
      </View>
      {props.clientName && (
        <View style={s.metaCol}>
          <Text style={s.metaLabel}>Client</Text>
          <Text style={s.metaValue}>{props.clientName}</Text>
        </View>
      )}
      <View style={s.metaCol}>
        <Text style={s.metaLabel}>Date</Text>
        <Text style={s.metaValue}>{formatWorkDateWithDay(props.workDate)}</Text>
      </View>
      {props.batchNumber != null && (
        <View style={s.metaCol}>
          <Text style={s.metaLabel}>Batch</Text>
          <Text style={s.metaValue}>B{props.batchNumber}</Text>
        </View>
      )}
      {props.periodCode && (
        <View style={s.metaCol}>
          <Text style={s.metaLabel}>Period</Text>
          <Text style={s.metaValue}>{props.periodCode}</Text>
        </View>
      )}
      {cutoff && (
        <View style={s.metaCol}>
          <Text style={s.metaLabel}>Cut-off</Text>
          <Text style={s.metaValue}>{cutoff}</Text>
        </View>
      )}
    </View>
  );
}

function MatrixPage({ data }: { data: PdfMatrixData }) {
  return (
    <Page size="LETTER" orientation="landscape" style={s.page}>
      {/* Brand row */}
      <View style={s.brandRow}>
        <Image src={LOGO_PATH} style={s.logo} />
        <View style={s.brandText}>
          <Text style={s.brandName}>EAGLEWATCH SECURITY SERVICES</Text>
          <Text style={s.brandTagline}>Operations · Daily Activity Report</Text>
        </View>
      </View>

      {/* Title band */}
      <View style={s.titleBand}>
        <Text style={s.title}>Daily Activity Report — Forecast / Actuals</Text>
        <Text style={s.subtitle}>Per-post day-shift and night-shift roster, with status and time in / out.</Text>
      </View>

      {/* Meta strip */}
      <MetaStrip
        detachmentName={data.detachmentName}
        workDate={data.workDate}
        batchNumber={data.batchNumber}
        periodCode={data.periodCode}
        cutoffStart={data.cutoffStart}
        cutoffEnd={data.cutoffEnd}
        clientName={data.clientName}
      />

      {data.rows.length === 0 ? (
        <Text style={s.emptyState}>No posts configured for this detachment on this date.</Text>
      ) : (
        <View>
          <View style={[s.row, s.headerRow]} fixed>
            <Text style={[s.hcell, s.numCol]}>#</Text>
            <Text style={[s.hcell, s.postCol]}>Post</Text>
            <Text style={[s.hcell, s.dsCol]}>DS — Guard / Status / IN → OUT</Text>
            <Text style={[s.hcell, s.nsCol]}>NS — Guard / Status / IN → OUT</Text>
          </View>
          {buildMatrixItems(data.rows).map((item, idx) => {
            if (item.kind === 'band') {
              return (
                <View
                  key={`band-${item.areaName}-${idx}`}
                  wrap={false}
                  minPresenceAhead={44}
                  style={[s.areaBand, { borderLeftColor: bandAccentColor(item.areaColor) }]}
                >
                  <Text style={s.areaBandText}>{item.areaName}</Text>
                </View>
              );
            }
            const { row: r, num } = item;
            return (
              <View
                key={`${r.post_name}-${idx}`}
                wrap={false}
                style={[s.row, num % 2 === 0 ? s.rowAlt : {}]}
              >
                <Text style={[s.cell, s.numCol]}>{num}</Text>
                <Text style={[s.cell, s.postCol]}>
                  {r.post_name}{r.is_historical ? ' · Deactivated' : ''}
                </Text>
                <Text style={[s.cell, s.dsCol]}>
                  {r.ds ? `${r.ds.guard ?? '(unmanned)'} · ${r.ds.status} · ${formatTime(r.ds.in)} → ${formatTime(r.ds.out)}` : '—'}
                </Text>
                <Text style={[s.cell, s.nsCol]}>
                  {r.ns ? `${r.ns.guard ?? '(unmanned)'} · ${r.ns.status} · ${formatTime(r.ns.in)} → ${formatTime(r.ns.out)}` : '—'}
                </Text>
              </View>
            );
          })}
        </View>
      )}

      {/* Signatures */}
      <View style={s.signRow}>
        <View style={s.signBox}>
          <Text style={s.signLine}>Detachment Supervisor</Text>
          {data.supervisorName && <Text style={s.smallNote}>{data.supervisorName}</Text>}
          <Text style={s.signCaption}>Signature over printed name</Text>
        </View>
        <View style={s.signBox}>
          <Text style={s.signLine}>Client Acknowledgement</Text>
          <Text style={s.signCaption}>Signature over printed name</Text>
        </View>
      </View>

      {/* Footer */}
      <View style={s.pageFooter} fixed>
        <Text>Eaglewatch Security Services · DAR Forecast / Actuals</Text>
        <Text render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
      </View>
    </Page>
  );
}

export function PdfMatrix({ data }: { data: PdfMatrixData }) {
  return (
    <Document>
      <MatrixPage data={data} />
    </Document>
  );
}

/**
 * Multi-detachment variant: one page per detachment, stacked. Used by
 * supervisors handling multiple detachments who want a single print job.
 */
export function PdfMatrixMulti({ items }: { items: PdfMatrixData[] }) {
  return (
    <Document>
      {items.map((d, i) => (
        <MatrixPage key={`${d.detachmentName}-${i}`} data={d} />
      ))}
    </Document>
  );
}
