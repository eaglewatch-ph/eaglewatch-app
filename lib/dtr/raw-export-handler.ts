// lib/dtr/raw-export-handler.ts
//
// The GET behind `…/securityassistant/<client>/dtr/export` — the raw DTR entries
// CSV. Both clients' route.ts files are one-liners over this, so McDonald's and
// Planet Sports cannot drift. Server-side scope is the security boundary: the
// page's own rule (lib/dtr/dmc-scope.ts) decides the detachments, and anything the
// URL claims (`sa=`) is only ever a NARROWING inside it.
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { csvResponse, toCsv } from '@/lib/csv'
import { isAdminRole } from '@/lib/roles'
import { loadViewerRoles, ScopeReadError, scopeReadFailedResponse } from '@/lib/export/scope-read'
import { loadDmcScope, narrowLoadedDmcScope, withCoverageRead } from '@/lib/dtr/dmc-scope'
import { dtrGroupLabel } from '@/lib/store-groups/dtr-label'
import { validateRawExportWindow } from '@/lib/export/raw-window'
import {
  dtrRawColumns, dtrRawEntriesByDet, filterDtrRawEntries, loadActorNames, loadDtrRawEntries, sortDtrRawEntries,
} from '@/lib/dtr/raw-export'
import { narrowDarContextToCoverage } from '@/lib/dmc/dar-coverage-narrow'
import { loadDarContext } from '@/lib/dmc/dar-context'
import { openDarConflictKeys } from '@/lib/dmc/decorate-dar-blocks'

export async function dtrRawExportResponse(
  request: Request,
  opts: { clientName: string; clientSlug: string },
): Promise<Response> {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Same people the DTR pages serve: admin tier, supervisors, Security Assistants.
  let roles: string[]
  try { roles = await loadViewerRoles(supabase, user.id) } catch (e) {
    if (e instanceof ScopeReadError) return scopeReadFailedResponse()
    throw e
  }
  if (!isAdminRole(roles) && !roles.includes('supervisor') && !roles.includes('sa')) {
    return new Response('Not authorised', { status: 403 })
  }

  const sp = new URL(request.url).searchParams
  const win = validateRawExportWindow(sp.get('periodStart'), sp.get('periodEnd'))
  if (!win.ok) return new Response(win.error, { status: 400 })

  let scope: Awaited<ReturnType<typeof loadDmcScope>>
  try {
    // Closed stores that ran inside the window are part of the file (payroll needs their hours): load the ones with a last day on or
    // after the window start, then keep the ones that served some day of it.
    // withCoverageRead: the file carries exactly the stores the page shows, covered stores included (read-only; RLS keeps the covered dates).
    scope = await withCoverageRead(supabase, user.id, await narrowLoadedDmcScope(supabase, await loadDmcScope(supabase, {
      userId: user.id, roles, clientName: opts.clientName, saParam: sp.get('sa'), termFloor: win.from,
    }), win.from, win.to), win.from, win.to)
  } catch (e) {
    if (e instanceof ScopeReadError) return scopeReadFailedResponse()
    throw e
  }
  const detachmentNameById = new Map(scope.visibleDetachments.map((d) => [d.id, d.name]))
  // The page's chip text, from the same snapshot (null snapshot = number-only labels).
  const groupLabelById = new Map(scope.visibleDetachments.map((d) => [d.id, dtrGroupLabel(d.id, d.store_group, scope.groupSnapshot)]))

  // The page also shows the no-post Day-Offs read-only under their home store's site; the file carries them too, so the Day-off chip and
  // the search keep the same guards. Both come from one read. The DAR conflict check below reads only the own-site `entries`, like the page.
  const { entries, homeStoreDayOffs } = await loadDtrRawEntries(supabase, scope.visibleIds, win)
  const allEntries = [...entries, ...homeStoreDayOffs]
  const actorNameById = await loadActorNames(
    supabase,
    allEntries.map((e) => e.confirmed_by).filter((v): v is string => !!v),
  )

  // The 'flagged' chip counts open DAR/sound-off conflicts on screen, so the file must too — with the
  // grid's own conflict rules. Only that chip pays for the read. A failed read must not become a short file.
  let darOpenConflicts: Set<string> | undefined
  if (sp.get('status') === 'flagged') {
    const loaded = await loadDarContext({ detachmentIds: scope.visibleIds, periodStart: win.from, periodEnd: win.to })
    if (loaded.error) return new Response(loaded.error, { status: 503 })
    // Service-role read: a covered-only store keeps just its covered dates, so the flagged filter cannot reflect other days.
    const darCtx = narrowDarContextToCoverage(loaded, scope.coverageOnly)
    darOpenConflicts = openDarConflictKeys(darCtx, dtrRawEntriesByDet(entries))
  }

  const kept = sortDtrRawEntries(
    filterDtrRawEntries(allEntries, { detachmentNameById, groupLabelById }, { status: sp.get('status'), q: sp.get('q'), darOpenConflicts }),
    detachmentNameById,
  )
  const csv = toCsv(dtrRawColumns({ detachmentNameById, groupLabelById, actorNameById }), kept)
  // Every export of personal hours data is audited (who, which client, which window, how much). Best effort like the other audit
  // writes: logAuditEvent reports its own failures and never blocks the download. Counts and enums only: no search text, no names.
  await logAuditEvent({
    action: AUDIT_ACTIONS.dtr.export.raw,
    resourceType: 'dtr_export',
    request,
    metadata: {
      client: opts.clientSlug,
      period_start: win.from,
      period_end: win.to,
      rows: kept.length,
      detachments: scope.visibleIds.length,
      status_filter: sp.get('status') || null,
      searched: !!sp.get('q'),
      narrowed_by_sa: !!sp.get('sa'),
    },
  })
  return csvResponse(`dtr-raw-${opts.clientSlug}-${win.from}_${win.to}.csv`, csv)
}
