// components/admin/queue-page/bulk-selection.ts
//
// Pure contract + helpers for the queue-page shell's bulk engine. No React /
// DOM so it is unit-testable and importable from server actions if needed.
//
// THE INVARIANT: "select all N matching" must never serialize an N-length
// UUID array (Vercel truncates long URLs / request bodies; see CLAUDE.md).
// Filter-mode therefore carries an opaque, consumer-defined `filter` that the
// server re-resolves into the row set in ONE statement, plus a small
// `excludedIds` list for "select-all-then-untick-a-few".

/** Opaque, consumer-defined serialized filter. The shell round-trips it
 *  untouched; only the consumer's server action interprets it. */
export type SerializedFilter = Record<string, string | number | boolean | string[] | null>

/** What gets handed to a bulk action's `onBulk`. */
export type BulkSelection =
  | { mode: 'ids'; ids: string[] }
  | { mode: 'filter'; filter: SerializedFilter; excludedIds: string[] }

/**
 * The progress reporter a batched bulk action receives (only when it sets `progressLabel`).
 * Call `progress.preparing()` while resolving the work (the bar shows "Preparing…"), then
 * `progress(done, total)` with real counts. The phase is explicit: a real run whose total is 0
 * reads "<label> 0 / 0…", never "Preparing…".
 */
export type BulkProgress = ((done: number, total: number) => void) & { preparing: () => void }

/** Opaque token a consumer returns so the result panel can offer Undo; the
 *  consumer's `onUndo` re-applies the reverse batch server-side. */
export type BulkUndo = { token: string; label?: string }

/** A bulk action result. Superset of the legacy `{ok}|{ok,error}` shape:
 *  `applied`/`skipped`/`warnings`/`undo` are optional so existing consumers
 *  returning a bare `{ ok: true }` keep type-checking with zero churn.
 *  `skipped[].label` is the human row identity (e.g. "DELA CRUZ, J. (90003)") —
 *  the result dialog prefers it over the raw row id; supply it whenever the
 *  consumer can resolve one. `warnings[]` is a distinct, more serious bucket:
 *  rows the action *believed* it applied but a post-apply re-read shows did NOT
 *  actually take effect (e.g. an Assignment Order was filed but the guard's
 *  detachment never changed). Consumers must surface warnings prominently
 *  rather than reporting a silent success. `applied` should count only the
 *  rows verified to have taken effect. */
export type BulkResult =
  | {
      ok: true
      /** A consumer's own confirm dialog was dismissed: nothing ran and the shell keeps the selection as it was
       *  (no clear, no result panel). A zero-row apply is `{ ok: true, applied: 0 }` and still clears. */
      cancelled?: true
      applied?: number
      /** `href`: where the result dialog sends the admin to look at / finish the row (rendered as a link). */
      skipped?: { id: string; reason: string; label?: string; href?: string }[]
      warnings?: { id: string; reason: string; label?: string; href?: string }[]
      /** Override the result dialog's warnings heading / help for an action whose warnings are not the
       *  default "filed but not applied — Undo and retry" kind (Guard Movements has no Undo). Both optional;
       *  absent → the dialog's existing copy. */
      warningsTitle?: string
      warningsHelp?: string
      undo?: BulkUndo
    }
  | { ok: false; error: string }

/** What a `recountSelection` resolves to: the count, or `{ error }` — a DEFINITIVE, user-facing reason the selection
 *  cannot be counted or run (e.g. "too many rows match; refine the filter"). The confirm dialog shows that text,
 *  keeps Confirm disabled and offers no Retry (retrying cannot help). A genuine failure (network, a rejected
 *  action) still REJECTS and gets the generic alert + Retry. Plain numbers keep working: other consumers are
 *  unchanged. The `error` must be a fixed, safe string — never a caught exception's text. */
export type RecountSelectionResult = number | { error: string }

