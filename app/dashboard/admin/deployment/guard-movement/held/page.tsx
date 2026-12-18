// app/dashboard/admin/deployment/guard-movement/held/page.tsx
//
// Held movements (#212): super admins only. Lists the rows of gm_untrusted_movements that are not cleared (RLS lets only an active super admin
// read the table), joined to each movement's guard, store, type and effective date, and offers Clear (HeldMovementsList -> clearHeldMovement).
// The carried `det` (detachment id) filter is honoured: only movements of that store are listed.
// Anyone else is sent back to the Guard Movement queue; the tab is hidden from them too (GuardMovementTabBarLive).
import { redirect } from 'next/navigation'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import GuardMovementTabBarLive from '@/components/nav/GuardMovementTabBarLive'
import { PageHeading } from '@/components/ui/page-heading'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { heldInDetachment } from '@/lib/movements/held-movements'
import HeldMovementsList, { type HeldRow } from './HeldMovementsList'

export const metadata = { title: 'Held movements' }

export const dynamic = 'force-dynamic'

type HoldRow = { movement_id: string; reason: string | null; listed_at: string }
type MovementRow = {
  id: string
  detachment_id: string | null
  rev: number | null
  movement_type: string | null
  effective_date: string | null
  guard: { full_name: string | null; guard_code: string | null } | null
  detachment: { name: string | null } | null
}

async function loadHeld(det: string | null): Promise<HeldRow[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const holds = await fetchAllRows<HoldRow>(
    () => sb.from('gm_untrusted_movements').select('movement_id, reason, listed_at').is('cleared_at', null).order('listed_at', { ascending: true }),
    1000,
    { tiebreak: 'movement_id' },
  )
  const movements = await selectInChunksStrict<MovementRow>(
    holds.map((h) => h.movement_id),
    (chunk) =>
      sb
        .from('guard_movement_reports')
        .select('id, detachment_id, rev, movement_type, effective_date, guard:employees!guard_id(full_name, guard_code), detachment:detachments!detachment_id(name)')
        .in('id', chunk),
  )
  const byId = new Map(movements.map((m) => [m.id, m]))
  return holds.filter((h) => heldInDetachment(byId.get(h.movement_id)?.detachment_id, det)).map((h) => {
    const m = byId.get(h.movement_id)
    const guardName = m?.guard?.full_name ? (m.guard.guard_code ? `${m.guard.full_name} (${m.guard.guard_code})` : m.guard.full_name) : 'Unknown guard'
    return {
      movementId: h.movement_id,
      typeLabel: m?.movement_type ? (MOVEMENT_LABEL[m.movement_type] ?? m.movement_type) : 'Movement',
      guardName,
      storeName: m?.detachment?.name ?? 'No store',
      effectiveDate: m?.effective_date ?? '',
      rev: typeof m?.rev === 'number' ? m.rev : null,
      listedAt: h.listed_at,
      reason: h.reason ?? '',
    }
  })
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export default async function HeldMovementsPage({ searchParams }: { searchParams: Promise<{ det?: string }> }) {
  const access = await requireSectionViewPage('deployment')
  if (!access.isSuperAdmin) redirect('/dashboard/admin/deployment/guard-movement')

  const { det } = await searchParams
  const detId = typeof det === 'string' && UUID_RE.test(det) ? det : null

  let rows: HeldRow[] | null = null
  try {
    rows = await loadHeld(detId)
  } catch {
    // Constant line (h14); the database text never reaches the page (h34).
    console.error('[held-movements] read failed')
  }

  return (
    <div className={cn(WIDE_PAGE, 'space-y-4 py-6')}>
      <GuardMovementTabBarLive today={getRequestTodayPHT()} />
      <PageHeading
        title="Held movements"
        caption="These movements cannot be undone, reversed or deleted until a super admin clears them. Clear one only after checking its record."
      />
      {rows ? <HeldMovementsList rows={rows} /> : <LoadFailedAlert what="the held movements" />}
    </div>
  )
}
