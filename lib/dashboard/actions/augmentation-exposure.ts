'use server'
// lib/dashboard/actions/augmentation-exposure.ts
//
// "Active temporary augmentations by client" — Deployment/Accounting
// awareness card. Groups currently-active (approved, not-yet-completed,
// date-range covers today) augmentation_reports by the client the
// detachment belongs to, and surfaces both a headcount signal (how many
// arrangements are live) and a manhour-exposure signal (how much billable
// time those arrangements represent).
//
// SCOPE DECISION — report_kind: this card restricts to
// report_kind = 'augmentation' only (excludes 'temporary_reduction').
// A reduction is a planned ABSENCE (negative exposure — fewer posts, not
// more), which is a materially different signal than "extra guards we're
// billing for." Mixing the two into one hero number would make the count
// ambiguous (does +1 mean "one more augmentation" or "one fewer
// reduction"?). This mirrors the precedent already set by both existing
// augmentation anomaly rules (augmentation-lingering, augmentation-zero-dtr),
// which both filter `.eq('report_kind', 'augmentation')` for the same
// reason. Reductions remain visible via the admin queue / IDOF ledger —
// this card is scoped to "added exposure" only, per its title.
//
// MANHOURS DEFINITION: for each active report,
//   manhours = guards_count * hours_per_day * daysInRange
// where hours_per_day = the report's own `hours` column (falls back to 12
// when null — the exact convention already used to materialize the IDOF
// ledger row, see lib/augmentation/ledger-mapping.ts
// `hours_per_day: r.hours ?? 12`), and daysInRange is the INCLUSIVE day
// count of [report_date, end_date] (diffDaysPHT + 1) — i.e. the FULL
// billing exposure of the arrangement's whole planned window, not just the
// days remaining from today. Rationale: a report that started 3 days ago
// and runs 10 more still represents a 13-day billing commitment: showing
// only "days left" would make the same arrangement's manhour figure shrink
// every day even though nothing about the client's exposure changed, which
// reads as a bug on a dashboard rather than useful information.
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import type { CardData } from '@/lib/dashboard/types'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

const AUGMENTATION_HREF = '/dashboard/admin/clients/idof/augmentation?kind=augmentation'
const DEFAULT_HOURS_PER_DAY = 12
// Candidate cap on the active-augmentation fetch. Mirrors the sibling
// anomaly rule's CANDIDATE_CAP style; paired with an overflow warning below
// (CLAUDE.md: no silent caps).
const ROW_CAP = 500

// Flattened, string-only export row — serializable across the Server→Client
// boundary into CardExportMenu (string-key ColumnDefs only).
export type AugmentationExposureExportRow = {
  client_name: string
  detachment_name: string
  /** Tenant (20260925100000) — optional, '' when blank. This card
   *  aggregates by client in the UI (no per-report rows there), but the CSV
   *  export IS a natural per-report list, so the tenant surfaces here. Never
   *  flagged/warned when blank — just an empty cell (decision 1). */
  tenant_name: string
  augmenting_guard: string
  report_date: string
  end_date: string
  guards_count: string
  hours_per_day: string
  days_in_range: string
  manhours: string
}

export type ClientExposureRow = {
  clientId: string
  clientName: string
  count: number
  manhours: number
}

export type AugmentationExposureCardData = {
  card: CardData
  chips: {
    totalManhours: number
    clientCount: number
    guardCount: number
  }
  byClient: ClientExposureRow[]
  exportRows: AugmentationExposureExportRow[]
}

type ReportRow = {
  id: string
  report_date: string
  end_date: string | null
  guards_count: number
  hours: number | null
  detachment_id: string
  tenant_name: string | null
  detachment: {
    name: string | null
    client_id: string | null
    client: { name: string | null } | null
  } | null
  augmenting_guard: { full_name: string | null } | null
}

const UNASSIGNED_CLIENT_KEY = '__unassigned__'
const UNASSIGNED_CLIENT_LABEL = 'Unassigned'

