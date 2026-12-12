// lib/ui/page-width.ts
//
// Page-width convention — the SINGLE source of truth for page-root container
// widths. A page-root container MUST use one of these constants; do NOT
// hand-roll `max-w-{2xl..7xl} mx-auto` on a page root.
//
//   WIDE_PAGE      1800px  tables, lists, dashboards, matrices
//   DOCUMENT_PAGE  1024px  generated docs, settings hubs, dense reading
//                          feeds, detail-with-sidebar
//   DETAIL_PAGE     768px  single-record detail / reading
//   FORM_PAGE       672px  focused data-entry forms; short single records
//
// Each constant supplies width + mx-auto + horizontal padding ONLY. Callers
// keep their own `py-*` / `space-y-*` (compose with `cn(CONST, 'py-6 ...')`).
//
// Deliberate exceptions that stay on raw widths (do NOT migrate):
//   - Phone-first portals: `supervisors-portal/*`, `reports/guard/*`,
//     `(kiosk)/*`, `client-portal/*`, `training/*`. Their narrow 2xl is
//     intentional; on a phone 2xl vs 3xl is invisible.
//   - Print sheets (e.g. `promotion-order` `po-sheet`, DAR `print/`) — fixed
//     paper widths.
//   - Cap-matched chrome (e.g. ImpersonationBanner) — intentionally 1800px.
//
// Maintenance grep for new stray roots:
//   grep -rnE "max-w-(2xl|3xl|4xl|5xl|6xl|7xl)" app --include=page.tsx | grep mx-auto

/**
 * WIDE pages — tables, lists, dashboards, matrices.
 * Fills available width up to a generous cap, then centers on ultrawide.
 */
export const WIDE_PAGE = 'w-full max-w-[1800px] mx-auto px-4 sm:px-6'

/**
 * Cap + center ONLY (no horizontal padding) — for WIDE wrappers whose padding
 * lives on an inner element (e.g. tabbed report pages: a TabBar that spans the
 * cap edge, then an inner `p-6` content div).
 */
export const WIDE_PAGE_NOPAD = 'w-full max-w-[1800px] mx-auto'

/** DOCUMENT pages — generated docs, settings hubs, dense reading, detail+sidebar. */
export const DOCUMENT_PAGE = 'w-full max-w-5xl mx-auto px-4 sm:px-6'

/** DETAIL pages — single-record detail / reading. */
export const DETAIL_PAGE = 'w-full max-w-3xl mx-auto px-4 sm:px-6'

/** FORM pages — focused data-entry forms; short single records. */
export const FORM_PAGE = 'w-full max-w-2xl mx-auto px-4 sm:px-6'
