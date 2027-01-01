// What the app and the job-specs sheet say about one client's sites: the values offered in the client's editor, who follows on a save and
// where the sheet differs. Pure and client-safe.
import { noneValue, fieldDef, type ImportField } from '@/lib/master-sheet/fields'
import { trustedSheetRows, type LinkRow } from '@/lib/master-sheet/import-plan'
import type { SheetRow } from '@/lib/master-sheet/types'
import { REQUIREMENT_UNITS, type RequirementColumn, type RequirementUnitId, type RequirementValues } from './fields'
import { toRequirementValues } from './resolve'

/** One unit's columns only (lady guard holds the flag and the height). */
export type UnitValue = Partial<RequirementValues>
export type SiteRef = { id: string; name: string }
export type DetachmentRequirementRow = SiteRef & { client_id: string | null } & RequirementValues

export type UnitFacts = {
  /** The sites' own values, one entry per distinct value. */
  own: { value: UnitValue; detachments: SiteRef[] }[]
  /** Sites with no own value. */
  following: number
  /** `none`: the sites whose sheet cell says N/A (counted in `count`). */
  sheet: { value: UnitValue; count: number; none: SiteRef[] }[]
  suggestion: UnitValue | null
}

const columnsOf = (unit: RequirementUnitId): RequirementColumn[] => REQUIREMENT_UNITS.find((u) => u.id === unit)!.columns

// The save function's text comparison: `lower(btrim(regexp_replace(x, '\s+', ' ', 'g')))`. ASCII space only, on purpose: Postgres does not
// count a non-breaking space, and JavaScript's \s and trim() do, which would promise a follow the database will not make.
const norm = (v: unknown): string => String(v ?? '').replace(/[ \t\n\v\f\r]+/g, ' ').replace(/^ | $/g, '').toLowerCase()

/** The same equality as `save_client_requirements`: an unset value equals nothing; heights count only under a lady-guard Yes. */
export function sameValue(unit: RequirementUnitId, a: UnitValue, b: UnitValue): boolean {
  const lead = columnsOf(unit)[0]
  const x = a[lead] ?? null
  const y = b[lead] ?? null
  if (x === null || y === null) return false
  if (typeof x === 'number' || typeof y === 'number') return Number(x) === Number(y)
  if (typeof x === 'boolean') return x === y && (unit !== 'lady_guard' || !x || norm(a.lg_height_req) === norm(b.lg_height_req))
  return norm(x) === norm(y)
}

/** A value the save accepts: a mistyped number is shown, never offered. */
export function isUsable(unit: RequirementUnitId, v: UnitValue): boolean {
  if (unit === 'ojt_days') return Number.isInteger(v.ojt_days) && v.ojt_days! >= 0 && v.ojt_days! <= 60
  if (unit === 'min_years_experience') return (v.min_years_experience ?? -1) >= 0
  return true
}

const unitValue = (unit: RequirementUnitId, values: RequirementValues): UnitValue => {
  const out = Object.fromEntries(columnsOf(unit).map((c) => [c, values[c]])) as UnitValue
  if (unit === 'lady_guard' && out.lady_guard_required !== true) out.lg_height_req = null
  return out
}

/** Each linked site's sheet row, under the import's trust rule. */
export function sheetRowsByDetachment(rows: SheetRow[], links: LinkRow[]): Map<string, SheetRow> {
  const byId = new Map(trustedSheetRows(rows).map((r) => [r.rowId, r]))
  return new Map(links.flatMap((l) => {
    const row = byId.get(l.sheet_row_id)
    return l.detachment_id && row ? [[l.detachment_id, row] as const] : []
  }))
}

/** What the sheet says for one unit: undefined = blank (never evidence); `none` = the cell says N/A. IOT has no sheet column. */
function sheetValue(unit: RequirementUnitId, row: SheetRow, uniformCanon: (v: string) => string): { value: UnitValue; none: boolean } | undefined {
  if (unit === 'iot_required') return undefined
  if (unit === 'lady_guard') {
    const required = row.specs.ladyGuardRequired
    if (required === null) return undefined
    return { value: { lady_guard_required: required, lg_height_req: required ? row.specs.heightLg : null }, none: !required }
  }
  const field = unit as ImportField
  let v = fieldDef(field).sheet(row)
  const none = v === undefined && !!row.specs.none?.includes(field)
  if (none) v = unit === 'ojt_allowance' || unit === 'ppe_exposed' ? false : noneValue(field)
  if (v === undefined) return undefined
  return { value: { [unit]: unit === 'uniform_type' && typeof v === 'string' ? uniformCanon(v) : v }, none }
}

/** Facts per unit over one client's ACTIVE detachments. A value is suggested only when every value on both sides is the same one. */
export function buildUnitFacts(
  dets: DetachmentRequirementRow[],
  sheetByDetachment: Map<string, SheetRow>,
  uniformCanon: (v: string) => string,
): Record<RequirementUnitId, UnitFacts> {
  const out = {} as Record<RequirementUnitId, UnitFacts>
  for (const { id: unit, columns } of REQUIREMENT_UNITS) {
    const facts: UnitFacts = { own: [], following: 0, sheet: [], suggestion: null }
    for (const det of dets) {
      const site = { id: det.id, name: det.name }
      if (det[columns[0]] === null) facts.following += 1
      else {
        const value = unitValue(unit, det)
        const group = facts.own.find((g) => sameValue(unit, g.value, value))
        if (group) group.detachments.push(site)
        else facts.own.push({ value, detachments: [site] })
      }
      const row = sheetByDetachment.get(det.id)
      const said = row && sheetValue(unit, row, uniformCanon)
      if (!said) continue
      let group = facts.sheet.find((g) => sameValue(unit, g.value, said.value))
      if (!group) facts.sheet.push((group = { value: said.value, count: 0, none: [] }))
      group.count += 1
      if (said.none) group.none.push(site)
    }
    facts.own.sort((a, b) => b.detachments.length - a.detachments.length)
    facts.sheet.sort((a, b) => b.count - a.count)
    const found = [...facts.own, ...facts.sheet].map((g) => g.value).filter((v) => isUsable(unit, v))
    if (found.length && found.every((v) => sameValue(unit, found[0], v))) facts.suggestion = found[0]
    out[unit] = facts
  }
  return out
}

/** The units where every linked sheet row agrees on a value other than the client's. */
export function sheetDiffers(facts: Record<RequirementUnitId, UnitFacts>, client: RequirementValues): RequirementUnitId[] {
  return REQUIREMENT_UNITS.filter(({ id, columns }) => {
    const said = facts[id].sheet.map((g) => g.value).filter((v) => isUsable(id, v))
    if (client[columns[0]] === null || !said.length || !said.every((v) => sameValue(id, said[0], v))) return false
    // Education is a set to the importer, so a different order is not a difference.
    if (id === 'education_req') return !fieldDef(id).equals(said[0].education_req!, client.education_req)
    return !sameValue(id, said[0], client)
  }).map((u) => u.id)
}

/** What saving `client` does to one unit, as the save function decides it. */
export function unitEffect(unit: RequirementUnitId, facts: UnitFacts, client: RequirementValues, follow: boolean) {
  const value = toRequirementValues(client)
  const same = facts.own.filter((g) => sameValue(unit, g.value, value)).flatMap((g) => g.detachments)
  const other = facts.own.filter((g) => !sameValue(unit, g.value, value)).flatMap((g) => g.detachments)
  return {
    same,
    applies: facts.following + (follow ? same.length : 0),
    keep: follow ? other : [...other, ...same],
  }
}
