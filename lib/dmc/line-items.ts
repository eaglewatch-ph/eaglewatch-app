// Per-guard hours snapshot written into `dmc_line_items` when a DMC is
// generated or regenerated (migration 20260529030200_dmc_line_items.sql).
//
// ─── DECISION 2026-08-27 — KEEP the snapshot ────────────────────────────────
// The table is write-only today (no `.select()` anywhere in app source) and
// prod holds just 5 rows against 1 `dmc_documents` row, which reads like dead
// weight. It is not — that ratio is 1 chart × 5 guards, i.e. 100% coverage of
// a barely-adopted feature, not a half-broken write path. Reasons to keep it:
//
//  * A DMC is a document of record a CLIENT signs, and the numbers on it are
//    re-derived from live DTR every time (`buildDmcProps`). Correct a sound-off
//    after the client signs and the chart is no longer reproducible from the
//    database — only from the stored PDF. These rows are the sole QUERYABLE
//    record of what was actually billed, which is exactly what a billing
//    dispute needs. (That re-derivation now holds for legacy rows only; since
//    Migration C, signing and the bundle render from render_props, so a new
//    DMC's chart is frozen on the row itself. The snapshot is still the
//    queryable per-guard record, and drift detection still reads it.)
//  * `dmc_documents.signed_pdf_sha256` proves the PDF wasn't altered; it says
//    nothing about whether the hours behind it still hold. That is the gap this
//    table fills, and it is the stated purpose in its own migration ("substrate
//    for drift detection and audit comparison").
//  * The cost is one INSERT per generate and ON DELETE CASCADE cleanup.
//    Dropping it is cheap now and unrecoverable later — the snapshot cannot be
//    backfilled for a period whose DTR has since moved.
//
// The one real risk of a write-only table is that the write can stop working
// unnoticed (an RLS narrowing, a column rename). Both call sites in
// app/dashboard/admin/manhour/dmc/actions.ts therefore fold the row count and
// any insert error into the `dmc.generated` / `dmc.regenerated` audit event,
// which the audit drawer already renders.
import type { DmcGuardRow } from './types'

export type DmcLineItemInsert = {
  dmc_document_id: string
  guard_id: string
  guard_code: string
  last_name: string
  first_name: string
  mi: string
  shift: string
  reg: number
  ot: number
  total: number
  by_date: Record<string, number | null>
}

export function toLineItems(documentId: string, guards: DmcGuardRow[]): DmcLineItemInsert[] {
  return guards.map((g) => ({
    dmc_document_id: documentId,
    guard_id: g.guardId,
    guard_code: g.guardCode,
    last_name: g.last,
    first_name: g.first,
    mi: g.mi,
    shift: g.shift,
    reg: g.reg,
    ot: g.ot,
    total: g.total,
    by_date: g.byDate,
  }))
}
