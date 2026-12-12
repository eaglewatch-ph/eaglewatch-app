// app/dashboard/admin/clients/idof/(hub)/sheet-vs-idof/page.tsx
//
// "Sheet vs IDOF" tab: where the master sheet's weekly headcount grid disagrees with the app (the IDOF ledger, or the saved count where no
// IDOF is encoded), per sheet row, plus the rows whose own arithmetic does not add up. It reads the SAVED daily check only; it never calls Google.
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadAllLinks } from '@/lib/master-sheet/links'
import { loadRunRows } from '@/lib/master-sheet/snapshot'
import { IDOF_KINDS, loadLastChecks, loadOpenDifferences } from '@/lib/master-sheet/read'
import { redirectToVisibleTabIfDenied } from '../../hub-access'
import { SheetVsIdofTable, type HeadcountGroup } from './SheetVsIdofTable'

export const metadata = { title: 'Sheet vs IDOF' }
export const dynamic = 'force-dynamic'

// "Mon DS" ... "Sun NS": Monday first, day shift before night shift (the read pages by a random id).
const CELL_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const cellOrder = (field: string) => CELL_DAYS.indexOf(field.slice(0, 3)) * 2 + (field.endsWith('NS') ? 1 : 0)

export default async function SheetVsIdofPage() {
  await redirectToVisibleTabIfDenied('clients')
  await requireAdminSection('clients')
  const sb = await createClient()
  const links = await loadAllLinks(sb)
  // The differences and the check that published them are separate reads, and a publication can land between them: read the check again after the
  // differences and, when it moved, take both again (as countOpenDifferences does), so the names and dates below come from the same check.
  let checks = await loadLastChecks(sb)
  let open = await loadOpenDifferences(sb, { kinds: IDOF_KINDS })
  for (let attempt = 0; attempt < 3; attempt++) {
    const after = await loadLastChecks(sb)
    const same = after.lastOk?.id === checks.lastOk?.id
    checks = after
    if (same) break
    open = await loadOpenDifferences(sb, { kinds: IDOF_KINDS })
  }
  // Row names come from the check that published these differences, not the newest read (a later import preview may have renamed or dropped the row).
  const rows = checks.lastOk ? await loadRunRows(sb, checks.lastOk.id) : []
  const sheetName = new Map(rows.filter((r) => r.rowId).map((r) => [r.rowId as string, r.name]))
  const contributorIds = [...new Set(open.flatMap((d) => (d.contributors ?? []).map((c) => c.detachment_id)))]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const names = await selectAllInChunks<{ id: string; name: string }>(contributorIds, (chunk) => (sb as any).from('detachments').select('id, name').in('id', chunk))
  const nameById = new Map(names.map((n) => [n.id, n.name]))

  const currentSites = new Map<string, Set<string>>()
  for (const l of links) if (l.detachment_id) currentSites.set(l.sheet_row_id, (currentSites.get(l.sheet_row_id) ?? new Set()).add(l.detachment_id))

  const linkedAnywhere = new Set(links.flatMap((l) => (l.detachment_id ? [l.detachment_id] : [])))
  const groups = new Map<string, HeadcountGroup>()
  for (const d of open.filter((x) => x.kind === 'headcount' && x.sheet_row_id)) {
    const id = d.sheet_row_id as string
    const g = groups.get(id) ?? { sheetRowId: id, name: sheetName.get(id) ?? id, cells: [], sites: [], sitesChanged: false }
    g.cells.push({ field: d.field, sheetValue: d.sheet_value, appValue: d.app_value })
    g.cells.sort((a, b) => cellOrder(a.field) - cellOrder(b.field))
    for (const c of d.contributors ?? []) if (!g.sites.some((s) => s.id === c.detachment_id)) g.sites.push({ id: c.detachment_id, name: nameById.get(c.detachment_id) ?? 'a detachment', excluded: !!c.excluded, pooledSub: !!c.sub_of })
    groups.set(id, g)
  }
  for (const g of groups.values()) {
    const now = currentSites.get(g.sheetRowId) ?? new Set<string>()
    // A pooled sub counts with its main but is never linked to this row, so only the linked sites are compared with the current links.
    const linked = g.sites.filter((s) => !s.pooledSub)
    // A pooled sub that has since been paired to its OWN row is counted there now, so this row's total (and its Add IDOF link for that sub) is stale.
    g.sitesChanged = now.size !== linked.length || linked.some((s) => !now.has(s.id)) || g.sites.some((s) => s.pooledSub && linkedAnywhere.has(s.id))
  }
  const arithmetic = open
    .filter((x) => x.kind === 'sheet_arithmetic' && x.sheet_row_id)
    .map((d) => ({ id: d.id, name: sheetName.get(d.sheet_row_id as string) ?? (d.sheet_row_id as string), field: d.field, detail: d.sheet_value ?? '' }))
    .sort((a, b) => a.name.localeCompare(b.name))

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold text-gray-900">Sheet vs IDOF</h1>
      <SheetVsIdofTable
        groups={[...groups.values()].sort((a, b) => a.name.localeCompare(b.name))}
        arithmetic={arithmetic}
        hasCheck={!!checks.lastOk}
        failed={checks.latest?.check_outcome === 'failed' ? { error: checks.latest.error, kind: checks.latest.error_kind } : null}
        lastOkAt={checks.lastOk?.started_at ?? null}
      />
    </div>
  )
}
