'use server'
//
// The two server actions behind the Non-compliance tables: one page of one table (kind pill / pager / page size) and one
// keyset batch of the Excel export. Each one:
//   - authorizes exactly like the two report pages (section gate for 'reports-sa', a signed-in user, and the page's role rule:
//     admin tier or supervisor or SA) — a denial THROWS (h13), it is never a result;
//   - re-resolves the viewer's scope on the server with the SAME input the pages use (admin tier as isAdmin, the viewer's head clients), and never trusts a
//     client-supplied detachment list;
//   - validates its input and returns a FIXED retry sentence on failure, never exception text (h34), with an
//     `action.rejected` breadcrumb.
import * as Sentry from '@sentry/nextjs'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { getAuthUser } from '@/lib/auth'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { createClient } from '@/lib/supabase/server'
import { isAdminRole } from '@/lib/roles'
import { getHeadClientIds } from '@/lib/sa-scope/head'
import { canOpenSoundoffInspection } from '@/lib/soundoff/soundoff-inspection-routes'
import { validPeriodParams } from '@/lib/datetime/pht'
import { UUID_RE } from '@/lib/uuid'
import { isNextControlFlowError } from '@/lib/pdf/error-response'
import { ATTENDANCE_LABELS, INSPECTION_LABELS, UIR_LABELS } from '@/lib/deviations/labels'
import { loadFailedText } from '@/lib/ui/failure-text'
import {
  fetchNonComplianceActions,
  fetchNonComplianceView,
  mapNcRow,
  toExportRow,
  type ExportRow,
  type NcCategory,
  type NcClientKind,
  type NcCursor,
  type NcMapCtx,
} from '@/lib/deviations/noncompliance-view'
import type { KindedDeviationRow } from '@/components/reports/NonComplianceDashboard'
import { resolveNonComplianceScope } from './noncompliance-scope'
import { attachSevenDay } from './noncompliance-seven-day'

type NcFilterInput = {
  clientKind: NcClientKind
  saFilter?: string
  detachmentFilter?: string
  guardFilter?: string
  search?: string
  periodStart: string
  periodEnd: string
  category: NcCategory
  /** The kind pill, or null for all kinds. */
  kind: string | null
}

export type NcPageInput = NcFilterInput & { offset: number; limit: number }
export type NcExportInput = NcFilterInput & { after: NcCursor | null }

export type NcPageResult =
  | { ok: true; data: { total: number; rows: KindedDeviationRow[]; actionsUnavailable?: true } }
  | { error: string }
export type NcExportResult =
  | { ok: true; data: { rows: ExportRow[]; next: NcCursor | null } }
  | { error: string }

const PAGE_LIMIT_MAX = 250
const PAGE_LIMIT_DEFAULT = 10
const EXPORT_BATCH = 5000
const SEARCH_MAX = 200
/** An "All" range can span years; the span cap is only a sanity bound. */
const MAX_PERIOD_DAYS = 36_500

const CLIENT_NAMES: Record<NcClientKind, 'McDonalds' | 'Planet Sports'> = {
  mcdonalds: 'McDonalds',
  'planet-sports': 'Planet Sports',
}
const KINDS_BY_CATEGORY: Record<NcCategory, readonly string[]> = {
  attendance: Object.keys(ATTENDANCE_LABELS),
  uir: Object.keys(UIR_LABELS),
  inspection: Object.keys(INSPECTION_LABELS),
}

const INVALID = 'Invalid request.'
const retryText = loadFailedText('this table')

function breadcrumb(message: string): void {
  try {
    Sentry.addBreadcrumb({ category: 'action.rejected', message, level: 'warning' })
  } catch {
    // Best-effort — this runs on an error path and must never turn a failure into a throw.
  }
}

/** The fixed failure result for the viewer, plus a breadcrumb naming the action (a constant, never a caught value). */
function failed(action: string): { error: string } {
  breadcrumb(action)
  return { error: retryText }
}

/** `isAdmin` is the page GATE (admin tier or supervisor); `isAdminTier` is the read scope, as the pages pass them. */
type Viewer = { userId: string; roles: string[]; isAdmin: boolean; isAdminTier: boolean; isSA: boolean; headClientIds: string[] }

