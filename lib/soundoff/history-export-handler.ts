// lib/soundoff/history-export-handler.ts
//
// The GET behind `/dashboard/reports/guard/soundoff/export` — raw sound-off CSV.
// Same gate and scope as the History page (soundoffHistoryScope + the shared
// history-filter), then: a bounded window (≤ 93 days), `deleted_at IS NULL`, every
// row paged. Server-side scope is the security boundary — a scoped viewer's
// `det` / `client` / `sa` can only ever NARROW inside their own assignments.
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { csvResponse } from '@/lib/csv'
import { loadViewerRoles, ScopeReadError, scopeReadFailedResponse } from '@/lib/export/scope-read'
import { soundoffHistoryScope } from '@/lib/soundoff/history-scope'
import { validateRawExportWindow } from '@/lib/export/raw-window'
import {
  loadHistoryScopeDetachmentIds, loadClientHistoryDetachments, loadSaDetachmentIds, resolveHistoryDetachmentIds,
} from '@/lib/soundoff/history-filter'
import { buildSoundoffCsv, loadClientNames, loadSoundoffExportRows } from '@/lib/soundoff/history-export'
import { UUID_RE } from '@/lib/uuid'

export async function soundoffHistoryExportResponse(request: Request): Promise<Response> {
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  let roles: string[]
  try { roles = await loadViewerRoles(supabase, user.id) } catch (e) {
    if (e instanceof ScopeReadError) return scopeReadFailedResponse()
    throw e
  }
  const { canSeeAll, scopeToAssigned } = soundoffHistoryScope(roles)
  // The page also serves a guard their OWN history; the export is the staff view only.
  if (!canSeeAll) return new Response('Not authorised', { status: 403 })

  const sp = new URL(request.url).searchParams
  const det = sp.get('det') || null
  const client = sp.get('client') || null
  const sa = sp.get('sa') || null
  for (const [name, v] of [['det', det], ['client', client], ['sa', sa]] as const) {
    // A malformed id can only be a hand-edited link; PostgREST would 500 on it.
    if (v && !UUID_RE.test(v)) return new Response(`Invalid ${name} filter.`, { status: 400 })
  }
  const win = validateRawExportWindow(sp.get('from'), sp.get('to'))
  if (!win.ok) return new Response(win.error, { status: 400 })

  let effectiveDetIds: string[] | null
  try {
    const scopedDetachmentIds = scopeToAssigned ? (await loadHistoryScopeDetachmentIds(supabase, user.id)).scoped : null
    // The page's client filter = that client's active detachments plus its closed ones served in the window.
    const clientDetachments = client && !det
      ? await loadClientHistoryDetachments(supabase, client, win)
      : []
    effectiveDetIds = resolveHistoryDetachmentIds({
      det, client, clientDetachments,
      saDetachmentIds: sa ? await loadSaDetachmentIds(supabase, sa) : null,
      scopedDetachmentIds,
    })
  } catch (e) {
    // Every read in this block decides WHICH rows the file may contain (a paged read
    // that errors throws a FetchAllRowsError, not a ScopeReadError) — fail closed.
    if (!(e instanceof ScopeReadError)) console.error('soundoff export: scope read failed', e)
    return scopeReadFailedResponse()
  }

  const [rows, clientNameById] = await Promise.all([
    loadSoundoffExportRows(supabase, effectiveDetIds, win),
    loadClientNames(supabase),
  ])
  return csvResponse(`guard-soundoffs-${win.from}_${win.to}.csv`, buildSoundoffCsv(rows, clientNameById, new URL(request.url).origin))
}
