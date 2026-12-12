// RLS does the scoping (spec §3): no arrays are passed. This only decides what the
// page HIDES for a non-admin (SA + Owner filters, the per-100-guard-days tile) and
// the header copy.
//
// A non-admin viewer (SA or supervisor) now reads more than "your incidents":
// the policy's shared-detachment arm (D16, docs/superpowers/plans/2026-09-04-
// ci-stats-AMENDMENTS.md) also admits incidents filed at any detachment they
// supervise, so `headerScope` says so rather than under-describing it. Still
// deliberately vague about WHICH non-admin role — an SA also gains their own
// detachments' rows the same way (D16), so the copy reads correctly for both.
// `isSa` is carried separately from `isAdmin` because they are NOT complements
// (Codex review 2026-09-11, finding 10). D16 admits pure supervisors to this
// page, so `!isAdmin` is no longer a sound test for "is a Security Assistant" —
// and assignIncident() refuses a supervisor via requireSaOrAdmin(), so treating
// one as an SA offered a control that could only fail. requireSaOrAdmin()
// already returns isSa; it just was not threaded this far.
export type CiViewer = { isAdmin: boolean; isSa: boolean; userId: string; employeeId: string | null; ownFiledIds: string[] }
export function viewerFlags(v: CiViewer) {
  return { showPeopleFilters: v.isAdmin, showGuardDays: v.isAdmin, headerScope: v.isAdmin ? 'all incidents' : 'your incidents & detachments' }
}