/** Same rule as the two pages: section gate, signed in, then (admin tier or supervisor) or SA. Denials throw. */
async function authorize(): Promise<Viewer> {
  const gate = await requireSectionView('reports-sa')
  if (!gate.ok) throw new Error(`Forbidden: ${gate.error}`)
  const user = await getAuthUser()
  if (!user) throw new Error('Forbidden: not signed in')
  const roles = (await getCurrentUserRoles()) as string[]
  const isAdmin = isAdminRole(roles) || roles.includes('supervisor')
  const isSA = roles.includes('sa')
  if (!isAdmin && !isSA) throw new Error('Forbidden: SA, supervisor, or admin role required')
  const isAdminTier = isAdminRole(roles)
  // A head SA of the client keeps the whole client (the DB scope includes head-client detachments), as the pages and the
  // manhour-deviation pages do; only an SA who is not in the admin tier needs the lookup. A failed lookup is [] = own stores.
  const headClientIds = isSA && !isAdminTier ? await getHeadClientIds() : []
  return { userId: user.id, roles, isAdmin, isAdminTier, isSA, headClientIds }
}

type Parsed = {
  clientKind: NcClientKind
  saFilter?: string
  detachmentFilter?: string
  guardId: string | null
  search: string
  periodStart: string
  periodEnd: string
  category: NcCategory
  kind: string | null
}

function parseFilters(i: NcFilterInput): Parsed | null {
  if (!i || typeof i !== 'object') return null
  if (i.clientKind !== 'mcdonalds' && i.clientKind !== 'planet-sports') return null
  // Own keys only: `in` is true for "constructor", "__proto__", "toString" … which then throw on the kinds lookup.
  if (typeof i.category !== 'string' || !Object.hasOwn(KINDS_BY_CATEGORY, i.category)) return null
  const kind = i.kind ?? null
  if (kind !== null && (typeof kind !== 'string' || !KINDS_BY_CATEGORY[i.category].includes(kind))) return null
  const period = validPeriodParams(i.periodStart, i.periodEnd, MAX_PERIOD_DAYS)
  if (!period) return null
  const guard = i.guardFilter ? i.guardFilter : null
  if (guard !== null && (typeof guard !== 'string' || !UUID_RE.test(guard))) return null
  for (const v of [i.saFilter, i.detachmentFilter, i.search]) {
    if (v !== undefined && typeof v !== 'string') return null
  }
  return {
    clientKind: i.clientKind,
    saFilter: i.saFilter || undefined,
    detachmentFilter: i.detachmentFilter || undefined,
    guardId: guard,
    search: (i.search ?? '').trim().slice(0, SEARCH_MAX),
    periodStart: period.start,
    periodEnd: period.end,
    category: i.category,
    kind,
  }
}

function validCursor(c: NcCursor | null | undefined): c is NcCursor | null {
  if (c === null || c === undefined) return true
  if (typeof c !== 'object') return false
  return /^\d{4}-\d{2}-\d{2}$/.test(c.row_date) && typeof c.row_uid === 'string' && c.row_uid.length > 0
    && (c.row_at === null || (typeof c.row_at === 'string' && !Number.isNaN(Date.parse(c.row_at))))
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(v)))
}

