// lib/doc201/chase-routes.ts
//
// How a 201 document actually gets fixed — the "chase route" grouping.
//
// ⚠️ The routes no longer STRUCTURE the chase sheets. PR 3 printed one matrix
// per route, which listed the same guard on up to three of them (3,141 printed
// rows for 1,763 real guards = 44% duplicates, measured on prod 2026-08-27).
// The sheet is now one row per guard (lib/doc201/chase-list.ts) and the routes
// survive as a FILTER: a chip row on screen and the `?types=` parameter on the
// PDF routes. What follows is therefore the route definitions and the key sets
// they own — the section builders that used to live here are gone.
//
// The three routes are still three different jobs. Measured on prod 2026-08-25:
//
//   Walk-in  (NBI, Barangay, Police)  — 89% of every submission ever filed.
//                                       A guard can fix these this week.
//   Clinic   (Neuro-Psych, Drug Test, — 2,520 expired docs, 8 submissions
//             APE, Chest X-ray)         total, APE zero. Needs a scheduled
//                                       batch, not chasing.
//   Licence  (LESC)                    — lives on employees.license_expiry_date,
//                                       not a record; already special-cased
//                                       everywhere else.
//
// The key sets are DERIVED from DOC201_GRID_KEYS by membership, never
// hand-listed in grid order, so a new doc type added to the union cannot
// silently land in no route (`assertRoutesPartitionGridKeys` fails the build's
// test run instead) and the column order inside a route can never drift from
// the grid.
//
// DOC201_CLINIC_KEYS is deliberately exported from here as the ONE clinic set:
// the history table's clinic-only toggle reads the same constant, so the sheet
// and the table cannot disagree on the next doc type added. Note it is NOT
// DOC201_MEDICAL_KEYS (expiry.ts) — that is the two-document set the medical
// officer personally owns (APE + Chest PA, owner decision 2026-08-05). Four
// documents are issued by a clinic; two of them are the medical officer's.

import { DOC201_GRID_KEYS, DOC201_LESC_KEY, DOC201_MEDICAL_KEYS, type Doc201GridKey } from './expiry'
import { isFullDocSelection, type Doc201DocSelection } from './doc-selection'

export type Doc201ChaseRouteKey = 'walkin' | 'clinic' | 'licence'

/** Membership, declared once. Everything else is derived from this map. */
const ROUTE_OF: Record<Doc201GridKey, Doc201ChaseRouteKey> = {
  nbi_clearance: 'walkin',
  barangay_clearance: 'walkin',
  police_clearance: 'walkin',
  neuro_psych: 'clinic',
  drug_test: 'clinic',
  medical_cert: 'clinic',
  chest_xray: 'clinic',
  training_sbr: 'licence', // the certificate is a licence-renewal prerequisite
  [DOC201_LESC_KEY]: 'licence',
}

/** Grid-order key list for one route. */
function keysForRoute(route: Doc201ChaseRouteKey): readonly Doc201GridKey[] {
  return DOC201_GRID_KEYS.filter((k) => ROUTE_OF[k] === route)
}

export interface Doc201ChaseRoute {
  key: Doc201ChaseRouteKey
  /** Filter chip label. */
  label: string
  /** One line saying what fixing this route actually takes. Kept now that the
   *  sheet no longer prints a section blurb, because it is the chip's tooltip
   *  and the one place the walk-in / clinic distinction is spelled out for a
   *  supervisor who has only ever seen the merged list. */
  blurb: string
  keys: readonly Doc201GridKey[]
}

export const DOC201_CHASE_ROUTES: readonly Doc201ChaseRoute[] = [
  {
    key: 'walkin',
    label: 'Walk-in clearances',
    blurb: 'The guard can renew these themselves at the barangay hall, police station or NBI — chase this week.',
    keys: keysForRoute('walkin'),
  },
  {
    key: 'clinic',
    label: 'Clinic-issued documents',
    blurb: 'Issued by a clinic, not obtainable by walking in — these need a scheduled batch, not chasing.',
    keys: keysForRoute('clinic'),
  },
  {
    key: 'licence',
    label: 'Security licence',
    blurb: 'LESC renewal through PNP-SOSIA, plus the license training certificate it needs. The licence date is held on the employee record; the certificate is a document record.',
    keys: keysForRoute('licence'),
  },
]

/** The clinic set, shared with the history table's clinic-only toggle. */
export const DOC201_CLINIC_KEYS: readonly Doc201GridKey[] = keysForRoute('clinic')
/** The walk-in set. */
export const DOC201_WALKIN_KEYS: readonly Doc201GridKey[] = keysForRoute('walkin')

export function chaseRouteOf(key: Doc201GridKey): Doc201ChaseRouteKey {
  return ROUTE_OF[key]
}

/** Chip key for a selection that matches no preset: lights NO chip (shown as "custom"). */
export const CHASE_ROUTE_CUSTOM_KEY = 'custom'

/** The chip key a document selection corresponds to: `'all'` for the full selection (every grid document AND other documents), a route
 *  key or `'medical'` for the preset's exact key set with no other documents (the only meaning those `?types=` links ever had), and
 *  `'custom'` for anything else (a hand-picked set, a preset plus other documents, all nine grid documents without other documents).
 *  Before the per-document selection existed an unknown set resolved to `'all'` and lit the All chip while still narrowing the data;
 *  now the chip row says so.
 *
 *  Lives here rather than in the components so the admin page, the chase grid and the portal tab all resolve a URL to the same chip. */
export function routeKeyForSelection(sel: Doc201DocSelection): string {
  if (isFullDocSelection(sel)) return 'all'
  if (sel.other) return CHASE_ROUTE_CUSTOM_KEY
  const same = (a: readonly Doc201GridKey[]) =>
    a.length === sel.keys.length && a.every((k) => sel.keys.includes(k))
  if (same(DOC201_MEDICAL_KEYS)) return 'medical'
  const route = DOC201_CHASE_ROUTES.find((r) => same(r.keys))
  return route ? route.key : CHASE_ROUTE_CUSTOM_KEY
}

/**
 * Routes narrowed by an optional `?types=` selection, dropping any route the
 * selection empties. Returns the routes in fixed order with their own keys
 * already intersected, so a caller never has to re-derive the columns.
 */
export function chaseRoutesFor(
  docKeys?: readonly Doc201GridKey[] | null,
): Doc201ChaseRoute[] {
  if (!docKeys) return [...DOC201_CHASE_ROUTES]
  const wanted = new Set(docKeys)
  return DOC201_CHASE_ROUTES
    .map((r) => ({ ...r, keys: r.keys.filter((k) => wanted.has(k)) }))
    .filter((r) => r.keys.length > 0)
}

/**
 * Exhaustiveness check used by the test suite (and cheap enough to call
 * anywhere): the three routes must partition DOC201_GRID_KEYS exactly — every
 * key in exactly one route, no key in none, no key in two. Returns the
 * offending keys rather than throwing so the test can name them.
 */
export function chaseRoutePartitionErrors(): { unrouted: Doc201GridKey[]; duplicated: Doc201GridKey[] } {
  const seen = new Map<Doc201GridKey, number>()
  for (const route of DOC201_CHASE_ROUTES) {
    for (const k of route.keys) seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  return {
    unrouted: DOC201_GRID_KEYS.filter((k) => !seen.has(k)),
    duplicated: [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k),
  }
}
