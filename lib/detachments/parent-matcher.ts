// Suggested main / sub groupings: pairs a scope-qualified detachment ("Accenture Cyber Park ADHOC") with the
// base detachment it augments ("Accenture Cyber Park"). Pure; the DB loader is grouping-suggestions.ts.
//
// The rule (spec §7 item 3): a candidate SUB is a live, unlinked, non-main-office row whose name carries exactly ONE
// scope qualifier (adhoc, augmentation, annex, ...). Its base name is the token list minus that qualifier, after
// numeral normalisation ("Two" and "2" are the same). A MAIN is a live, non-sub, non-main-office row with NO scope
// qualifier whose normalised tokens equal that base, in the same company and area (the pool-integrity trigger's rule).
// A main that already has other subs still matches. Nothing is ever linked from here: it only suggests.

import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { SCOPE_QUALIFIERS, normalizeNumeralToken, tokenize } from './similar-names'

export type ParentCandidate = {
  id: string
  name: string
  client_id: string | null
  area: string | null
  status: string
  end_date: string | null
  parent_detachment_id: string | null
  is_main_office: boolean
}

export type SuggestedPair = { mainId: string; subId: string; mainName: string; subName: string; qualifier: string }

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)

/** Live = an active status that has not expired by time (an `operational` row past its end_date is not live). */
function isLive(r: ParentCandidate, today: string): boolean {
  return ACTIVE.has(r.status) && (r.end_date == null || r.end_date >= today)
}

/** Normalised token list as one comparable string. Order is kept: "Cyber Park" is not "Park Cyber". */
function baseKey(tokens: readonly string[]): string {
  return tokens.map(normalizeNumeralToken).join(' ')
}

export function findParentPairs(rows: readonly ParentCandidate[], today: string): SuggestedPair[] {
  // Mains, indexed by company | area | base name.
  const mains = new Map<string, ParentCandidate[]>()
  const subs: Array<{ row: ParentCandidate; qualifier: string; key: string }> = []

  for (const r of rows) {
    if (!r.client_id || r.is_main_office || !isLive(r, today)) continue
    const tokens = tokenize(r.name)
    const qualifiers = tokens.filter((t) => SCOPE_QUALIFIERS.has(t))
    const scope = `${r.client_id}|${r.area ?? ''}|`
    if (qualifiers.length === 0) {
      // A main must itself be a root: a sub cannot head a group (one level only).
      if (r.parent_detachment_id) continue
      const key = scope + baseKey(tokens)
      const list = mains.get(key)
      if (list) list.push(r)
      else mains.set(key, [r])
    } else if (qualifiers.length === 1 && !r.parent_detachment_id) {
      const qualifier = qualifiers[0]
      const idx = tokens.indexOf(qualifier)
      subs.push({ row: r, qualifier, key: scope + baseKey([...tokens.slice(0, idx), ...tokens.slice(idx + 1)]) })
    }
  }

  const out: SuggestedPair[] = []
  for (const s of subs) {
    for (const m of mains.get(s.key) ?? []) {
      if (m.id === s.row.id) continue
      out.push({ mainId: m.id, subId: s.row.id, mainName: m.name, subName: s.row.name, qualifier: s.qualifier })
    }
  }
  return out.sort((x, y) =>
    x.mainName.localeCompare(y.mainName) || x.subName.localeCompare(y.subName) ||
    (x.mainId < y.mainId ? -1 : x.mainId > y.mainId ? 1 : x.subId < y.subId ? -1 : x.subId > y.subId ? 1 : 0))
}
