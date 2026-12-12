// app/dashboard/supervisors-portal/addresses/page.tsx
//
// "Addresses to confirm": the address in each Accessibility update a supervisor's own guards sent. The database lists them (the supervisor's scope and the
// address come back in ONE statement), so a guard transferred since the page loaded never shows an address. An admin previewing a supervisor
// (?sup= / ?view=, an EMPLOYEE id) sees the same list read-only. A detachment picked in the portal header (?det= / ?dets= / ?client=) narrows the list
// to the guards currently in it, as the Home count does (the portal's own resolver, intersected with the caller's access); with no pick it is the whole supervisor.
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { resolveRosterScope } from '@/lib/supervisors-portal/scope'
import { createAdminClient } from '@/lib/supabase/admin'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { loadSupervisorAddressList } from '@/lib/accessibility/address-check/supervisor-loader'
import { addressWarnings, isUnplaceableCity } from '@/lib/accessibility/address-check/warnings'
import AddressesToConfirmClient, { type AddressCardRow } from './AddressesToConfirmClient'

export const metadata = { title: 'Addresses to confirm' }

export const dynamic = 'force-dynamic'

type SP = { sup?: string; view?: string; tab?: string; det?: string; dets?: string; client?: string }

export default async function AddressesToConfirmPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams
  const access = await requireSupervisorOrAdminPage()

  // An admin previews one supervisor (the portal's ?sup= / ?view= carry the supervisor's EMPLOYEE id); a supervisor sees their own list.
  let previewEmployeeId: string | null = null
  if (access.isAdmin) {
    const asked = sp.sup || sp.view || null
    if (!asked || !access.supervisors.some((s) => s.id === asked)) {
      return <EmptyState title="Pick a supervisor" body="Use the filters above to preview the addresses a supervisor has to confirm." />
    }
    previewEmployeeId = asked
  }

  // Narrow only on an explicit pick; the resolver's ids are already inside the caller's access, so a tampered URL cannot widen the list
  // A pick that covers the caller's whole set (a client-only pick, a stale ?dets= falling back to everything) narrows nothing: null, not "narrowed"
  let detachmentIds: string[] | null = null
  if (sp.det || sp.dets || sp.client) {
    const scope = resolveRosterScope(sp, access)
    if (!scope.ok) return <EmptyState title={scope.title} body={scope.body} />
    const whole = previewEmployeeId ? access.supervisors.find((s) => s.id === previewEmployeeId)?.detachmentIds ?? [] : access.detachmentIds
    const picked = new Set(scope.scopeIds)
    if (whole.some((id) => !picked.has(id))) detachmentIds = scope.scopeIds
  }

  const tab = sp.tab === 'recent' ? 'recent' : 'waiting'
  const result = await loadSupervisorAddressList(createAdminClient(), access.userId, tab, previewEmployeeId, { detachmentIds })
  if ('notLive' in result) {
    return <EmptyState title="Not live yet" body="Address checks have not been switched on yet. Nothing needs confirming for now." />
  }

  const rows: AddressCardRow[] = 'ok' in result
    ? result.rows.map((r) => ({
        ...r,
        warnings: r.inScope ? addressWarnings(r.sent, { sharedCount: r.sharedCount, detachmentAddress: r.detachmentAddress, unplaceable: isUnplaceableCity(r.sent.city) }) : [],
      }))
    : []
  // "Check first" (any warning) on top, then the oldest update first; the recent view keeps the database's order of newest decisions
  if (tab === 'waiting') {
    rows.sort((a, b) => (b.warnings.length > 0 ? 1 : 0) - (a.warnings.length > 0 ? 1 : 0) || a.submittedAt.localeCompare(b.submittedAt))
  }

  // the portal scope params the page was opened with, carried to the other tab
  const carry = new URLSearchParams()
  for (const k of ['sup', 'view', 'det', 'dets', 'client'] as const) if (sp[k]) carry.set(k, sp[k] as string)

  return <AddressesToConfirmClient rows={rows} tab={tab} loadFailed={!('ok' in result)} preview={previewEmployeeId !== null} query={carry.toString()} narrowed={detachmentIds !== null} />
}
