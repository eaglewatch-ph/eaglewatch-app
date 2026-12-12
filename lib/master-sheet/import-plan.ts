import { fieldDef, type FieldValue, type ImportField } from './fields'
import type { SheetRow } from './types'

export type LinkRow = { sheet_row_id: string; detachment_id: string | null; skip_reason: string | null }

export type DetachmentSpecRow = {
  id: string
  name: string
  /** A terminated detachment is no longer a target (the link survives termination, the import does not). */
  status?: string
  /** Location and client, only to tell same-named sites apart in the preview. */
  city?: string | null
  area?: string | null
  clients?: { name: string } | null
  batch_id: string | null
  reliever_ratio: string | null
  min_years_experience: number | null
  height_req: string | null
  lady_guard_required: boolean
  lg_height_req: string | null
  education_req: string | null
  uniform_type: string | null
  ppe_exposed: boolean | null
  ojt_allowance: boolean | null
  additional_req: string | null
  final_interview_by: string | null
  ojt_days: number | null
}

/** What tells two same-named sites apart: the location the detachment picker shows (city · area, else the client). Empty when there is none. */
export function siteDetail(d: { city?: string | null; area?: string | null; clients?: { name: string } | null }): string {
  return [d.city, d.area].map((p) => p?.trim()).filter(Boolean).join(' · ') || d.clients?.name?.trim() || ''
}

export type ImportChange = {
  field: ImportField
  /** What the sheet says (the batch NUMBER for batch_id). */
  sheet: FieldValue
  /** The value the RPC writes (the batch id for batch_id). */
  value: FieldValue
  app: unknown
  /** What the page shows for the app side when it differs from `app` (the batch NUMBER, not its id). */
  appShown?: unknown
  /** fill = the app is empty (ticked by default); change = the app differs (unticked by default). */
  kind: 'fill' | 'change'
  /** Members of one lady-guard unit share a group, a kind and one tick. */
  group: 'lg' | null
  /** Only on a lone lady_guard_required=true item (the height equalled the sheet, so it was not offered): the saved height the preview saw. */
  lgHeightApp?: unknown
}

export type ImportPreviewRow = {
  sheetRowId: string
  detachmentId: string
  name: string
  /** The app detachment the row is paired to (the sheet `name` can differ after a manual pairing). */
  detachmentName: string
  /** `siteDetail` of that detachment, so two same-named sites read differently. */
  detachmentDetail?: string
  changes: ImportChange[]
  errors: string[]
}

/** One checkbox: a single field, or the whole lady-guard group. */
export type PickUnit = { key: string; fields: ImportField[]; kind: 'fill' | 'change'; changes: ImportChange[] }

export function pickUnits(row: ImportPreviewRow): PickUnit[] {
  const units: PickUnit[] = []
  const lg = row.changes.filter((c) => c.group === 'lg')
  for (const c of row.changes) {
    if (c.group === 'lg') continue
    units.push({ key: c.field, fields: [c.field], kind: c.kind, changes: [c] })
  }
  if (lg.length) units.push({ key: 'lg', fields: lg.map((c) => c.field), kind: lg[0].kind, changes: lg })
  return units
}

/** The option list's own resolution (_option_list_resolve): a label, case/space-insensitive, then an old spelling, else the text as written. */
export function makeOptionCanon(values: { id: string; label: string }[], aliases: { option_id: string; alias_norm: string }[]): (v: string) => string {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()
  const byLabel = new Map(values.map((o) => [norm(o.label), o.label]))
  const labelById = new Map(values.map((o) => [o.id, o.label]))
  const byAlias = new Map(aliases.flatMap((a) => (labelById.has(a.option_id) ? [[a.alias_norm, labelById.get(a.option_id) as string] as const] : [])))
  return (v) => byLabel.get(norm(v)) ?? byAlias.get(norm(v)) ?? v
}

const empty = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '')

/**
 * Preview of what importing would change. Only linked LIVE rows (one preview row per linked site); a blank sheet cell never produces a change; equal values
 * (education as a set, text trimmed and case-insensitive) produce none; an unknown batch number is a row error, not a change.
 */
