import type { RequirementValues } from '@/lib/client-requirements/fields'
import type { IdofEntry } from '@/types/master-lists'
import { COMPARE_ONLY_FIELDS } from './fields'
import { isLiveDetachment } from '@/lib/detachments/pools'
import { compareHeadcount, DAYS, STAND_IN_LABEL } from './headcount'
import { buildImportPreview, type DetachmentSpecRow, type LinkRow } from './import-plan'
import type { SheetRow } from './types'

// The daily check's engine: pure, no I/O. Sheet rows + links + app detachments + IDOF ledgers in, the list of differences out.
// spec / status differences are per linked SITE; headcount / sheet_arithmetic are per SHEET ROW (a combined row compares with the TOTAL of
// its sites, owner decision D1); missing_from_sheet has only a detachment; row_gone only a sheet row.

export type DifferenceKind = 'spec' | 'headcount' | 'sheet_arithmetic' | 'status'

/** One site's part of a headcount total. `excluded` = a terminated site, left out of the total (it keeps its status difference). */
export type Contributor = { detachment_id: string; value: number | null; stand_in: boolean; excluded?: boolean; /** A pooled sub counted with this linked main (it has no sheet row of its own). */ sub_of?: string }

export type Difference = {
  sheetRowId: string | null
  detachmentId: string | null
  kind: DifferenceKind
  field: string
  sheetValue: string | null
  appValue: string | null
  contributors?: Contributor[]
}

export type DetachmentCheckRow = DetachmentSpecRow & {
  status: string
  duty_ds_start: string | null
  duty_ns_end: string | null
  supervisor_day_off: string[] | null
  ds_count: number | null
  ns_count: number | null
  start_date: string | null
  /** Pool membership (lib/detachments/pools.ts): a sub names its main. */
  parent_detachment_id?: string | null
  end_date?: string | null
}

export type DiffInput = {
  rows: SheetRow[]
  links: LinkRow[]
  dets: DetachmentCheckRow[]
  /** ALL of each detachment's IDOF rows (the saved-count stand-in needs to know whether a permanent one covers the site). */
  idofsByDetachment: Map<string, IdofEntry[]>
  batches: { id: string; batch_number: number; active?: boolean }[]
  /** One PHT date for the whole check: the 7 days compared start here. */
  todayPht: string
  uniformCanon?: (v: string) => string
  /** Each client's requirements: a site with a blank column follows them. */
  clientReqs: Map<string, { values: RequirementValues; version: number }>
}

export { STAND_IN_LABEL }

const show = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v))

