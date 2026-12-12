// lib/dashboard/actions/uirs-open.ts
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { CardData } from '@/lib/dashboard/types'

// "UIRs open" — guard Unusual Incident Reports awaiting SA review.
//
// Schema notes (CLAUDE.md invariant #1: guard tables are separate from
// sa tables):
//   - Table: `guard_uirs`
//   - Status column: `review_status` IN
//       ('pending','for_revision','rejected','approved')
//     (per migration 042 — earlier 'reviewed' values were migrated to
//     'pending')
//   - "Open" = `pending` OR `for_revision` — both still need action.
//     `approved` and `rejected` are terminal.
//   - Guard FK: `guard_id → employees(id)` (FK constraint
//     `guard_uirs_guard_id_fkey`, set up in migration 010 when the
//     unified employees table replaced `guards`).
//
// PostgREST embed uses the explicit FK constraint alias to avoid
// PGRST201 disambiguation issues per project memory
// (feedback_postgrest_embed_disambiguation).
export async function getUirsOpenData(): Promise<CardData> {
  await requireAdmin()
  const supabase = await createClient()

  // Single query — count + top rows in one shot via order-by-created_at-desc.
  // We pull up to 1000 to give an accurate hero count for the >=10 threshold.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('guard_uirs')
    .select(`
      id, uir_ref, review_status, incident_type, incident_date, created_at,
      guard:employees!guard_uirs_guard_id_fkey(full_name)
    `)
    .in('review_status', ['pending', 'for_revision'])
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(1000)

  if (error) throw new Error(`UIRs open — guard_uirs fetch failed: ${error.message}`)

  type Row = {
    id: string
    uir_ref: string | null
    review_status: 'pending' | 'for_revision'
    incident_type: string | null
    incident_date: string | null
    created_at: string
    guard: { full_name: string | null } | null
  }

  const rows = (data ?? []) as Row[]
  const total = rows.length
  const severity: CardData['severity'] =
    total >= 10 ? 'danger' :
    total >= 3  ? 'warn'   : 'ok'

  // Age in days from incident_date if present, else created_at.
  // PHT-anchored: anchor both ends to noon UTC of their respective PHT
  // date so the day count is stable across host timezones and doesn't
  // off-by-one at PHT midnight (CLAUDE.md §5).
  const today = getRequestTodayPHT()
  const todayMs = new Date(`${today}T12:00:00Z`).getTime()
  const ageDays = (iso: string | null): number => {
    if (!iso) return 0
    // incident_date may be a DATE (YYYY-MM-DD) or a timestamp ISO string;
    // either way, slice the YYYY-MM-DD prefix and anchor to noon UTC.
    const datePart = iso.length >= 10 ? iso.slice(0, 10) : iso
    const incidentMs = new Date(`${datePart}T12:00:00Z`).getTime()
    return Math.max(0, Math.round((todayMs - incidentMs) / (24 * 60 * 60 * 1000)))
  }

  const items = rows.slice(0, 3).map(r => {
    const subject = r.guard?.full_name ?? r.uir_ref ?? 'Unknown guard'
    const typeLabel = r.incident_type ?? 'UIR'
    const days = ageDays(r.incident_date ?? r.created_at)
    const ageLabel = days === 0 ? 'today' : `${days}d ago`
    const isRevision = r.review_status === 'for_revision'
    return {
      id: r.id,
      name: subject,
      subText: `${typeLabel} · ${ageLabel}${isRevision ? ' · awaiting revision' : ''}`,
      rightLabel: isRevision ? 'rev' : 'new',
      rightSeverity: (isRevision ? 'warn' : 'ok') as CardData['severity'],
      href: `/dashboard/reports/guard/uir/${r.id}`,
    }
  })

  return {
    heroNum: total,
    severity,
    items,
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/reports/guard/uir',
    emptyMessage: 'No UIRs awaiting review.',
  }
}
