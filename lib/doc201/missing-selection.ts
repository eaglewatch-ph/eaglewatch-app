// lib/doc201/missing-selection.ts
//
// The Missing tab's use of the shared per-document selection (lib/doc201/doc-selection.ts). That tab counts REQUIRED document types
// (document_types.is_required), not grid columns, so each type has to be mapped onto the selection's vocabulary:
//   - a type whose key is a grid document counts under that grid key (`security_license` is the grid's LESC, the one name that differs);
//   - a required type with no grid column (anything an admin marks required later) is governed by the selection's `other` flag.
// Client-safe and pure: the panel, its CSV and the tests share it.

import { DOC201_DOC_KEYS, DOC201_GRID_KEYS, DOC201_LESC_KEY, type Doc201GridKey } from './expiry'
import { DOC201_FULL_SELECTION, type Doc201DocSelection } from './doc-selection'
import type { MissingByDetachment, MissingByType } from '@/lib/employees/missing-docs'

/** document_types.key of the security licence; the grid calls it `lesc`. */
export const MISSING_LESC_TYPE_KEY = 'security_license'

const DOC_KEY_SET = new Set<string>(DOC201_DOC_KEYS)

/** The grid document a required type is counted under, or null for a type with no grid column. */
export function gridKeyForTypeKey(typeKey: string): Doc201GridKey | null {
  if (typeKey === MISSING_LESC_TYPE_KEY) return DOC201_LESC_KEY
  return DOC_KEY_SET.has(typeKey) ? (typeKey as Doc201GridKey) : null
}

/** Whether the selection counts a required type. */
export function typeInSelection(typeKey: string, sel: Doc201DocSelection): boolean {
  const grid = gridKeyForTypeKey(typeKey)
  return grid ? sel.keys.includes(grid) : sel.other
}

/** The selection control's rows that mean something here: grid documents with no required type, and "Other" when no required type is
 *  outside the grid, are hidden rather than given invented semantics. */
export function missingControlAvailability(typeKeys: readonly string[]): { hideKeys: Doc201GridKey[]; hideOther: boolean } {
  const present = new Set(typeKeys.map(gridKeyForTypeKey))
  return {
    hideKeys: DOC201_GRID_KEYS.filter((k) => !present.has(k)),
    hideOther: !present.has(null),
  }
}

/** The per-type coverage rows the selection counts. `typeKeyById` maps document_types.id -> key. */
export function selectMissingByType(
  rows: readonly MissingByType[], typeKeyById: Readonly<Record<string, string>>, sel: Doc201DocSelection,
): MissingByType[] {
  return rows.filter((r) => typeInSelection(typeKeyById[r.typeId] ?? '', sel))
}

/**
 * The by-detachment ranking recounted over the selected types only: `missing` is the sum of the selected types' gaps, `perType` keeps only
 * them, detachments left with nothing are dropped (this is a "who needs attention" ranking), and the order is the loader's own (missing
 * desc, then guards desc). `hidden` is how many detachments the selection removed.
 */
export function selectMissingByDetachment<T extends MissingByDetachment>(
  rows: readonly T[], typeKeyById: Readonly<Record<string, string>>, sel: Doc201DocSelection,
): { rows: T[]; hidden: number } {
  const out: T[] = []
  for (const r of rows) {
    const perType: Record<string, number> = {}
    let missing = 0
    for (const [typeId, n] of Object.entries(r.perType)) {
      if (!typeInSelection(typeKeyById[typeId] ?? '', sel)) continue
      perType[typeId] = n
      missing += n
    }
    if (missing > 0) out.push({ ...r, missing, perType })
  }
  out.sort((a, b) => b.missing - a.missing || b.guards - a.guards)
  return { rows: out, hidden: rows.length - out.length }
}

/**
 * The selection the Missing tab acts on. The control hides grid documents (and "Other") that mean nothing here, so the user can neither
 * see nor undo their ticks. Only two cases need an answer the user could not give:
 *   - every OFFERED document is ticked (hidden ones ignored): that is "All documents" whatever the hidden ticks say, so it becomes the
 *     full selection (no `?types=`, not "filtered");
 *   - none of the OFFERED documents is ticked (a selection remembered from the Overview that holds only hidden documents): there would be
 *     nothing to count, so every offered document is ticked instead of opening on an empty compliance view.
 * Any other selection is a real narrowing and is returned UNCHANGED: hidden ticks stay as the user left them, so a preset or pasted
 * `?types=` link keeps meaning exactly what it says in its downloads, file suffix and URL.
 */
export function effectiveMissingSelection(
  sel: Doc201DocSelection, avail: { hideKeys: readonly Doc201GridKey[]; hideOther: boolean },
): Doc201DocSelection {
  const offered = DOC201_GRID_KEYS.filter((k) => !avail.hideKeys.includes(k))
  const tickedCount = offered.filter((k) => sel.keys.includes(k)).length + (!avail.hideOther && sel.other ? 1 : 0)
  const offeredCount = offered.length + (avail.hideOther ? 0 : 1)
  if (tickedCount === 0 || tickedCount === offeredCount) return DOC201_FULL_SELECTION
  return sel
}
