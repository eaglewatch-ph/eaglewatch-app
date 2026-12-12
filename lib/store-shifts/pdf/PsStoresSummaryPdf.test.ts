// @vitest-environment node
// Render smoke for the Planet Sports Stores PDF Document. tsc/vitest can't catch
// @react-pdf render-time throws (bad style key, unbalanced View, font/logo load),
// so we render to a real buffer — mirroring lib/uir/UirPdf.test.ts. Also exercises
// the 5-area column-split edge case (4 PS areas + an 'Other' fallback region) and
// the empty-data-quality branch.
import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import type { ReactNode } from 'react'
import { PsStoresSummaryPdf, STORE_COL } from './PsStoresSummaryPdf'
import { buildAuthView, authDateLabel } from '../auth-view'
import { buildPsStoresPdfData } from './build-ps'
import type { ShiftRollup } from '../load-shift-rollup'
import type { BrandMatrix } from '../brand-matrix'
import { PS_CONFIG } from '../clients'
import { deltaText } from '../delta-cell'

// 5 areas (NCR/Luzon/Visayas/Mindanao + the data-discovered 'Other' fallback) —
// the tightest column layout the matrix can produce.
const matrix: BrandMatrix = {
  areas: ['NCR', 'Luzon', 'Visayas', 'Mindanao', 'Other'],
  rows: [
    { brand: 'Planet Sports', cells: { NCR: 12, Luzon: 3, Visayas: 6, Mindanao: 2, Other: 1 }, total: 24, siteCount: 24 },
    { brand: 'Foot Locker', cells: { NCR: 10, Luzon: 2, Visayas: 4, Mindanao: 1, Other: 0 }, total: 17, siteCount: 17 },
    { brand: 'Skechers', cells: { NCR: 2, Luzon: 0, Visayas: 0, Mindanao: 0, Other: 0 }, total: 2, siteCount: 2 },
  ],
  areaTotals: { NCR: 24, Luzon: 5, Visayas: 10, Mindanao: 3, Other: 1 },
  grandTotal: 43,
  totalSites: 43,
}

function makeRoll(dq: ShiftRollup['dq']): ShiftRollup {
  const roll = {
    refDate: '2026-07-03',
    summary: { totalPosts: 43, distinctStores: 43, regions: [], hoursPresent: [] },
    agg: {
      idofPosts: [],
      authManHours: [{ region: 'Combined', cell: { ds: 516, ns: 0, total: 516 } }],
      manHours: [
        { region: 'NCR', cell: { ds: 24, ns: 0, total: 24 } },
        { region: 'Combined', cell: { ds: 24, ns: 0, total: 24 } },
      ],
      relievers: [
        { region: 'NCR', cell: { ds: 4.8, ns: 0, total: 4.8 } },
        { region: 'Combined', cell: { ds: 8.6, ns: 0, total: 8.6 } },
      ],
      relieverTotal: 8.6,
      slotsFilled: 40,
      slotsTotal: 43,
      vacancies: 3,
    },
    perStore: [
      { id: 'a', name: 'PS Mall of Asia', city: 'Pasay', region: 'NCR', basis: 'idof', authDayToday: 2, authNightToday: 0, netRelieverTotal: 0.4, relieverRatio: '5:1', slotsFilled: 1, slotsTotal: 2, guards: [{ name: 'Dela Cruz', phone: '0917' }], dayDrift: false, nightDrift: false, dayHours: null, nightHours: null, dayWindow: null, nightWindow: null, windowState: { day: 'blank', night: 'blank' }, brand: 'Planet Sports' },
      { id: 'b', name: 'Foot Locker Tacloban', city: 'Tacloban', region: 'Visayas', basis: 'window', authDayToday: 1, authNightToday: 0, netRelieverTotal: 0.2, relieverRatio: '4:1', slotsFilled: 1, slotsTotal: 1, guards: [], dayDrift: false, nightDrift: false, dayHours: 12, nightHours: null, dayWindow: '10:00–22:00', nightWindow: null, windowState: { day: 'complete', night: 'blank' }, brand: 'Foot Locker' },
      { id: 'c', name: 'Mactan Newtown Shop', city: 'Lapu-Lapu', region: 'Other', basis: 'none', authDayToday: 0, authNightToday: 0, netRelieverTotal: 0, relieverRatio: null, slotsFilled: 0, slotsTotal: 1, guards: [], dayDrift: false, nightDrift: false, dayHours: null, nightHours: null, dayWindow: null, nightWindow: null, windowState: { day: 'blank', night: 'blank' }, brand: 'Other' },
    ],
    dq,
  } as unknown as ShiftRollup
  return { ...roll, auth: buildAuthView({ rollup: roll, idofsByDet: new Map(), asOf: roll.refDate, isToday: true }) }
}

