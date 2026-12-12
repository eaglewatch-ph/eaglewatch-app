import { canEditSection, type AdminAccess } from '@/lib/admin-rbac/access'

/**
 * Whether the DMC grid should offer Resolve on a DAR / sound-off conflict. Mirrors resolveDarConflict
 * (lib/dmc/resolve-conflict.ts): an admin needs Manhour edit (the DAR amend right, since use_soundoff
 * rewrites the DAR); a non-admin is admitted by per-date coverage, which the grid's
 * `dar.canAmendDates` already carries, so nothing more is asked of them here.
 */
export function canResolveDmcConflicts(isAdmin: boolean, access: AdminAccess | null): boolean {
  return isAdmin ? canEditSection(access, 'manhour') : true
}