/** Consumer-supplied descriptor that ENABLES the "select all N matching"
 *  escalation + filter-mode. Omit it (the 3 legacy consumers) → ids-mode only,
 *  no banner, behavior identical to today. */
export type SelectAllMatchingConfig = {
  /** total rows matching the current filter across all sections. */
  totalMatching: number
  /** opaque serialized filter the consumer's server action re-resolves. */
  filter: SerializedFilter
  /** human-readable summary for the confirm dialog (e.g. "Status: Active · Area: NCR"). */
  filterSummary: string
  /** noun for copy ("guard" / "detachment"); default "item". */
  noun?: string
  /** optional server re-count for commit-time live count (spec §7.2). When
   *  omitted, the dialog shows the captured `totalMatching` minus excluded.
   *  It ignores the exclusions, so prefer `recountSelection`. A rejection BLOCKS Confirm (Retry) — the dialog
   *  never falls back to the captured count. */
  recount?: (filter: SerializedFilter) => Promise<number>
  /** Counts the REAL selection (filter matches minus only the exclusions that still match). Takes precedence
   *  over `recount`; same fail-closed rule. */
  recountSelection?: (selection: BulkSelection) => Promise<RecountSelectionResult>
  /** selections larger than this require a typed-count confirm. Default 25. */
  confirmThreshold?: number
  /** What the shell compares to decide the captured selection no longer describes the page: when it changes
   *  (or `selectAllMatching` disappears) while in select-all mode, the shell CLEARS the selection. Default:
   *  key-sorted JSON of `filter`. A consumer whose `filter` carries non-membership params (a sort, a page)
   *  passes a key built from membership params only, so re-sorting keeps the selection. A plain string: no
   *  functions cross the RSC boundary. */
  membershipKey?: string
}

export const DEFAULT_BULK_CONFIRM_THRESHOLD = 25

/** Key-sorted JSON of a serialized filter: equal filters give equal strings whatever their key order. */
export function stableFilterKey(filter: SerializedFilter): string {
  const sorted: Record<string, unknown> = {}
  for (const k of Object.keys(filter).sort()) sorted[k] = filter[k]
  return JSON.stringify(sorted)
}

/** What the shell compares to decide select-all no longer describes the page (see
 *  `SelectAllMatchingConfig.membershipKey`). */
export function selectAllMembershipKey(cfg: Pick<SelectAllMatchingConfig, 'filter' | 'membershipKey'>): string {
  return cfg.membershipKey ?? stableFilterKey(cfg.filter)
}

type SelectionState = {
  mode: 'ids' | 'filter'
  ids: string[]
  totalMatching: number
  excludedIds: string[]
}

/** Count the user perceives as "selected". ids-mode = picked ids; filter-mode
 *  = everything matching minus the ones they unticked (floored at 0). */
export function effectiveSelectionCount(s: SelectionState): number {
  if (s.mode === 'ids') return s.ids.length
  return Math.max(0, s.totalMatching - s.excludedIds.length)
}

/** Build the descriptor sent to the server. Filter-mode deliberately drops the
 *  id array — the whole point of the contract. */
export function buildBulkSelection(
  s: Pick<SelectionState, 'mode' | 'ids' | 'excludedIds'> & { filter: SerializedFilter },
): BulkSelection {
  if (s.mode === 'ids') return { mode: 'ids', ids: s.ids }
  return { mode: 'filter', filter: s.filter, excludedIds: s.excludedIds }
}

/** Convenience for consumers that only ever operate in ids-mode: returns the
 *  id array, or null in filter-mode (where no client-side array exists). */
export function bulkSelectionIds(sel: BulkSelection): string[] | null {
  return sel.mode === 'ids' ? sel.ids : null
}

/** "{n} {noun}" with a naive plural 's' (e.g. "1 guard" / "3 guards"). Shared
 *  by the bulk dialogs so the count copy stays consistent. */
export function pluralize(noun: string, n: number): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}
