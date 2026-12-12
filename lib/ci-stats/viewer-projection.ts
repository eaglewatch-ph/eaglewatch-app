// lib/ci-stats/viewer-projection.ts
//
// THE viewer projection for Critical Incident statistics: the one place that
// decides which parts of a `ci_stats` / `ci_stats_rows` / `ci_stats_now` payload
// a non-admin may receive, applied at EVERY server->client boundary. (The
// `ci_stats_now` half is an identity today and goes through here anyway — see
// the note above projectCiStatsNowForViewer, at the bottom of the file.)
//
// Why it exists (design review 2026-09-14, P1). Delivery data is admin-only
// (amendments D3/D17b) and the page LOOKED correct, because every card that
// displays it self-gates: DeliveryStatus.tsx returns null for a non-admin,
// DataQualityList.tsx drops its row, insights.ts zeroes the L2 rule. But hiding
// a component does not remove its data from the response. Three boundaries
// serialized the RPC's answer verbatim to every viewer's browser:
//
//   1. getCiStatsAction()          — took `isAdmin` from its view gate and never used it.
//   2. stats/page.tsx `deferred`   — the same payload, handed to a Client Component.
//   3. getCiStatsRowsAction()      — unredacted rows, `delivery_status` column included.
//
// And it was not a theoretical path: CI_ABOVE_FOLD_KEYS contains 'delivery' via
// CI_INSIGHT_KEYS, so the key is requested on every ordinary page load for every
// role — not only when an authenticated SA calls the action directly with a
// hand-picked key list (which they can also do).
//
// 🚨 THE DATABASE GATE IS NOT ENOUGH, AND DO NOT DELETE THIS BECAUSE OF IT.
// 20260911130000_ci_delivery_status_admin_gate.sql made ci_delivery_status()
// authorize its caller and ci_stats_base emit a 'redacted' sentinel, so a
// non-admin's `delivery.status` buckets and `data_quality.no_delivery_record` /
// `bounced_failed` now come back ZERO rather than true. That closed the
// delivery-EVENT half only. `resends`, `share_issued`, `share_opened` and
// `sites_without_recipient` are computed from ci_share_tokens and the incident
// rows themselves, are NOT sentinel-guarded, and reached every viewer with real
// values. A zero is also not the same thing as an absence: it is
// indistinguishable from truth, so the next card to read it ungated prints a
// confident lie. This projection removes the KEYS.
//
// What is NOT redacted, deliberately:
//   • `delivery.awaiting` — "resolved, report not yet emailed". LagCard renders
//     its length for every viewer (no self-gate) and insights.ts's L5 rule fires
//     on it for every viewer; both are pre-existing, deliberate behaviour (the
//     09-11 pass gated L2 and left L5 alone). Removing it here would be a silent
//     functional regression for 87 supervisors and every SA, not a fix.
//   • `guard_days` — a COUNT, not a rate; see lib/ci-stats/export.ts.
//   • `data_quality.sites_without_recipient` — DataQualityList.tsx renders this
//     one to every viewer (its own ungated row), unlike the delivery object's
//     same-named field. The two are genuinely different exposures; keep them
//     classified separately and do not "unify" them.
//
// Relationship to lib/ci-stats/export.ts: the export route drops the `delivery`
// key ENTIRELY, including `awaiting` (it has no Lag card to feed, and the JSON export
// schema publishes the key as absent). That is the one
// intentional difference between the two consumers. The FIELD LISTS below are
// shared by both, so what counts as admin-only cannot drift between them — which
// is exactly how the page and the export came to disagree in the first place.
import type { CiStatsNow, CiStatsResult, CiStatsRow } from './types'

/** Fields of `delivery` no non-admin may receive. Everything else in the object
 *  is viewer-safe by the classification below, which is exhaustive by type. */
export const CI_ADMIN_ONLY_DELIVERY_FIELDS = ['status', 'resends', 'share_issued', 'share_opened', 'sites_without_recipient'] as const
/** Fields of `data_quality` that are delivery outcomes wearing a data-quality
 *  label — DataQualityList.tsx renders them as ONE admin-only row. */
