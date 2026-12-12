import { normalizeSite } from '@/lib/idof-import/match'
import type { LinkRow } from './import-plan'
import type { SheetRow } from './types'

export type PairDetachment = { id: string; name: string; status: string; parent_detachment_id: string | null; is_main_office: boolean | null }

export type PairSuggestion = {
  sheetRowId: string
  sheetName: string
  /** exact = exactly one eligible app detachment fits by name (safe for bulk confirm); maybe = staff must choose. */
  confidence: 'exact' | 'maybe'
  candidates: { id: string; name: string }[]
}

const tokens = (s: string) => new Set(normalizeSite(s).split(' ').filter((t) => t.length > 1))
function overlap(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let hit = 0
  for (const t of a) if (b.has(t)) hit++
  return hit / (a.size + b.size - hit)
}

/**
 * Suggestions for live sheet rows that have a trustworthy Row ID and no link yet. A Row ID held twice is excluded (both rows).
 * `exact` needs ONE eligible detachment with the same normalised name and no other live sheet row with that name. A name containing `/` is a
 * combined row (it covers several app sites): never `exact`, always `maybe`, with the unique whole-name match first, then each part's unique
 * exact match, then token overlap (up to 5). Already-linked and terminated detachments are never suggested. A row with ANY link is not suggested.
 */
export function suggestPairs(rows: SheetRow[], dets: PairDetachment[], links: LinkRow[]): PairSuggestion[] {
  const linked = new Set(links.map((l) => l.detachment_id).filter((x): x is string => !!x))
  const linkedRows = new Set(links.map((l) => l.sheet_row_id))
  const idCount = new Map<string, number>()
  for (const r of rows) if (r.rowId) idCount.set(r.rowId, (idCount.get(r.rowId) ?? 0) + 1)
  const nameCount = new Map<string, number>()
  for (const r of rows) if (r.isLive) nameCount.set(normalizeSite(r.name), (nameCount.get(normalizeSite(r.name)) ?? 0) + 1)

  const eligible = dets.filter((d) => d.status !== 'terminated' && !linked.has(d.id))

  const out: PairSuggestion[] = []
  for (const r of rows) {
    if (!r.isLive || !r.rowId || linkedRows.has(r.rowId) || (idCount.get(r.rowId) ?? 0) !== 1) continue
    const norm = normalizeSite(r.name)
    const same = eligible.filter((d) => normalizeSite(d.name) === norm)
    if (r.name.includes('/')) {
      // The slash check comes BEFORE the whole-name branch: a combined row is never bulk-confirmable.
      const cands: { id: string; name: string }[] = []
      const add = (d: PairDetachment) => { if (!cands.some((c) => c.id === d.id)) cands.push({ id: d.id, name: d.name }) }
      if (same.length === 1) add(same[0])
      for (const part of r.name.split('/')) {
        const pn = normalizeSite(part)
        const hit = pn ? eligible.filter((d) => normalizeSite(d.name) === pn) : []
        if (hit.length === 1) add(hit[0])
      }
      const tk = tokens(r.name)
      eligible.map((d) => ({ d, s: overlap(tk, tokens(d.name)) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s || a.d.name.localeCompare(b.d.name)).forEach((x) => add(x.d))
      out.push({ sheetRowId: r.rowId, sheetName: r.name, confidence: 'maybe', candidates: cands.slice(0, 5) })
      continue
    }
    // A name that normalises to nothing ("(North)") matches by emptiness, not by name: never exact, so the daily check cannot auto-pair it.
    if (norm !== '' && same.length === 1 && (nameCount.get(norm) ?? 0) === 1) {
      out.push({ sheetRowId: r.rowId, sheetName: r.name, confidence: 'exact', candidates: [{ id: same[0].id, name: same[0].name }] })
      continue
    }
    const t = tokens(r.name)
    const ranked = eligible
      .map((d) => ({ d, s: overlap(t, tokens(d.name)) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s || a.d.name.localeCompare(b.d.name))
      .slice(0, 3)
      .map((x) => ({ id: x.d.id, name: x.d.name }))
    const candidates = [...same.map((d) => ({ id: d.id, name: d.name })), ...ranked.filter((x) => !same.some((d) => d.id === x.id))].slice(0, 3)
    out.push({ sheetRowId: r.rowId, sheetName: r.name, confidence: 'maybe', candidates })
  }
  return out.sort((a, b) => (a.confidence === b.confidence ? a.sheetName.localeCompare(b.sheetName) : a.confidence === 'exact' ? -1 : 1))
}

/**
 * What the sheet owner must fix before a row can be paired: a blank (live) Row ID, a Row ID repeated anywhere in the sheet (a live row
 * sharing an id with a terminated row is listed too: it is excluded from pairing and import the same way), and a Status the app does
 * not know (such a row is not live and not 'terminated').
 */
export function rowIdProblems(rows: SheetRow[]): { blank: SheetRow[]; duplicated: SheetRow[]; unreadableStatus: SheetRow[] } {
  const live = rows.filter((r) => r.isLive)
  const count = new Map<string, number>()
  for (const r of rows) if (r.rowId) count.set(r.rowId, (count.get(r.rowId) ?? 0) + 1)
  return {
    blank: live.filter((r) => !r.rowId),
    duplicated: live.filter((r) => r.rowId && (count.get(r.rowId) ?? 0) > 1),
    unreadableStatus: rows.filter((r) => !r.isLive && r.status !== 'terminated'),
  }
}

/** Plain text for the codes the definer RPCs raise. */
export function linkErrorText(error: { code?: string; message?: string } | null | undefined): string {
  const m = error?.message ?? ''
  if (error?.code === '42501') return 'You do not have permission to change sheet pairing.'
  if (error?.code === '23505') return 'That detachment is already paired to another sheet row.'
  if (m.includes('master_sheet_pair_bad_target')) return 'That detachment cannot be paired (it is terminated or no longer exists).'
  if (m.includes('master_sheet_row_not_in_latest_read')) return 'That sheet row is not in the latest read, or its Row ID is repeated. Read the sheet again.'
  if (m.includes('master_sheet_link_missing')) return 'That sheet row has no paired site (it may have just been unpaired). Refresh the page.'
  if (m.includes('master_sheet_link_changed')) return 'That pairing was changed by someone else. Refresh the page.'
  if (m.includes('master_sheet_link_exists')) return 'That sheet row already has a pairing or a skip (someone else changed it, or the page was out of date). Refresh the page.'
  if (m.includes('master_sheet_link_bad_input')) return 'Pairing needs a sheet row, a detachment or a reason.'
  return 'Could not save the pairing. Try again.'
}

/** Plain text for the codes apply_master_sheet_import raises. */
export function importErrorText(error: { code?: string; message?: string } | null | undefined): { error: string; stale?: true } {
  const m = error?.message ?? ''
  if (error?.code === '42501') return { error: 'You do not have permission to import from the sheet.' }
  if (m.includes('master_sheet_import_stale')) return { error: 'Sheet or app changed — preview again', stale: true }
  if (m.includes('master_sheet_import_used')) return { error: 'This preview was already applied or has expired — preview again', stale: true }
  if (m.includes('master_sheet_import_partial_group')) return { error: 'Lady guard and its height go together — tick both or neither.' }
  if (m.includes('master_sheet_import_bad_value')) return { error: 'One of the values is not allowed (for example OJT days over 60 or an inactive batch). Untick it and try again.' }
  if (m.includes('master_sheet_import_bad_')) return { error: 'The selection does not match the preview — preview again', stale: true }
  return { error: 'Could not apply the import. Try again.' }
}
