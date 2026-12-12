import { POSITION_ORDER } from '@/lib/allowance/types'
import { effectiveStatus, staffCounts, type StaffRow } from '@/lib/staffing/on-duty'
import type { CoverageEntry } from '@/lib/detachments/coverage'

const LEAVE_STATUSES = new Set([
  'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave',
  'on_maternity_leave', 'on_paternity_leave', 'on_201_completion_leave',
  'on_training_leave', 'on_educational_leave',
])

const AWOL_STATUSES = new Set([
  'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
  'under_investigation', 'suspended',
])

/**
 * The detachment's own roster buckets. `on_duty` / `incoming` follow the ONE on-duty rule (spec D3/D4,
 * lib/staffing/on-duty.ts): an issued assignment order is incoming, never on duty; an SA counts only at the main
 * office; an overdue guard is not on duty. `leave` / `awol` count the same effective status over the given rows.
 */
export function bucketsFromStatuses(
  rows: readonly StaffRow[],
  opts: { overdueIds: ReadonlySet<string>; mainOfficeId: string | null },
): { on_duty: number; incoming: number; leave: number; awol: number } {
  const { onDuty, incoming } = staffCounts(rows, opts)
  // Leave / AWOL use the EFFECTIVE status too (an overdue guard is awol_unverified, as on the roster), so every
  // guard lands in exactly one bucket and the cards agree.
  const eff = rows.map((e) => effectiveStatus(e.status, opts.overdueIds.has(e.id)))
  return {
    on_duty: onDuty,
    incoming,
    leave: eff.filter((s) => LEAVE_STATUSES.has(s)).length,
    awol: eff.filter((s) => AWOL_STATUSES.has(s)).length,
  }
}

// `detachment_supervisors` rows (with the employee embed) → the quick-view
// contact lists: Detachment Commander(s) first, then everyone else assigned
// to the site in the canonical command order (POSITION_ORDER), day shift
// before night, then by name. Permanent-out people are hidden, matching the
// Command Drawer's supervisor list; a missing employee embed (RLS / deleted
// row) is dropped rather than shown as a blank name. Duplicate rows for the
// same person in the same position collapse to one.
export type SupervisorRow = {
  position: string | null
  shift: string | null
  employees: { id: string | null; full_name: string | null; status: string | null } | null
}
export type SiteSupervisor = { id: string; name: string; position: string; shift: string | null }

const DC = 'Detachment Commander'
const SHIFT_RANK: Record<string, number> = { DS: 0, NS: 1 }

export function supervisorContactsFromRows(
  rows: SupervisorRow[],
  isPermanentOut: (status: string | null) => boolean,
): { commanders: { id: string; name: string }[]; others: SiteSupervisor[] } {
  const seen = new Set<string>()
  const all: SiteSupervisor[] = []
  for (const r of rows) {
    const e = r.employees
    const position = r.position?.trim() || '—'
    if (!e?.id || isPermanentOut(e.status)) continue
    const key = `${e.id}|${position}`
    if (seen.has(key)) continue
    seen.add(key)
    all.push({ id: e.id, name: e.full_name?.trim() || '—', position, shift: r.shift ?? null })
  }
  const rank = (p: string) => {
    const i = (POSITION_ORDER as readonly string[]).indexOf(p)
    return i === -1 ? POSITION_ORDER.length : i
  }
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)
  return {
    commanders: all.filter((s) => s.position === DC).map(({ id, name }) => ({ id, name })).sort(byName),
    others: all
      .filter((s) => s.position !== DC)
      .sort((a, b) =>
        rank(a.position) - rank(b.position)
        || (SHIFT_RANK[a.shift ?? ''] ?? 2) - (SHIFT_RANK[b.shift ?? ''] ?? 2)
        || byName(a, b)),
  }
}

// Which employees' mobile numbers the quick view may read. The DC's number is
// already shown to every clients-section viewer (map popup, critically-short
// CSV); the other supervisors' numbers are otherwise surfaced only behind the
// human-resources section, so they are read only for viewers who have it.
export function contactLookupIds(
  sup: { commanders: { id: string }[]; others: { id: string }[] },
  canSeeHr: boolean,
): string[] {
  return [...new Set([...sup.commanders, ...(canSeeHr ? sup.others : [])].map((p) => p.id))]
}

/** What the detachment page and the drawer need to know about the pool (spec §4/§6.2). Plain data (RSC-safe). */
export type PanelPool =
  | {
      kind: 'own'; mainId: string; subCount: number
      authorized: number; onDuty: number; incoming: number
      regDs: number; regNs: number; augDs: number; augNs: number
    }
  | { kind: 'pooled'; mainId: string; mainName: string }

/** A main (or an unlinked detachment) carries the pool's figures; a sub carries only its main's identity —
 *  never the pool's numbers (a sub has no verdict). The entry must come from `getCoverageForDetachments(..., { withRelievers: true })`. */
export function panelPoolFrom(entry: CoverageEntry): PanelPool {
  if (entry.kind === 'pooled') return { kind: 'pooled', mainId: entry.mainId, mainName: entry.mainName }
  const atom = entry.atom
  if (!atom) throw new Error('panelPoolFrom needs an entry read with withRelievers')
  return {
    kind: 'own', mainId: entry.mainId, subCount: entry.subIds.length,
    authorized: entry.authorized, onDuty: entry.onDuty, incoming: entry.incoming,
    regDs: atom.regDs, regNs: atom.regNs, augDs: atom.augDs, augNs: atom.augNs,
  }
}

type PanelIdof = { ds: number; ns: number; dsAug: number; nsAug: number; validUntil: string | null; savedCount?: boolean }

/** Props for `AuthorizedHeadcountCard`, shared by the command drawer and the list row's expanded panel. A main with
 *  subs shows the pool's numbers ("Pool: {name} + N sub"); a sub shows its own posts and "pooled with <main>". */
export function headcountCardPropsFrom(data: {
  idof: PanelIdof | null
  rosterCounts: { on_duty: number; incoming: number }
  pool: PanelPool
  /** This detachment's name — the pool label names the main ("Pool: Acme + 1 sub"). */
  name: string
}): { idof: PanelIdof | null; onDutyCount: number; incoming: number; pooledWith: string | null; poolLabel: string | null } {
  const { idof, rosterCounts, pool, name } = data
  if (pool.kind === 'pooled') {
    return { idof, onDutyCount: rosterCounts.on_duty, incoming: rosterCounts.incoming, pooledWith: pool.mainName, poolLabel: null }
  }
  if (pool.subCount > 0) {
    return {
      idof: { ds: pool.regDs, ns: pool.regNs, dsAug: pool.augDs, nsAug: pool.augNs, validUntil: idof?.validUntil ?? null },
      onDutyCount: pool.onDuty, incoming: pool.incoming, pooledWith: null, poolLabel: `Pool: ${name} + ${pool.subCount} sub`,
    }
  }
  return { idof, onDutyCount: rosterCounts.on_duty, incoming: rosterCounts.incoming, pooledWith: null, poolLabel: null }
}