export const CI_ADMIN_ONLY_DATA_QUALITY_FIELDS = ['no_delivery_record', 'bounced_failed'] as const
/**
 * Columns of a `ci_stats_rows` row no non-admin may receive.
 *
 * `resent` joined `delivery_status` here on 2026-09-14: it is the per-row form of
 * `delivery.resends`, which DeliveryStatus.tsx has always treated as admin-only,
 * so the summary hid the aggregate while the row (and the CSV column) handed over
 * every instance of it.
 */
export const CI_ADMIN_ONLY_ROW_COLUMNS = ['delivery_status', 'resent'] as const

export type CiAdminOnlyDeliveryField = (typeof CI_ADMIN_ONLY_DELIVERY_FIELDS)[number]
export type CiAdminOnlyDataQualityField = (typeof CI_ADMIN_ONLY_DATA_QUALITY_FIELDS)[number]

// Compile-time exhaustiveness, the same device lib/ci-stats/keys.ts uses on
// CI_RESULT_KEYS: every field of `delivery` must be either classified admin-only
// above or named here as viewer-safe. A field added to the RPC's delivery object
// is then a TYPE ERROR until somebody decides which it is, rather than shipping
// as viewer-safe by default — the failure mode this whole file exists to fix.
type ViewerSafeDeliveryField = 'awaiting'
type UnclassifiedDeliveryField = Exclude<keyof CiStatsResult['delivery'], CiAdminOnlyDeliveryField | ViewerSafeDeliveryField>
const _everyDeliveryFieldIsClassified: UnclassifiedDeliveryField extends never ? true : never = true
void _everyDeliveryFieldIsClassified

/** `delivery` as a non-admin receives it: the admin-only fields are ABSENT (not
 *  zeroed), so a consumer that forgets to gate gets `undefined` and a type error
 *  rather than a plausible number. */
export type CiViewerDelivery = Omit<CiStatsResult['delivery'], CiAdminOnlyDeliveryField>
  & Partial<Pick<CiStatsResult['delivery'], CiAdminOnlyDeliveryField>>
/** `data_quality` as a non-admin receives it. Twin of CiStatsExportDataQuality. */
export type CiViewerDataQuality = Omit<CiStatsResult['data_quality'], CiAdminOnlyDataQualityField>
  & Partial<Pick<CiStatsResult['data_quality'], CiAdminOnlyDataQualityField>>

/**
 * The shape the CLIENT works in: a `ci_stats` result whose admin-only fields are
 * optional. Every top-level key stays required, so the tiered store's
 * `viewOf()` contract ("everything in hand, typed as a complete result") is
 * unchanged and only the redacted fields read as possibly-undefined.
 */
export type CiStatsForViewerShape = Omit<CiStatsResult, 'delivery' | 'data_quality'> & {
  delivery: CiViewerDelivery
  data_quality: CiViewerDataQuality
}

declare const PROJECTED: unique symbol
/**
 * A value that HAS been through the projection. Only the functions below can
 * produce one (they brand by cast), so a boundary typed `ForViewer<…>` cannot be
 * satisfied with a raw RPC result — `tsc --noEmit` is the guard, and
 * `npm run typecheck` gates every PR. The brand is type-only: nothing is added
 * to the object and nothing extra is serialized.
 */
export type ForViewer<T> = T & { readonly [PROJECTED]: true }
/** A projected tier of `ci_stats` — what a server action may return and what a
 *  Client Component prop may accept. */
export type CiStatsForViewer = ForViewer<Partial<CiStatsForViewerShape>>
/** A projected `ci_stats_rows` row. */
export type CiStatsRowForViewer = ForViewer<CiStatsRow>

/**
 * Apply the projection to one tier of a `ci_stats` result.
 *
 * Admin: returned unchanged (identity, same object). Non-admin: the admin-only
 * `delivery` fields and both delivery-derived `data_quality` counters are
 * omitted. A tier that requested neither key is untouched — `keys` makes every
 * top-level key optional, and an absent key must stay absent so the client's
 * tiered store can still tell "not fetched" from "fetched and empty".
 */