/** One page of one table, with FRESH action histories. */
export async function loadNonCompliancePage(input: NcPageInput): Promise<NcPageResult> {
  const viewer = await authorize()
  const f = parseFilters(input)
  if (!f) return { error: INVALID }
  const limit = clampInt(input.limit, 1, PAGE_LIMIT_MAX, PAGE_LIMIT_DEFAULT)
  const offset = clampInt(input.offset, 0, 10_000_000, 0)

  try {
    const supabase = await createClient()
    const scope = await resolveNonComplianceScope({
      supabase,
      userId: viewer.userId,
      isAdmin: viewer.isAdminTier,
      isSA: viewer.isSA,
      clientName: CLIENT_NAMES[f.clientKind],
      // The pages pass the same head clients, so page 1, the summary, page 2, the pills and the export always share one scope.
      headClientIds: viewer.headClientIds,
      saFilter: f.saFilter,
      detachmentFilter: f.detachmentFilter,
    })
    if (scope.track.failure()?.fatal) return failed('noncompliance:page')
    if (!scope.scopeDetachmentIds.length) return { ok: true, data: { total: 0, rows: [] } }

    // The cache is read only now: the viewer is authorized.
    const { view, error } = await fetchNonComplianceView(supabase, {
      viewerId: viewer.userId,
      detachmentIds: scope.scopeDetachmentIds,
      periodStart: f.periodStart,
      periodEnd: f.periodEnd,
      clientKind: f.clientKind,
      guardId: f.guardId,
      search: f.search,
      pages: { [f.category]: { kind: f.kind, offset, limit } },
    })
    const page = view.pages[f.category]
    if (error || !page) {
      scope.track.note('deviations', error ?? new Error('page missing from view'), { fatal: true })
      return failed('noncompliance:page')
    }

    const ctx: NcMapCtx = { clientKind: f.clientKind, viewerCanOpenInspection: canOpenSoundoffInspection(viewer.roles) }
    const rows = page.rows.map((r) => mapNcRow(r, ctx))
    // Never cached: a reason / for-discipline / approve shows on the very next fetch.
    const { byKey, error: actionsError } = await fetchNonComplianceActions(supabase, {
      keys: rows.map((r) => r.id),
      detachmentIds: scope.scopeDetachmentIds,
      track: scope.track,
    })
    for (const r of rows) r.actions = byKey.get(r.id)
    // The same 7th-day attach as the first render: page 2+ must not fall back to the old menu.
    await attachSevenDay(rows)
    return {
      ok: true,
      data: { total: page.total, rows, ...(actionsError ? { actionsUnavailable: true as const } : {}) },
    }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    console.error('[noncompliance] page action failed', e)
    return failed('noncompliance:page')
  }
}

/**
 * One keyset batch of the export (slim rows, no actions). `next` is the last row's cursor when a full batch came back, else
 * null: the client loops until null. Strictly-after-the-cursor paging means a row that stays eligible is exported exactly
 * once even if other rows join or leave mid-export.
 */
export async function exportNonComplianceBatch(input: NcExportInput): Promise<NcExportResult> {
  const viewer = await authorize()
  const f = parseFilters(input)
  if (!f || !validCursor(input.after)) return { error: INVALID }

  try {
    const supabase = await createClient()
    const scope = await resolveNonComplianceScope({
      supabase,
      userId: viewer.userId,
      isAdmin: viewer.isAdminTier,
      isSA: viewer.isSA,
      clientName: CLIENT_NAMES[f.clientKind],
      headClientIds: viewer.headClientIds,
      saFilter: f.saFilter,
      detachmentFilter: f.detachmentFilter,
    })
    if (scope.track.failure()?.fatal) return failed('noncompliance:export')
    if (!scope.scopeDetachmentIds.length) return { ok: true, data: { rows: [], next: null } }

    const { view, error } = await fetchNonComplianceView(
      supabase,
      {
        viewerId: viewer.userId,
        detachmentIds: scope.scopeDetachmentIds,
        periodStart: f.periodStart,
        periodEnd: f.periodEnd,
        clientKind: f.clientKind,
        guardId: f.guardId,
        search: f.search,
        pages: { [f.category]: { kind: f.kind, offset: 0, limit: EXPORT_BATCH, after: input.after ?? null } },
      },
      { cache: false },
    )
    const page = view.pages[f.category]
    if (error || !page) {
      scope.track.note('deviations', error ?? new Error('page missing from view'), { fatal: true })
      return failed('noncompliance:export')
    }

    const ctx: NcMapCtx = { clientKind: f.clientKind, viewerCanOpenInspection: false }
    const last = page.rows.at(-1)
    const next: NcCursor | null = page.rows.length >= EXPORT_BATCH && last
      ? { row_date: last.row_date, row_at: last.row_at, row_uid: last.row_uid }
      : null
    return { ok: true, data: { rows: page.rows.map((r) => toExportRow(r, ctx)), next } }
  } catch (e) {
    if (isNextControlFlowError(e)) throw e
    console.error('[noncompliance] export action failed', e)
    return failed('noncompliance:export')
  }
}