export async function getAugmentationExposureCardData(): Promise<AugmentationExposureCardData> {
  await requireAdmin()
  const supabase = await createClient()

  const today = getRequestTodayPHT()

  // review_status='approved' + completed_at IS NULL narrows to the "live"
  // set at the DB level; the date-range check (does [report_date, end_date]
  // cover today) is applied in JS below because end_date can be null on a
  // handful of legacy/edge rows (mirrors the ?? report_date fallback used
  // throughout lib/augmentation/*), and a `.gte('end_date', today)` filter
  // would silently drop NULL-end_date rows instead of treating them as
  // still-open.
  const { data, error } = await (supabase as any)
    .from('augmentation_reports')
    .select(
      'id, report_date, end_date, guards_count, hours, detachment_id, tenant_name, ' +
      'detachment:detachments!detachment_id(name, client_id, client:clients(name)), ' +
      'augmenting_guard:employees!augmenting_guard_id(full_name)',
    )
    .eq('review_status', 'approved')
    .eq('report_kind', 'augmentation')
    .is('completed_at', null)
    .lte('report_date', today)
    .order('report_date', { ascending: true })
    .limit(ROW_CAP)

  if (error) {
    throw new Error(`getAugmentationExposureCardData: ${error.message}`)
  }

  // No silent caps (CLAUDE.md) — warn if the fetch hit the ceiling so a
  // truncated heroNum/manhours total is diagnosable in the logs. Checked on
  // the raw fetched count, before the JS date-window filter below.
  const fetched = (data ?? []) as ReportRow[]
  if (fetched.length === ROW_CAP) {
    console.warn('getAugmentationExposureCardData: hit the 500-row cap — heroNum/manhours may be truncated')
  }

  const rows = fetched.filter((r) => {
    const endDate = r.end_date ?? r.report_date
    return endDate >= today
  })

  // Group by client (bucket under "Unassigned" when the detachment has no
  // client_id, or the FK resolves to nothing).
  const byClientMap = new Map<string, { clientId: string; clientName: string; count: number; manhours: number }>()
  let totalManhours = 0
  let totalGuardCount = 0

  const exportRows: AugmentationExposureExportRow[] = rows.map((r) => {
    const endDate = r.end_date ?? r.report_date
    const daysInRange = diffDaysPHT(r.report_date, endDate) + 1
    const hoursPerDay = r.hours ?? DEFAULT_HOURS_PER_DAY
    const manhours = r.guards_count * hoursPerDay * daysInRange

    const clientId = r.detachment?.client_id ?? UNASSIGNED_CLIENT_KEY
    const clientName = r.detachment?.client?.name ?? r.detachment?.name ?? UNASSIGNED_CLIENT_LABEL

    const bucket = byClientMap.get(clientId) ?? { clientId, clientName, count: 0, manhours: 0 }
    bucket.count += 1
    bucket.manhours += manhours
    byClientMap.set(clientId, bucket)

    totalManhours += manhours
    totalGuardCount += r.guards_count

    return {
      client_name: clientName,
      detachment_name: r.detachment?.name ?? '(unknown detachment)',
      tenant_name: r.tenant_name ?? '',
      augmenting_guard: r.augmenting_guard?.full_name ?? '',
      report_date: r.report_date,
      end_date: endDate,
      guards_count: String(r.guards_count),
      hours_per_day: String(hoursPerDay),
      days_in_range: String(daysInRange),
      manhours: String(manhours),
    }
  })

  const byClient: ClientExposureRow[] = Array.from(byClientMap.values())
    .sort((a, b) => b.manhours - a.manhours)

  const totalCount = rows.length

  // Awareness card, not an alarm — gentle thresholds on the actionable
  // count (total active augmentations across all clients).
  const severity: CardData['severity'] =
    totalCount >= 15 ? 'danger' : totalCount >= 5 ? 'warn' : 'ok'

  const card: CardData = {
    heroNum: totalCount,
    severity,
    items: byClient.slice(0, 6).map((c) => ({
      id: c.clientId,
      name: c.clientName,
      subText: `${c.count} active augmentation${c.count === 1 ? '' : 's'}`,
      rightLabel: `${c.manhours.toLocaleString('en-PH')}h`,
      href: `${AUGMENTATION_HREF}`,
    })),
    asOfMs: Date.now(),
    viewAllHref: AUGMENTATION_HREF,
    emptyMessage: 'No active temporary augmentations.',
  }

  return {
    card,
    chips: {
      totalManhours,
      clientCount: byClient.length,
      guardCount: totalGuardCount,
    },
    byClient,
    exportRows,
  }
}
