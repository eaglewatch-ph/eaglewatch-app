// Pure rules behind ManagedCombobox: which value is emitted, how a label is matched, how a rename
// reshapes the list, and where the selection goes after an undo. No React, no toasts, no I/O, so each
// rule can be pinned on its own (__tests__/components/managed-combobox-selection.test.ts).
import { normalizeOptionLabel, sameOptionLabel } from '@/lib/option-lists/registry'
import type { ManagedOption, RenameOutcome, UndoOutcome } from '@/lib/option-lists/types'

export const byLabel = (a: ManagedOption, b: ManagedOption) =>
  a.label.toLowerCase().localeCompare(b.label.toLowerCase())

/** Orders a list. The host may pass its own to ManagedCombobox (default: `byLabel`). */
export type SortItems = (a: ManagedOption, b: ManagedOption) => number

/** For a list that keeps an admin-chosen order: `sortOrder` first, then the label. */
export const bySortOrderThenLabel: SortItems = (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || byLabel(a, b)

/** What a row emits when picked: the id for id-kind, the label otherwise. */
export const valueOf = (isId: boolean, o: ManagedOption) => (isId ? o.id : o.label)

/** Label kind: a case/whitespace variant of a listed label is the listed label. Id kind: unchanged. */
export function canonicalValue(options: ManagedOption[], isId: boolean, v: string): string {
  return isId ? v : (options.find((o) => sameOptionLabel(o.label, v))?.label ?? v)
}

/** The emitted value for a raw one: label kind resolves a variant to the list's spelling. */
export function resolveEmitted(items: ManagedOption[], isId: boolean, rawValue: string): string {
  return isId ? rawValue : (items.find((o) => sameOptionLabel(o.label, rawValue))?.label ?? rawValue)
}

/** The list entry the emitted value points at, if any. */
export function findSelected(items: ManagedOption[], isId: boolean, emitted: string): ManagedOption | null {
  return isId ? (items.find((o) => o.id === emitted) ?? null) : (items.find((o) => o.label === emitted) ?? null)
}

/** Is `o` the entry `current` (an emitted value) points at? */
export function isOptionSelected(isId: boolean, current: string, o: ManagedOption): boolean {
  return isId ? current === o.id : current !== '' && sameOptionLabel(current, o.label)
}

/** Is `typed` (already normalised) not the label of any entry? Then Add / Use may be offered. */
export function hasNoExactLabel(items: ManagedOption[], typed: string): boolean {
  return typed !== '' && !items.some((o) => sameOptionLabel(o.label, typed))
}

/** The entries whose label contains the normalised, lower-cased query (all of them when it is empty). */
export function filterByQuery(items: ManagedOption[], loweredQuery: string): ManagedOption[] {
  return loweredQuery ? items.filter((o) => o.label.toLowerCase().includes(loweredQuery)) : items
}

/** The query as it is matched and created: trimmed and whitespace-collapsed. */
export const typedQuery = (query: string) => normalizeOptionLabel(query)

/** How a successful rename (or merge) reshapes the list. A merge folds `o` into the result's entry. */
export function applyRename(items: ManagedOption[], o: ManagedOption, res: RenameOutcome, sort: SortItems = byLabel): ManagedOption[] {
  // A relabel can move the entry (label order) or leave it (sortOrder order): either way the list is re-sorted.
  if (!res.merged) return items.map((x) => (x.id === o.id ? { ...x, label: res.option.label } : x)).sort(sort)
  const moved = res.affected
  const hasTarget = items.some((x) => x.id === res.option.id)
  const next = items
    .filter((x) => x.id !== o.id)
    .map((x) => (x.id === res.option.id ? { ...x, count: (x.count ?? 0) + moved } : x))
  return hasTarget ? next : [...next, { ...res.option, count: moved }].sort(sort)
}

/** What this tab's change did to the emitted value: just before and just after it. */
export type ChangeContext = { before: string; after: string }

/**
 * Where the selection goes after an undo, or null to leave it. Rule 1: this tab moved it (ctx), so only
 * that decides: it goes back if it is still where the change left it. Rule 2: the change did not move
 * it here, but the record this form edits was restored, so the field follows that record.
 */
export function selectionAfterUndo(args: {
  isId: boolean
  current: string
  ctx: ChangeContext | undefined
  boundRecord: { table: string; id: string } | undefined
  out: UndoOutcome
  items: ManagedOption[]
}): { value: string; option: ManagedOption } | null {
  const { isId, current, ctx, boundRecord, out, items } = args
  const same = (a: string, b: string) => (isId ? a === b : sameOptionLabel(a, b))
  let restoreTo: string | null = null
  if (ctx && ctx.before !== ctx.after) {
    if (same(current, ctx.after)) restoreTo = ctx.before
  } else if (boundRecord && out.restoredIds[boundRecord.table]?.includes(boundRecord.id)) {
    const pointsAtResult = isId ? current === out.optionId : out.toLabel !== null && sameOptionLabel(current, out.toLabel)
    if (pointsAtResult) restoreTo = isId ? (out.sourceId ?? out.optionId) : out.fromLabel
  }
  if (restoreTo === null || same(restoreTo, current)) return null
  const target = restoreTo
  const known = items.find((o) => (isId ? o.id === target : sameOptionLabel(o.label, target)))
  return { value: restoreTo, option: known ?? { id: out.sourceId ?? out.optionId ?? '', label: out.fromLabel } }
}
