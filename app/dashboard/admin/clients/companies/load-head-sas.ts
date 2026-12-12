import { linkedAccountIds } from '@/lib/account-links/multi-login'
import type { HeadSaRow } from './head-sa-row'

type HeadRow = {
  client_id: string
  employee_id: string
  employees: {
    id: string
    full_name: string | null
    employee_type: string | null
    status: string | null
    user_id: string | null
    linked_user_ids: string[] | null
  } | null
}
type ProfileRow = { id: string; roles: string[] | null; status: string | null }

/**
 * Head SAs per client id (or for one client), with what the editor needs to warn about a head SA
 * who would have no effect (no login / inactive login / login without the sa or supervisor role).
 *
 * Returns null when the GRANTS read failed (after a console.warn) so a caller can tell "no heads" from
 * "could not load". A failed LOGIN lookup alone keeps the rows, flagged unverified:'unavailable'.
 * An admin page must not crash because this advisory panel could not load.
 * (The save path never trusts this data; the RPC re-validates everything.)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadRows(supabase: any, clientId?: string): Promise<Record<string, HeadSaRow[]> | null> {
  try {
    let q = supabase
      .from('sa_client_heads')
      .select('client_id, employee_id, employees(id, full_name, employee_type, status, user_id, linked_user_ids)')
    if (clientId) q = q.eq('client_id', clientId)
    const { data: heads, error } = await q
    if (error) {
      console.warn('[clients] head SA load failed — unavailable', { error })
      return null
    }
    const allHeads = (heads ?? []) as HeadRow[]
    // A grant whose employee row did not come back would be invisible, and Save REPLACES the set —
    // so it would be erased. Treat it as 'could not load' rather than show a partial list.
    if (allHeads.some((h) => !h.employees)) {
      console.warn('[clients] head SA load returned a grant without its employee — unavailable')
      return null
    }
    const headRows = allHeads
    if (headRows.length === 0) return {}

    const loginIds = new Set<string>()
    for (const h of headRows) {
      const { primary, aliases } = linkedAccountIds({
        id: h.employees!.id, user_id: h.employees!.user_id,
        linked_user_ids: h.employees!.linked_user_ids, guard_code: null, full_name: null,
      })
      if (primary) loginIds.add(primary)
      for (const a of aliases) loginIds.add(a)
    }

    const profileById = new Map<string, ProfileRow>()
    let loginLookupFailed = false
    if (loginIds.size > 0) {
      const { data: profiles, error: pErr } = await supabase
        .from('profiles')
        .select('id, roles, status')
        // wide-scope-ok: head SAs' logins
        .in('id', [...loginIds])
      if (pErr) {
        // The grants are real and loaded; only the advisory login verdict is missing. Keep the rows
        // (hiding them would make the editor offer a Save that wipes them) but draw no verdict:
        // 'unavailable' is the same marker the editor already shows after a save it could not re-read.
        console.warn('[clients] head SA login lookup failed — rows kept, login status unknown', { error: pErr })
        loginLookupFailed = true
      } else {
        for (const p of (profiles ?? []) as ProfileRow[]) profileById.set(p.id, p)
      }
    }

    const out: Record<string, HeadSaRow[]> = {}
    for (const h of headRows) {
      const e = h.employees!
      const { primary, aliases } = linkedAccountIds({
        id: e.id, user_id: e.user_id, linked_user_ids: e.linked_user_ids, guard_code: null, full_name: null,
      })
      const logins = [primary, ...aliases]
        .filter((x): x is string => !!x)
        .map((id) => profileById.get(id))
        .filter((p): p is ProfileRow => !!p)
      const usable = logins.filter((p) => p.status === 'active' && (p.roles ?? []).includes('sa'))
      const hasUsableLogin = usable.length > 0
      const row: HeadSaRow = loginLookupFailed ? {
        employeeId: e.id,
        fullName: e.full_name ?? '(unnamed)',
        employeeType: e.employee_type,
        status: e.status,
        linked: false,
        hasUsableLogin: false,
        hasSupervisorRole: null,
        unverified: 'unavailable',
      } : {
        employeeId: e.id,
        fullName: e.full_name ?? '(unnamed)',
        employeeType: e.employee_type,
        status: e.status,
        linked: logins.length > 0,
        hasUsableLogin,
        hasSupervisorRole: hasUsableLogin ? usable.some((p) => (p.roles ?? []).includes('supervisor')) : null,
      }
      ;(out[h.client_id] ??= []).push(row)
    }
    for (const rows of Object.values(out)) rows.sort((a, b) => a.fullName.localeCompare(b.fullName))
    return out
  } catch (err) {
    console.warn('[clients] head SA load threw — unavailable', { error: err })
    return null
  }
}

/**
 * Page loader: every client's heads; null when the grants could not be read. Never `{}` for a failure:
 * the editor would show "No head SA set" with Save enabled, and a save REPLACES the whole set, so it
 * would delete grants that merely failed to load. The caller must lock the editor on null.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadHeadSasByClient(supabase: any): Promise<Record<string, HeadSaRow[]> | null> {
  return loadRows(supabase)
}

/** One client's heads, sorted by name; null when the read failed. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadClientHeadSas(supabase: any, clientId: string): Promise<HeadSaRow[] | null> {
  const all = await loadRows(supabase, clientId)
  return all === null ? null : (all[clientId] ?? [])
}