export function projectCiStatsForViewer(r: Partial<CiStatsResult>, isAdmin: boolean): CiStatsForViewer {
  if (isAdmin) return r as CiStatsForViewer
  const out: Partial<CiStatsForViewerShape> = { ...r }
  if (r.delivery) {
    const d: CiViewerDelivery = { ...r.delivery }
    for (const f of CI_ADMIN_ONLY_DELIVERY_FIELDS) delete d[f]
    out.delivery = d
  }
  if (r.data_quality) {
    const dq: CiViewerDataQuality = { ...r.data_quality }
    for (const f of CI_ADMIN_ONLY_DATA_QUALITY_FIELDS) delete dq[f]
    out.data_quality = dq
  }
  return out as CiStatsForViewer
}

/**
 * The `previous` (compare) window, which is the same shape or null. Its own
 * function so a caller cannot satisfy the boundary type by projecting `current`
 * and passing `previous` through — that asymmetry is the shape of the original
 * defect, one object over.
 */
export function projectCiStatsForViewerOrNull(r: Partial<CiStatsResult> | null, isAdmin: boolean): CiStatsForViewer | null {
  return r === null ? null : projectCiStatsForViewer(r, isAdmin)
}

/**
 * Apply the projection to `ci_stats_rows` rows: the admin-only columns are
 * DELETED for a non-admin. (The CSV export empties the cell instead and keeps
 * the column — the CSV column order is published. Same rule, different
 * carrier; see redactCsvCellForExport.)
 */
export function projectCiStatsRowsForViewer(rows: CiStatsRow[], isAdmin: boolean): CiStatsRowForViewer[] {
  if (isAdmin) return rows as CiStatsRowForViewer[]
  return rows.map((row) => {
    const out: CiStatsRow = { ...row }
    for (const c of CI_ADMIN_ONLY_ROW_COLUMNS) delete out[c]
    return out as CiStatsRowForViewer
  })
}

// ---------------------------------------------------------------------------
// ci_stats_now — the live board.
//
// This projection is an IDENTITY, for both roles, and that is deliberate.
// `CiStatsNow` carries no delivery data (the 2026-09-14 review said so in its
// declined-claims list, and the two exhaustiveness checks below re-prove it on
// every `tsc` run rather than leaving it a claim in a comment). There is
// nothing to remove.
//
// What was missing was the BOUNDARY. Of the three payloads the statistics
// surface hands out, the board was the one still typed as its raw RPC result
// end to end:
// `getCiStatsNowAction` returned `CiStatsNow`, `page.tsx` passed the awaited
// RPC value straight into a Client Component, and the guard excluded
// `fetchCiStatsNow` from its redactable-fetch list on the strength of "there is
// nothing in it" — the same reasoning that was true of `delivery.resends` until
// it wasn't. So the board had no mechanism waiting for the day one of its
// fields becomes admin-only: no type would break, no guard would count, and
// finding every boundary again would be a manual sweep. Branding it costs one
// call per boundary and nothing at runtime (the brand is type-only; nothing is
// added to the object and nothing extra is serialized).
//
// Concretely, this buys three things:
//   • `tsc --noEmit` refuses an unprojected board at each of its three
//     boundaries (the page's RSC payload, getCiStatsNowAction, the export
//     route's JSON), the same way it already refuses an unprojected period tier.
//   • scripts/check-stats-viewer-projection.mjs can count `fetchCiStatsNow`
//     alongside every other helper in query.ts, so a FOURTH reader of the board
//     is red on the day it lands instead of being exempt by configuration.
//   • the day a tile or a case field does become admin-only, the work is
//     editing one function body — the call sites are already in place.

/** Top-level keys of the live board. All viewer-safe today; a new one is a type
 *  error until somebody decides which it is. Same device as the `delivery`
 *  classification above, and the same one `lib/ci-stats/keys.ts` uses. */
type ViewerSafeNowField = 'generated_at' | 'targets' | 'tiles' | 'owners' | 'age_buckets' | 'cases' | 'awaiting'
type UnclassifiedNowField = Exclude<keyof CiStatsNow, ViewerSafeNowField>
const _everyNowFieldIsClassified: UnclassifiedNowField extends never ? true : never = true
void _everyNowFieldIsClassified

