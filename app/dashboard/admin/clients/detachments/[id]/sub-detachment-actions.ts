'use server'

// Link / unlink a sub-detachment under a main detachment (the Sub-detachments panel on the main's page). Each call
// writes parent_detachment_id on the SUB row only, with the SESSION client so the detachments_pool_integrity trigger
// runs as the admin and its allowlisted messages (lib/detachments/pool-copy.ts) come back through
// mapTerminationDbError. No revalidatePath: the page is heavy (CLAUDE.md revalidate trap), so the panel calls
// router.refresh() on success.

import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { mapTerminationDbError, TERMINATION_COPY } from '@/lib/detachments/termination'
import { POOL_COPY } from '@/lib/detachments/pool-copy'
import { MAX_LINK_BATCH, type LinkItemResult } from './sub-detachment-limits'
import { UUID_RE } from '@/lib/uuid'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { tokenizeDetachmentSearch } from '@/lib/detachment-search-tokens'
import { explainSubSite, type SiteFacts, type SiteVerdict } from './sub-site-reasons'

type Result = { ok: true } | { ok: false; error: string }

const INVALID = 'Invalid detachment.'
// Server hardening: the panel only offers top-level detachments (onlyTopLevel), so this guards a stale tab / direct call.
const ALREADY_SUB = 'This detachment is already a sub-detachment of another main detachment — unlink it first.'

// Auth gates (role + Clients-edit), then the per-user write rate limit, before any DB read or write.
async function gateWrite(): Promise<Result> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { ok: false, error: gate.error }
  const rl = await rateGate('default_server_action', `user:${gate.access.userId}`, {
    userId: gate.access.userId,
    resourceType: 'detachment',
  })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'default_server_action').message }
  return { ok: true }
}

async function auditPoolChange(action: string, mainId: string, subId: string): Promise<void> {
  try {
    await logAuditEvent({ action, resourceType: 'detachment', resourceId: subId, metadata: { mainId, subId } })
  } catch (e) {
    if ((e as { digest?: string }).digest?.startsWith('NEXT_REDIRECT')) throw e
    // The link itself is committed; a lost audit row must not turn a success into a failure.
    console.error('[audit] sub-detachment pool change audit failed (non-fatal)', { action, mainId, subId, error: e })
  }
}

type SessionClient = Awaited<ReturnType<typeof createClient>>

// The conditional link write shared by the single and batch actions (callers have already run gateWrite + id checks).
async function linkOne(supabase: SessionClient, mainId: string, subId: string): Promise<Result> {
  if (mainId === subId) return { ok: false, error: POOL_COPY.selfParent }
  // Never silently re-parent: a sub that already has a DIFFERENT main must be unlinked first (and that audited).
  const { data: current, error: readError } = await supabase
    .from('detachments')
    .select('parent_detachment_id')
    .eq('id', subId)
    .maybeSingle()
  if (readError) return { ok: false, error: TERMINATION_COPY.generic }
  if (!current) return { ok: false, error: INVALID } // the sub is gone
  const currentMain = (current as { parent_detachment_id?: string | null }).parent_detachment_id ?? null
  if (currentMain && currentMain !== mainId) return { ok: false, error: ALREADY_SUB }

  // Conditional on the parent we read (NULL, or this same main): two admins who both read an unlinked sub must not
  // both succeed and silently re-parent each other. Mirrors unlinkSubDetachment.
  const base = supabase.from('detachments').update({ parent_detachment_id: mainId }).eq('id', subId)
  const { data, error } = await (currentMain ? base.eq('parent_detachment_id', currentMain) : base.is('parent_detachment_id', null)).select('id')
  if (error) return { ok: false, error: mapTerminationDbError(error) }
  if (!data || data.length === 0) return { ok: false, error: ALREADY_SUB } // linked elsewhere under us: nothing written, nothing to audit

  await auditPoolChange(AUDIT_ACTIONS.detachment.pool_link, mainId, subId)
  return { ok: true }
}

export async function linkSubDetachment(mainId: string, subId: string): Promise<Result> {
  const g = await gateWrite()
  if (!g.ok) return g
  if (!UUID_RE.test(mainId) || !UUID_RE.test(subId)) return { ok: false, error: INVALID }
  return linkOne(await createClient(), mainId, subId)
}

// "Add selected": gates and one rate-limit token for the whole click, then each link on its own — independent writes,
// so one refusal (e.g. a different area) never blocks or undoes the others. The trigger still judges every row.
export async function linkSubDetachments(
  mainId: string,
  subIds: string[],
): Promise<{ ok: true; results: LinkItemResult[] } | { ok: false; error: string }> {
  const g = await gateWrite()
  if (!g.ok) return g
  // Size is judged on the RAW list (a 51-long list of one id is still an oversized request), then duplicates drop.
  if (!UUID_RE.test(mainId) || !Array.isArray(subIds) || subIds.length > MAX_LINK_BATCH) return { ok: false, error: INVALID }
  const ids = [...new Set(subIds)]
  if (ids.length === 0 || ids.some((id) => typeof id !== 'string' || !UUID_RE.test(id))) {
    return { ok: false, error: INVALID }
  }
  const supabase = await createClient()
  const results: LinkItemResult[] = []
  for (const subId of ids) {
    const r = await linkOne(supabase, mainId, subId)
    results.push(r.ok ? { id: subId, ok: true } : { id: subId, ok: false, error: r.error })
  }
  return { ok: true, results }
}