export function computeDifferences(input: DiffInput): Difference[] {
  const { rows, links, dets, idofsByDetachment, batches, todayPht } = input
  const out: Difference[] = []
  const detById = new Map(dets.map((d) => [d.id, d]))
  const idCount = new Map<string, number>()
  for (const r of rows) if (r.rowId) idCount.set(r.rowId, (idCount.get(r.rowId) ?? 0) + 1)
  // A Row ID held twice in the read is not trusted: neither occurrence is compared (the Tools page lists it for the sheet's owner to fix).
  const trusted = rows.filter((r): r is SheetRow & { rowId: string } => !!r.rowId && idCount.get(r.rowId) === 1)
  const sitesByRow = new Map<string, string[]>()
  for (const l of links) if (l.detachment_id) sitesByRow.set(l.sheet_row_id, [...(sitesByRow.get(l.sheet_row_id) ?? []), l.detachment_id])
  const linkedDets = new Set(links.flatMap((l) => (l.detachment_id ? [l.detachment_id] : [])))
  // Sites whose sheet row the headcount pass below compares: a trusted, live row linked to them by a site link (a skip has no site).
  const comparedDets = new Set([...trusted].filter((r) => r.isLive).flatMap((r) => sitesByRow.get(r.rowId) ?? []))

  // ---- spec: exactly what an import would change (same mapping, same equality), plus the compare-only fields
  for (const p of buildImportPreview(rows, links, dets, batches, input.uniformCanon, input.clientReqs)) {
    for (const c of p.changes) {
      if (c.writeOnly) continue
      out.push({ sheetRowId: p.sheetRowId, detachmentId: p.detachmentId, kind: 'spec', field: c.field, sheetValue: show(c.sheet), appValue: show(c.appShown !== undefined ? c.appShown : c.app) })
    }
    for (const e of p.errors) {
      const m = /^Batch (\d+) doesn't exist/.exec(e)
      if (m) {
        // The app side is the site's current batch number, so staff do not read a dash as "no batch".
        const det = detById.get(p.detachmentId)
        const current = det ? batches.find((x) => x.id === det.batch_id) : undefined
        out.push({ sheetRowId: p.sheetRowId, detachmentId: p.detachmentId, kind: 'spec', field: 'batch_id', sheetValue: m[1], appValue: current ? String(current.batch_number) : null })
      }
    }
  }
  for (const r of trusted) {
    if (!r.isLive) continue
    for (const id of sitesByRow.get(r.rowId) ?? []) {
      const det = detById.get(id)
      if (!det || det.status === 'terminated') continue
      for (const f of COMPARE_ONLY_FIELDS) {
        const s = f.sheet(r)
        if (!s) continue
        const app = (det as unknown as Record<string, unknown>)[f.field]
        if (!f.equals(s.value, app)) out.push({ sheetRowId: r.rowId, detachmentId: id, kind: 'spec', field: f.field, sheetValue: s.shown, appValue: f.show(app) })
      }
    }
  }

  // ---- headcount: per sheet row, the sheet's cell vs the SUM of each linked site's own effective count (permanent only) plus its pooled subs that have no
  // sheet row of their own (a sub counts with its main unless the sheet lists it separately)
  const pool = { all: dets, linkedIds: linkedDets }
  for (const r of trusted) {
    if (!r.isLive || !r.weekly) continue
    const siteIds = sitesByRow.get(r.rowId) ?? []
    const sites = siteIds.flatMap((id) => (detById.has(id) ? [detById.get(id) as DetachmentCheckRow] : []))
    // The comparison itself lives in headcount.ts, shared with the Pairing section's verdict: one rule, one figure.
    const { cells, counted, standIn } = compareHeadcount(r.weekly, sites, idofsByDetachment, todayPht, pool)
    if (counted.length === 0) continue
    for (const c of cells) {
      if (c.sheet === null || c.match) continue
      const anyStandIn = c.parts.some((p) => standIn.get(p.site.id))
      const inner = [c.parts.length > 1 ? c.parts.map((p) => `${p.site.name} ${p.value}`).join(' + ') : '', anyStandIn ? STAND_IN_LABEL : ''].filter(Boolean).join('; ')
      out.push({
        sheetRowId: r.rowId,
        detachmentId: null,
        kind: 'headcount',
        field: c.field,
        sheetValue: String(c.sheet),
        appValue: inner ? `${c.app} (${inner})` : String(c.app),
        contributors: sites.flatMap((s): Contributor[] =>
          s.status === 'terminated'
            ? [{ detachment_id: s.id, value: null, stand_in: false, excluded: true }]
            : [
                { detachment_id: s.id, value: c.parts.find((p) => p.site.id === s.id)?.value ?? 0, stand_in: !!standIn.get(s.id) },
                ...c.parts.filter((p) => p.subOf === s.id).map((p) => ({ detachment_id: p.site.id, value: p.value, stand_in: !!standIn.get(p.site.id), sub_of: s.id })),
              ],
        ),
      })
    }
  }

  // ---- sheet_arithmetic: base - reduction should equal the weekly cell (needs no links)
  for (const r of trusted) {
    if (!r.isLive || !r.weekly || !r.reductions) continue
    for (const shift of ['ds', 'ns'] as const) {
      const base = shift === 'ds' ? r.dsCount : r.nsCount
      if (base === null) continue
      for (let i = 0; i < 7; i++) {
        const red = r.reductions[shift][i]
        const grid = r.weekly[shift][i]
        if (red === null || grid === null || red === undefined || grid === undefined) continue
        if (base - red !== grid) out.push({ sheetRowId: r.rowId, detachmentId: null, kind: 'sheet_arithmetic', field: `${DAYS[i]} ${shift.toUpperCase()}`, sheetValue: `${base} − ${red} = ${base - red}, grid ${grid}`, appValue: null })
      }
    }
  }

  // ---- status
  for (const r of trusted) {
    for (const id of sitesByRow.get(r.rowId) ?? []) {
      const det = detById.get(id)
      if (!det) continue
      if (r.isLive && det.status === 'terminated') out.push({ sheetRowId: r.rowId, detachmentId: id, kind: 'status', field: 'app_terminated', sheetValue: 'live', appValue: 'terminated' })
      else if (r.status === 'terminated' && det.status !== 'terminated') out.push({ sheetRowId: r.rowId, detachmentId: id, kind: 'status', field: 'sheet_terminated', sheetValue: 'terminated', appValue: det.status })
    }
  }
  for (const d of dets) {
    // A sub whose main is linked is covered by that main's row (its figure is counted there), so it is not missing; a sub of an unlinked main still is.
    const main = d.parent_detachment_id ? detById.get(d.parent_detachment_id) : undefined
    // A main that has ended no longer pools its sub (pools.ts), so it covers nothing.
    // Covered only when the main's row is one the headcount pass above actually compares: trusted (in this read, Row ID held once) and live.
    const coveredByMain = !!main && isLiveDetachment({ status: main.status, end_date: main.end_date ?? null }, todayPht) && comparedDets.has(main.id) && isLiveDetachment({ status: d.status, end_date: d.end_date ?? null }, todayPht)
    if (d.status === 'operational' && !linkedDets.has(d.id) && !coveredByMain) out.push({ sheetRowId: null, detachmentId: d.id, kind: 'status', field: 'missing_from_sheet', sheetValue: null, appValue: 'operational' })
  }
  const present = new Set(rows.flatMap((r) => (r.rowId ? [r.rowId] : [])))
  for (const rowId of new Set(links.filter((l) => l.detachment_id).map((l) => l.sheet_row_id))) {
    if (!present.has(rowId)) out.push({ sheetRowId: rowId, detachmentId: null, kind: 'status', field: 'row_gone', sheetValue: null, appValue: null })
  }
  return out
}
