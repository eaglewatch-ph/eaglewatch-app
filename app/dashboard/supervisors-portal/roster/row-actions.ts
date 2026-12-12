// app/dashboard/supervisors-portal/roster/row-actions.ts

// Pure gating for the per-row "⋯" quick-file menu on the supervisor roster.
// Kept free of React so it can be unit-tested in isolation.
//
// Gating rules (match the existing roster conventions in constants.ts):
//  - "File movement" appears wherever the section already lets the viewer open
//    the movement modal (`canFileMovement`). On the On-Duty / Out sections that
//    is always true; on Permanent Out it follows the section's `showMovement`
//    (admin-only) gate.
//  - "File request" is offered to supervisors AND admins (both can file a guard
//    request — admins use the same FileRequestShortcut flow as the employee
//    profile / queue "+ New Request"), but only on the On-Duty-style sections,
//    matching today's behavior where the four request types live only in
//    ONDUTY_ORDER. Out / Permanent-Out guards are not offered new requests here.
//  - "Movements & Requests" (history) is a Link-based navigation action (not a
//    modal-opening callback) to the Movements & Requests tab, pre-filtered to
//    this guard. Unconditional — every section, every guard, always last —
//    because history/records lookup applies regardless of what else the
//    viewer is allowed to file right now.

export type RosterRowActionKey = 'movement' | 'request' | 'history'

export type RosterRowAction = {
  key: RosterRowActionKey
  label: string
}

export function rosterRowActions({
  section,
  isAdmin,
  canFileMovement,
}: {
  section: 'on_duty' | 'on_leave' | 'out'
  isAdmin: boolean
  canFileMovement: boolean
}): RosterRowAction[] {
  const items: RosterRowAction[] = []
  if (canFileMovement) {
    items.push({ key: 'movement', label: 'File movement' })
  }
  if (section === 'on_duty') {
    items.push({ key: 'request', label: 'File request' })
  }
  items.push({ key: 'history', label: 'Movements & Requests' })
  return items
}
