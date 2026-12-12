// lib/sa-scope/head-chips.ts
// Server loader behind the admin "Head SA · <client>" chips (Supervisors tab + employee profile).
// Fails SAFE: any error means "no chips" plus a console.warn — a decoration must never take a page down.
import { isHeadGrantEffective } from './head-grant'

export type HeadChipInfo = {
  /** Clients this employee is a head SA of (sorted by name). */
  clientNames: string[]
  /** The grant exists but has no effect (not an SA, or permanently out) — render greyed. */
  inactive: boolean
}

export type HeadChipEmployee = { id: string; employeeType: string | null; status: string | null }

/**
 * The SA rows of a Supervisors-tab allowance table, as chip-lookup input. A row is an SA row when its
 * position is Security Assistant or the picker data types it 'sa'. An employee_type we could not read
 * is null — never assumed 'sa': a guard-typed employee holding the SA position title would otherwise
 * get an ACTIVE chip for a grant the DB helper ignores.
 */
export function deriveSaChipEmployees(
  rows: Array<{ employee_id: string; position: string | null }>,
  typeById: Map<string, string | null | undefined>,
  statusById: Map<string, { status: string | null } | undefined>,
): HeadChipEmployee[] {
  return rows
    .filter((r) => r.position === 'Security Assistant' || typeById.get(r.employee_id) === 'sa')
    .map((r) => ({
      id: r.employee_id,
      employeeType: typeById.get(r.employee_id) ?? null,
      status: statusById.get(r.employee_id)?.status ?? null,
    }))
}

export async function loadHeadChipInfo(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  employees: HeadChipEmployee[],
): Promise<Record<string, HeadChipInfo>> {
  const out: Record<string, HeadChipInfo> = {}
  const ids = [...new Set(employees.map((e) => e.id))]
  if (ids.length === 0) return out
  try {
    const res = await Promise.resolve(
      supabase
        .from('sa_client_heads')
        .select('employee_id, clients(name)')
        // wide-scope-ok: SAs on this page (a handful, never a whole client)
        .in('employee_id', ids),
    )
    if (res.error) {
      console.warn('[head-sa] chip lookup failed; showing no chips', { error: res.error })
      return out
    }
    const names = new Map<string, string[]>()
    for (const r of (res.data ?? []) as { employee_id: string; clients: { name: string | null } | { name: string | null }[] | null }[]) {
      const c = Array.isArray(r.clients) ? r.clients[0] : r.clients
      if (!c?.name) continue
      const list = names.get(r.employee_id) ?? []
      list.push(c.name)
      names.set(r.employee_id, list)
    }
    const byId = new Map(employees.map((e) => [e.id, e]))
    for (const [id, list] of names) {
      const e = byId.get(id)
      out[id] = {
        clientNames: list.sort((a, b) => a.localeCompare(b)),
        inactive: !isHeadGrantEffective(e?.employeeType, e?.status),
      }
    }
  } catch (e) {
    console.warn('[head-sa] chip lookup threw; showing no chips', { error: e })
    return {}
  }
  return out
}