export function buildImportPreview(
  rows: SheetRow[],
  links: LinkRow[],
  dets: DetachmentSpecRow[],
  batches: { id: string; batch_number: number; active?: boolean }[],
  uniformCanon: (v: string) => string = (v) => v,
): ImportPreviewRow[] {
  const detById = new Map(dets.map((d) => [d.id, d]))
  // A sheet row can link several sites (a combined row): one preview row per site.
  const sitesBySheet = new Map<string, string[]>()
  for (const l of links) if (l.detachment_id) sitesBySheet.set(l.sheet_row_id, [...(sitesBySheet.get(l.sheet_row_id) ?? []), l.detachment_id])
  // A Row ID held twice in the read is not trusted: neither occurrence is previewed.
  const seen = new Map<string, number>()
  for (const r of rows) if (r.rowId) seen.set(r.rowId, (seen.get(r.rowId) ?? 0) + 1)
  const out: ImportPreviewRow[] = []

  for (const r of rows) {
    if (!r.isLive || !r.rowId || (seen.get(r.rowId) ?? 0) !== 1) continue
    for (const detId of sitesBySheet.get(r.rowId) ?? []) {
      const det = detById.get(detId)
      if (!det || det.status === 'terminated') continue
      const changes: ImportChange[] = []
      const errors = [...r.errors]

      const consider = (field: ImportField, sheet: FieldValue | undefined, group: 'lg' | null = null) => {
        if (sheet === undefined) return
        const def = fieldDef(field)
        const app = (det as Record<string, unknown>)[field]
        if (def.equals(sheet, app)) return
        changes.push({ field, sheet, value: sheet, app, kind: empty(app) ? 'fill' : 'change', group })
      }

      if (r.batch !== null) {
        const b = batches.find((x) => x.batch_number === r.batch && x.active !== false)
        if (!b) errors.push(`Batch ${r.batch} doesn't exist in the app`)
        else if (det.batch_id !== b.id) {
          const current = batches.find((x) => x.id === det.batch_id)
          changes.push({ field: 'batch_id', sheet: r.batch, value: b.id, app: det.batch_id, appShown: current?.batch_number ?? null, kind: det.batch_id ? 'change' : 'fill', group: null })
        }
      }
      for (const f of ['reliever_ratio', 'min_years_experience', 'height_req', 'education_req', 'uniform_type', 'ppe_exposed', 'ojt_allowance', 'additional_req', 'final_interview_by', 'ojt_days'] as ImportField[]) {
        const v = fieldDef(f).sheet(r)
        consider(f, f === 'uniform_type' && typeof v === 'string' ? uniformCanon(v) : v)
      }

      // Lady-guard group (B5/C1): a written LG height => flag true + that height (members that differ); N/A => flag false only.
      const lgStart = changes.length
      if (r.specs.ladyGuardRequired === true) {
        consider('lady_guard_required', true, 'lg')
        consider('lg_height_req', r.specs.heightLg ?? undefined, 'lg')
      } else if (r.specs.ladyGuardRequired === false && det.lady_guard_required !== false) {
        changes.push({ field: 'lady_guard_required', sheet: false, value: false, app: det.lady_guard_required, kind: 'change', group: 'lg' })
      }
      const lgMembers = changes.slice(lgStart)
      const flagOn = lgMembers.find((m) => m.field === 'lady_guard_required' && m.value === true)
      if (flagOn && !lgMembers.some((m) => m.field === 'lg_height_req')) flagOn.lgHeightApp = det.lg_height_req ?? null
      if (lgMembers.length) {
        // one unit, one kind: fill only when the flag is off AND there is no LG height yet
        const unitKind = r.specs.ladyGuardRequired === true && det.lady_guard_required === false && empty(det.lg_height_req) ? 'fill' : 'change'
        for (const m of lgMembers) m.kind = unitKind
      }

      if (changes.length || errors.length) out.push({ sheetRowId: r.rowId, detachmentId: det.id, name: r.name, detachmentName: det.name, detachmentDetail: siteDetail(det), changes, errors })
    }
  }
  return out
}

/** The server-owned preview items: what the RPC checks every pick against (old = the app's value at preview time). */
export function toPreviewItems(rows: ImportPreviewRow[]) {
  return rows.flatMap((row) =>
    row.changes.map((c) => ({
      sheet_row_id: row.sheetRowId,
      detachment_id: row.detachmentId,
      field: c.field,
      old: c.app ?? null,
      new: c.value,
      group: c.group,
      ...(c.lgHeightApp !== undefined ? { lg_height_app: c.lgHeightApp } : {}),
    })),
  )
}
