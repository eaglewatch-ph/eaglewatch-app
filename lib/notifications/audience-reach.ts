// lib/notifications/audience-reach.ts
//
// "Does this audience reach anybody at all?" — evaluated for EVERY row on the
// notification Settings page.
//
// AudiencePreview already answers this per row, but only after the admin
// clicks "Who gets this?", which is why four admin:training.* kinds sat
// pointed at departments that do not exist ('training', 'human-resources')
// for weeks while writing hundreds of in-app rows and emailing nobody. This
// module is the passive version: one census query for the whole page, then a
// pure per-row check, so a dead audience is visible without a click.
//
// Deliberately NOT resolveAudience() per row — that is a DB round-trip each,
// ~112 of them on a page that already does six.
import type { AudienceTarget } from './registry-types'

/** Head-count of every static target the registry can name. Built once per
 *  page render by getStaffingCensus(). */
export type StaffingCensus = {
  superAdmins: number
  departmentManagers: number
  admins: number
  /** classification → count of ACTIVE profiles carrying it. */
  adminClass: Record<string, number>
  managerClass: Record<string, number>
}

/** Targets resolved from per-event context, not from a role — they can't be
 *  counted ahead of time, and their presence means the audience is NOT dead.
 *  Mirrors CONTEXTUAL in settings/audience-partition.ts. */
const CONTEXTUAL = new Set([
  'detachment_supervisor', 'filing_supervisor', 'subject_guard',
  'coguards', 'filer', 'assignee',
])

export type ReachVerdict = {
  /** UPPER BOUND on people matched by the role/classification targets today.
   *  Targets are summed, so someone who is both an owner and a deployment
   *  admin is counted twice — only its zero/non-zero-ness is meaningful, which
   *  is all `reachesNobody` needs. Do NOT render this as a recipient count;
   *  AudiencePreview resolves the real, de-duplicated list. */
  staticCount: number
  /** Audience contains a target only resolvable when the event fires. */
  hasContextual: boolean
  /** Caller keeps its own legacy recipient logic — reach is unknowable here. */
  retain: boolean
  /** True only when nothing in this audience can ever produce a recipient. */
  reachesNobody: boolean
}

/** Pure: how many people a registry audience reaches right now.
 *
 *  `reachesNobody` is deliberately conservative — it is true only when there
 *  is no contextual target, no retain flag, no external address AND the static
 *  head-count is zero. An empty audience counts as dead too: dispatch's
 *  empty-audience floor would fall back to legacy routing, which is precisely
 *  the silent state worth flagging. */
export function staticAudienceReach(
  audience: AudienceTarget[] | null | undefined,
  census: StaffingCensus,
): ReachVerdict {
  const targets = audience ?? []
  const retain = targets.some((t) => t.t === 'retain')
  const hasContextual = targets.some((t) => CONTEXTUAL.has(t.t))
  let staticCount = 0

  for (const t of targets) {
    switch (t.t) {
      case 'owner': staticCount += census.superAdmins; break
      case 'department_manager_global': staticCount += census.departmentManagers; break
      case 'all_admins': staticCount += census.admins; break
      case 'class_admin': staticCount += census.adminClass[(t as { c?: string }).c ?? ''] ?? 0; break
      case 'class_manager': staticCount += census.managerClass[(t as { c?: string }).c ?? ''] ?? 0; break
      // A named user or a literal mailbox is a recipient by construction.
      case 'specific_users': staticCount += ((t as { ids?: string[] }).ids ?? []).length; break
      case 'external_emails': staticCount += ((t as { emails?: string[] }).emails ?? []).length; break
      default: break
    }
  }

  return {
    staticCount,
    hasContextual,
    retain,
    reachesNobody: staticCount === 0 && !hasContextual && !retain,
  }
}