/** …and one level into `tiles`, because that is where a new counter actually
 *  lands — a top-level-only check would pass unchanged while `tiles` grew a
 *  delivery figure, which is exactly the shape of the original defect. */
type ViewerSafeNowTile =
  | 'open' | 'past_target' | 'past_30d' | 'oldest_days' | 'oldest_ref' | 'oldest_id'
  | 'median_age_days' | 'awaiting_email' | 'awaiting_past_target' | 'cctv_outstanding' | 'cctv_no_form'
type UnclassifiedNowTile = Exclude<keyof CiStatsNow['tiles'], ViewerSafeNowTile>
const _everyNowTileIsClassified: UnclassifiedNowTile extends never ? true : never = true
void _everyNowTileIsClassified

// Verified negative for supervisor-specific redaction, 2026-09-16:
// D16 authorizes FULL CASE READ, not just aggregates, at the viewer's assigned
// detachments. Production's SELECT policy requires an active profile and admits
// own/assigned cases, admin, non-deleted examples shared to the caller's role,
// or non-deleted cases at ci_viewer_detachment_ids(). A pure supervisor gets
// only the admins_sa_supervisors sharing tier; the helper derives assignments
// from auth.uid(), including employees.linked_user_ids, and requires sa/supervisor.
// Both ci_stats_now and ci_stats_base are live SECURITY INVOKER functions; base
// reads sa_critical_incidents and excludes deleted rows. The board's cases and
// awaiting are drawn only from that base. Owners ARE aggregates, but group only
// its open cases — they do not reveal the owner's organisation-wide workload.
// Awaiting is resolved/not-yet-emailed workflow state, already viewer-safe above,
// not delivery outcomes, resend counts, or share-token activity.
// None of the current fields therefore needs admin-only classification.
// Evidence and limits: docs/audits/2026-09-16-grant-drift/README.md. Live catalogs
// were measured; production impersonation was unavailable, so role execution is
// tested locally against the captured policy/RPC definitions, not claimed live.
// Enumerate every row field too: RLS scopes ROWS, never classifies new COLUMNS.
type ViewerSafeNowCaseField =
  | 'id' | 'ref' | 'age_days' | 'past_target' | 'criticality' | 'risk' | 'type'
  | 'site' | 'detachment_id' | 'owner_id' | 'owner_name' | 'sa_name'
  | 'cctv_state' | 'created_at' | 'blockers'
type ViewerSafeNowOwnerField = 'user_id' | 'name' | 'open' | 'oldest_days' | 'past_target'
type ViewerSafeNowAwaitingField =
  | 'id' | 'ref' | 'site' | 'detachment_id' | 'type' | 'risk' | 'criticality' | 'resolved_at' | 'days'
type UnclassifiedNowRowField =
  | Exclude<keyof CiStatsNow['cases'][number], ViewerSafeNowCaseField>
  | Exclude<keyof CiStatsNow['owners'][number], ViewerSafeNowOwnerField>
  | Exclude<keyof CiStatsNow['awaiting'][number], ViewerSafeNowAwaitingField>
const _everyNowRowFieldIsClassified: UnclassifiedNowRowField extends never ? true : never = true
void _everyNowRowFieldIsClassified

/** A projected `ci_stats_now` board — what `getCiStatsNowAction` may return and
 *  what `<CiStatsDashboard initialNow>` may accept. */
export type CiStatsNowForViewer = ForViewer<CiStatsNow>

/**
 * Apply the projection to a `ci_stats_now` board.
 *
 * Identity for both roles — see the note above for why it exists anyway. It
 * still TAKES `isAdmin`, rather than being a bare brand, so that its call sites
 * are shaped like the other three projections and are already correct on the
 * day this body starts deleting something; and so that a reader diffing the
 * three boundaries sees one idiom rather than two.
 */
export function projectCiStatsNowForViewer(now: CiStatsNow, isAdmin: boolean): CiStatsNowForViewer {
  void isAdmin
  return now as CiStatsNowForViewer
}