describe('PsStoresSummaryPdf', () => {
  it('renders a non-empty PDF (5-area matrix + mixed-basis store rows + DQ)', async () => {
    const roll = makeRoll([
      { store: 'PS Mall of Asia', region: 'NCR', detail: 'Missing duty window', kind: 'idof_no_window', detId: 'a', shift: 'ds' },
      { store: 'Mactan Newtown Shop', region: 'Other', detail: 'No authorization data', kind: 'no_idof', detId: 'c', shift: 'ds' },
    ] as unknown as ShiftRollup['dq'])
    const data = buildPsStoresPdfData(roll, matrix, PS_CONFIG)
    const buf = await renderToBuffer(PsStoresSummaryPdf({ data, generatedAt: 'Jul 3, 2026, 6:00 PM' }))
    expect(buf.length).toBeGreaterThan(1000)
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  // The shared pdf kit renders in the BUILT-IN Helvetica, which is WinAnsi-only
  // and cannot represent Δ (the man-hours delta header) or ≠ (every hours-drift
  // / nonstandard-hours DQ detail). Base-14 fonts are never embedded, so the
  // presence of an embedded TrueType subset (/FontFile2) is exactly the signal
  // that Arimo was registered AND actually applied to those elements. Drop
  // either the Font.register or the fontFamily and this fails — which is the
  // point, because the mojibake it guards against is silent.
  it('embeds a real font so Δ and ≠ are not silently mangled', async () => {
    const roll = makeRoll([
      { store: 'PS Mall of Asia', region: 'NCR', detail: 'IDOF 10h ≠ dominant 12h', kind: 'nonstandard_hours', detId: 'a', shift: 'ds' },
    ] as unknown as ShiftRollup['dq'])
    const data = buildPsStoresPdfData(roll, matrix, PS_CONFIG)
    expect(data.dq.some((d) => d.detail.includes('≠'))).toBe(true) // fixture really carries the glyph
    const buf = await renderToBuffer(PsStoresSummaryPdf({ data, generatedAt: 'Jul 3, 2026, 6:00 PM' }))
    expect(buf.toString('latin1')).toContain('/FontFile2')
  }, 20000)

  it('store-list widths sum to 100%', () => {
    expect(Object.values(STORE_COL).reduce((n, w) => n + parseFloat(w), 0)).toBe(100)
  })

  // Same /FontFile2 signal as above, but on a past as-of date: that variant renders the extra "(today)" header and a
  // dated Sites header, and still carries the ≠ detail, so the embedded font has to survive it too.
  it('renders a past as-of date with the embedded font', async () => {
    const roll = makeRoll([{ store: 'PS Mall of Asia', region: 'NCR', detail: 'IDOF 10h ≠ dominant 12h', kind: 'nonstandard_hours', detId: 'a', shift: 'ds' }] as unknown as ShiftRollup['dq'])
    const past: ShiftRollup = { ...roll, auth: { ...roll.auth, asOf: '2026-09-01', isToday: false } }
    const data = buildPsStoresPdfData(past, matrix, PS_CONFIG)
    expect(data).toMatchObject({ authIsToday: false, authAsOf: '2026-09-01' })
    expect(data.dq.some((d) => d.detail.includes('≠'))).toBe(true) // fixture really carries the glyph
    const buf = await renderToBuffer(PsStoresSummaryPdf({ data, generatedAt: 'x' }))
    expect(buf.toString('latin1')).toContain('/FontFile2')
  }, 20000)

  it('renders without throwing when there are no data-quality items', async () => {
    const roll = makeRoll([] as unknown as ShiftRollup['dq'])
    const data = buildPsStoresPdfData(roll, matrix, PS_CONFIG)
    const buf = await renderToBuffer(PsStoresSummaryPdf({ data, generatedAt: 'Jul 3, 2026, 6:00 PM' }))
    expect(buf.length).toBeGreaterThan(800)
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  it('renders with a past authorized-as-of date (meta row + "(today)" KPI labels)', async () => {
    const roll = makeRoll([] as unknown as ShiftRollup['dq'])
    const past: ShiftRollup = { ...roll, auth: { ...roll.auth, asOf: '2026-06-01', isToday: false } }
    const data = buildPsStoresPdfData(past, matrix, PS_CONFIG)
    expect(data).toMatchObject({ authAsOf: '2026-06-01', authIsToday: false })
    const buf = await renderToBuffer(PsStoresSummaryPdf({ data, generatedAt: 'Jul 3, 2026, 6:00 PM' }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  // Every string in the (un-rendered) element tree — the store-list header is a plain <Text> inside the Document.
  function textsOf(node: ReactNode, out: string[] = []): string[] {
    if (typeof node === 'string' || typeof node === 'number') out.push(String(node))
    else if (Array.isArray(node)) node.forEach((n) => textsOf(n, out))
    else if (node && typeof node === 'object' && 'props' in node) textsOf((node.props as { children?: ReactNode }).children, out)
    return out
  }

  it('renders the coverage note right after the temporary note, and omits it when null', () => {
    const roll = makeRoll([] as unknown as ShiftRollup['dq'])
    const base = buildPsStoresPdfData(roll, matrix, PS_CONFIG)
    const note = 'Scheduled fully covers 1 of 3 stores. 1 can be filled in bulk'
    const temp = 'Not included: +4 temporary augmentation · 1 store'
    const texts = textsOf(PsStoresSummaryPdf({ data: { ...base, tempNote: temp, coverageNote: note }, generatedAt: 'x' }))
    expect(texts.indexOf(note)).toBe(texts.indexOf(temp) + 1)
    const none = textsOf(PsStoresSummaryPdf({ data: { ...base, tempNote: temp, coverageNote: null }, generatedAt: 'x' }))
    expect(none.some((t) => t.startsWith('Scheduled fully covers'))).toBe(false)
  })

  it('labels the store-list Authorized column "(today)" only when the as-of date is in the past (the column is today\'s headcount)', () => {
    const roll = makeRoll([] as unknown as ShiftRollup['dq'])
    const past: ShiftRollup = { ...roll, auth: { ...roll.auth, asOf: '2026-06-01', isToday: false } }
    const pastTexts = textsOf(PsStoresSummaryPdf({ data: buildPsStoresPdfData(past, matrix, PS_CONFIG), generatedAt: 'x' }))
    expect(pastTexts).toContain('Authorized (permanent IDOF) (today)')
    expect(pastTexts).not.toContain('Authorized (permanent IDOF)')
    const todayTexts = textsOf(PsStoresSummaryPdf({ data: buildPsStoresPdfData(roll, matrix, PS_CONFIG), generatedAt: 'x' }))
    expect(todayTexts).toContain('Authorized (permanent IDOF)')
    expect(todayTexts).not.toContain('Authorized (permanent IDOF) (today)')
  })

  it('off-today: the KPI strip says "(today)" on every roster KPI and the matrix Sites header carries the as-of date; today stays plain', () => {
    const roll = makeRoll([] as unknown as ShiftRollup['dq'])
    const past: ShiftRollup = { ...roll, auth: { ...roll.auth, asOf: '2026-06-01', isToday: false } }
    const pastTexts = textsOf(PsStoresSummaryPdf({ data: buildPsStoresPdfData(past, matrix, PS_CONFIG), generatedAt: 'x' }))
    expect(pastTexts).toContain('Stores with a post (today):')
    expect(pastTexts).toContain('Vacancies (today):')
    expect(pastTexts).toContain(`Sites on ${authDateLabel('2026-06-01')}`)
    expect(pastTexts).not.toContain('Stores with a post:')
    expect(pastTexts).not.toContain('Vacancies:')
    expect(pastTexts).not.toContain('Sites')
    const todayTexts = textsOf(PsStoresSummaryPdf({ data: buildPsStoresPdfData(roll, matrix, PS_CONFIG), generatedAt: 'x' }))
    expect(todayTexts).toContain('Stores with a post:')
    expect(todayTexts).toContain('Vacancies:')
    expect(todayTexts).toContain('Sites')
    expect(todayTexts.some((t) => t.startsWith('Sites on'))).toBe(false)
    expect(todayTexts).not.toContain('Stores with a post (today):')
    expect(todayTexts).not.toContain('Vacancies (today):')
  })

  it('the stores KPI reads "X of N": with-a-post over the whole list', () => {
    const roll = makeRoll([] as unknown as ShiftRollup['dq'])
    const base = buildPsStoresPdfData(roll, matrix, PS_CONFIG)
    const texts = textsOf(PsStoresSummaryPdf({ data: { ...base, totals: { ...base.totals, stores: 10, storesListed: 11 } }, generatedAt: 'x' }))
    expect(texts).toContain('Stores with a post:')
    expect(texts).toContain('10 of 11')
  })

  it('man-hours Δ cells use the shared deltaText (thousands grouping, rounded)', () => {
    const roll = makeRoll([] as unknown as ShiftRollup['dq'])
    const base = buildPsStoresPdfData(roll, matrix, PS_CONFIG)
    const deltas = [1234.6, -2500]
    const data = { ...base, manHours: deltas.map((delta, i) => ({ region: `Area ${i}`, scheduled: 0, authorized: 0, delta })) }
    const texts = textsOf(PsStoresSummaryPdf({ data, generatedAt: 'x' }))
    for (const d of deltas) expect(texts).toContain(deltaText(d))
    expect(texts).toContain('+1,235')
    expect(texts).toContain('-2,500')
  })

  it('the man-hours column header reads "Authorized man-hrs (IDOF ledger)"', () => {
    const roll = makeRoll([] as unknown as ShiftRollup['dq'])
    const texts = textsOf(PsStoresSummaryPdf({ data: buildPsStoresPdfData(roll, matrix, PS_CONFIG), generatedAt: 'x' }))
    expect(texts).toContain('Authorized man-hrs (IDOF ledger)')
    expect(texts).toContain('Scheduled (duty windows)')
    expect(texts).not.toContain('Authorized (IDOF)')
  })

  it('renders the temporary + closed notes when present, and neither when null', () => {
    const roll = makeRoll([] as unknown as ShiftRollup['dq'])
    const past: ShiftRollup = {
      ...roll,
      auth: { ...roll.auth, asOf: '2026-06-01', isToday: false, temporary: { augment: 2, reduce: 0, stores: 1 }, closedSince: 2, undatedClosed: 0 },
    }
    const withNotes = textsOf(PsStoresSummaryPdf({ data: buildPsStoresPdfData(past, matrix, PS_CONFIG), generatedAt: 'x' }))
    expect(withNotes).toContain('Not included: +2 temporary augmentation (tenant-paid) · 1 store')
    expect(withNotes).toContain('Includes 2 stores closed since this date.')
    const without = textsOf(PsStoresSummaryPdf({ data: buildPsStoresPdfData(roll, matrix, PS_CONFIG), generatedAt: 'x' }))
    expect(without.some((t) => t.startsWith('Not included'))).toBe(false)
    expect(without.some((t) => t.startsWith('Includes '))).toBe(false)
  })
})