export async function unlinkSubDetachment(subId: string): Promise<Result> {
  const g = await gateWrite()
  if (!g.ok) return g
  if (!UUID_RE.test(subId)) return { ok: false, error: INVALID }

  const supabase = await createClient()
  // Read the main it leaves so the audit row names both ends of the link.
  const { data: current, error: readError } = await supabase
    .from('detachments')
    .select('parent_detachment_id')
    .eq('id', subId)
    .maybeSingle()
  if (readError) return { ok: false, error: TERMINATION_COPY.generic }
  const mainId = (current as { parent_detachment_id?: string | null } | null)?.parent_detachment_id ?? null
  if (!mainId) return { ok: true } // already unlinked (or gone): nothing to undo

  // Conditional on the main we read: a concurrent re-link to another main must not be unlinked and mis-audited as ours.
  const { data: updated, error } = await supabase
    .from('detachments')
    .update({ parent_detachment_id: null })
    .eq('id', subId)
    .eq('parent_detachment_id', mainId)
    .select('id')
  if (error) return { ok: false, error: mapTerminationDbError(error) }
  if (!updated || updated.length === 0) return { ok: true } // changed under us: nothing of ours to undo, nothing to audit

  await auditPoolChange(AUDIT_ACTIONS.detachment.pool_unlink, mainId, subId)
  return { ok: true }
}

// "Can't find a site?" search on the panel: any detachment by name or city, each with the one reason it can't be added
// (or "in the list above"). Same gates as the link actions (the search is only offered to admins who can edit Clients).
// Bounded: at most SITE_SEARCH_LIMIT rows, 5 search words, 80 characters; the two follow-up reads cover only those rows.
// Closed sites and this main itself are searched too, because "closed" and "this detachment" are reasons it explains.
const SITE_SEARCH_LIMIT = 20
const SEARCH_FAILED = 'Search failed. Try again.'

export type SiteSearchRow = { id: string; name: string; city: string | null } & Pick<SiteVerdict, 'kind' | 'text' | 'href' | 'linkLabel'>

type SiteRead = Omit<SiteFacts, 'client_name' | 'parent_name' | 'has_subs'> & {
  city: string | null
  clients: { name: string | null } | null
}

export async function searchSubSites(
  mainId: string,
  query: string,
): Promise<{ ok: true; rows: SiteSearchRow[] } | { ok: false; error: string }> {
  const g = await gateWrite()
  if (!g.ok) return g
  if (!UUID_RE.test(mainId) || typeof query !== 'string') return { ok: false, error: INVALID }
  const tokens = tokenizeDetachmentSearch(query.slice(0, 80)).slice(0, 5)
  if (tokens.length === 0) return { ok: true, rows: [] }

  const supabase = await createClient()
  try {
    const { data: mainRow, error: mainErr } = await supabase
      .from('detachments').select('id, name, client_id, area, status, end_date, clients(name)').eq('id', mainId).maybeSingle()
    if (mainErr) throw mainErr
    if (!mainRow) return { ok: false, error: INVALID }
    const m = mainRow as unknown as {
      id: string; name: string; client_id: string | null; area: string | null; status: string; end_date: string | null
      clients: { name: string | null } | null
    }

    // Name or city, every word must match (multiple .or() calls AND), like the detachment picker.
    let q = supabase.from('detachments')
      .select('id, name, city, status, end_date, is_main_office, client_id, area, parent_detachment_id, clients(name)')
    for (const t of tokens) q = q.or(`name.ilike.%${t}%,city.ilike.%${t}%`)
    const { data, error } = await q.order('name').order('id').limit(SITE_SEARCH_LIMIT)
    if (error) throw error
    const found = (data ?? []) as unknown as SiteRead[]
    if (found.length === 0) return { ok: true, rows: [] }

    const ids = found.map((r) => r.id)
    const parentIds = [...new Set(found.map((r) => r.parent_detachment_id).filter((p): p is string => !!p))]
    const [parents, children] = await Promise.all([
      parentIds.length === 0
        ? Promise.resolve([] as { id: string; name: string }[])
        : fetchAllRows<{ id: string; name: string }>(() => supabase.from('detachments').select('id, name').in('id', parentIds)),
      fetchAllRows<{ id: string; parent_detachment_id: string }>(
        () => supabase.from('detachments').select('id, parent_detachment_id').in('parent_detachment_id', ids)),
    ])
    const parentName = new Map(parents.map((p) => [p.id, p.name]))
    const mains = new Set(children.map((c) => c.parent_detachment_id))

    const today = getRequestTodayPHT()
    const main = { id: m.id, name: m.name, client_id: m.client_id, client_name: m.clients?.name ?? null, area: m.area, status: m.status, end_date: m.end_date }
    return {
      ok: true,
      rows: found.map((r) => {
        const v = explainSubSite({
          id: r.id, name: r.name, status: r.status, end_date: r.end_date, is_main_office: r.is_main_office === true,
          client_id: r.client_id, client_name: r.clients?.name ?? null, area: r.area,
          parent_detachment_id: r.parent_detachment_id, parent_name: r.parent_detachment_id ? parentName.get(r.parent_detachment_id) ?? null : null,
          has_subs: mains.has(r.id),
        }, main, today)
        return { id: r.id, name: r.name, city: r.city, kind: v.kind, text: v.text, href: v.href, linkLabel: v.linkLabel }
      }),
    }
  } catch (e) {
    console.error('[sub-detachments] site search failed', { mainId, error: e })
    return { ok: false, error: SEARCH_FAILED }
  }
}
