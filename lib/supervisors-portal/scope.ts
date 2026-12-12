export type PortalAccessLike = {
  isAdmin: boolean
  isSupervisor: boolean
  detachmentIds: string[]
  supervisors: { id: string; detachmentIds: string[] }[]
}

export type PortalScopeParams = {
  det?: string
  sup?: string
  view?: string
}

export type PortalScope = {
  /** Effective detachment IDs to aggregate the Home cards over. */
  scopeIds: string[]
  /** Admin landed on Home without selecting a detachment/supervisor — show a "pick" prompt instead of aggregating across everything. */
  mustPick: boolean
}

/**
 * Resolve the effective detachment scope for the supervisor-portal Home
 * screen. Mirrors the precedence in roster/page.tsx (det > sup > view >
 * default), intersected with the caller's own access so a tampered URL
 * can't widen scope.
 */
export function resolvePortalScopeIds(
  params: PortalScopeParams,
  access: PortalAccessLike,
): PortalScope {
  const allowed = new Set(access.detachmentIds)

  // 1. Explicit single detachment wins.
  if (params.det) {
    return { scopeIds: allowed.has(params.det) ? [params.det] : [], mustPick: false }
  }

  // 2. Admin-only: a chosen supervisor or previewed officer.
  const supId = params.sup || (access.isAdmin ? params.view : undefined)
  if (access.isAdmin && supId) {
    const sup = access.supervisors.find((s) => s.id === supId)
    const ids = sup ? sup.detachmentIds.filter((id) => allowed.has(id)) : []
    return { scopeIds: ids, mustPick: false }
  }

  // 3. Non-admin supervisor → all their detachments.
  if (!access.isAdmin) {
    return { scopeIds: access.detachmentIds, mustPick: false }
  }

  // 4. Admin with nothing selected → don't aggregate across the whole company.
  return { scopeIds: [], mustPick: true }
}

// ─── Roster scope resolver ──────────────────────────────────────────────
//
// Shared by any portal page that needs det/dets/sup/view/client precedence —
// returns a discriminated union instead of JSX so callers render their own
// empty state.

export type RosterScopeAccess = Omit<PortalAccessLike, 'supervisors'> & {
  detachments: { id: string; name: string; status: string; clientId: string | null; clientName: string | null }[]
  supervisors: { id: string; fullName: string; employeeType: string; detachmentIds: string[] }[]
}

export type RosterScopeParams = {
  det?: string
  dets?: string
  sup?: string
  view?: string
  client?: string
}

export type RosterScope =
  | {
      ok: true
      /** Effective detachment IDs in scope — always intersected with the caller's access. */
      scopeIds: string[]
      /** Multiple detachments rolled into one view — drives the "combined" header styling. */
      combinedMode: boolean
      /** Header label: the picked supervisor/officer, 'My Detachments', or the derived owning SA. */
      supervisorName: string | null
      /** False when an admin is previewing as a supervisor/officer — gates admin-only UI. */
      effectiveIsAdmin: boolean
      /** Officer UUID an admin is previewing as via ?view= (null for legacy 'supervisor' or no preview). */
      viewingAsOfficerId: string | null
      /** True for a non-admin supervisor with >1 detachment — show the bubble picker. */
      showBubblePicker: boolean
      /** Detachments the picker offers (the supervisor's own); empty when hidden. */
      pickerDetachments: RosterScopeAccess['detachments']
      /** The picker's current selection (= scopeIds); empty when hidden. */
      pickerSelectedIds: string[]
      /** Spec §8: every detachment the VIEWER reaches, not just the page filter — drives poolVisibility (a pool
       *  whose main is outside it reads 'sub-only'). null = admin, not previewing (sees everything). An admin
       *  previewing an officer gets the PREVIEWED user's set, never null. */
      viewerAccessibleIds: string[] | null
    }
  | { ok: false; title: string; body: string }

/**
 * Resolve the effective detachment scope for supervisor-portal pages.
 * Governs det > sup > view-as-officer > non-admin auto-combined >
 * admin-with-dets > pick-prompt precedence, intersected with the caller's
 * access so a tampered URL can't widen scope. Shared by the Roster page and
 * the Movements & Requests page — do not fork this logic per page.
 */
export function resolveRosterScope(
  params: RosterScopeParams,
  access: RosterScopeAccess,
): RosterScope {
  const { det, dets, sup, view, client } = params

  // view can be an officer UUID (new) or legacy 'supervisor' string
  const viewingAsOfficerId = access.isAdmin && view && view !== 'supervisor' ? view : null
  const viewingAsSupervisor = access.isAdmin && (view === 'supervisor' || !!viewingAsOfficerId)
  const effectiveIsAdmin = access.isAdmin && !viewingAsSupervisor

  // Bubble-picker selection (supervisors with >1 detachment). Comma-separated
  // detachment IDs; intersected with access.detachmentIds so a tampered URL
  // can't widen scope beyond what the supervisor actually owns.
  const requestedDets = dets
    ? dets.split(',').map((s) => s.trim()).filter(Boolean)
    : null
  const filteredDets = requestedDets
    ? requestedDets.filter((id) => access.detachmentIds.includes(id))
    : null

  // Determine mode & scope
  let scopeIds: string[] = []
  let combinedMode = false
  let supervisorName: string | null = null

  if (det) {
    // Single-detachment mode (det wins over everything)
    if (!access.detachmentIds.includes(det)) {
      return { ok: false, title: 'Access denied', body: "You don't have access to this detachment." }
    }
    scopeIds = [det]
  } else if (sup) {
    // Combined supervisor mode (admin picked a supervisor from the header filter)
    const supervisor = access.supervisors.find((s) => s.id === sup)
    if (!supervisor) {
      return { ok: false, title: 'Supervisor not found', body: 'This supervisor has no assigned detachments you can view.' }
    }
    supervisorName = supervisor.fullName
    const allowed = new Set(access.detachmentIds)
    scopeIds = supervisor.detachmentIds.filter((id) => allowed.has(id))
    if (scopeIds.length === 0) {
      return { ok: false, title: 'No accessible detachments', body: "This supervisor's detachments are outside your current access." }
    }
    combinedMode = true
  } else if (viewingAsOfficerId) {
    // Admin previewing as a specific officer — scope to that officer's detachments
    const officer = access.supervisors.find((s) => s.id === viewingAsOfficerId)
    if (!officer) {
      return { ok: false, title: 'Officer not found', body: 'This officer has no assigned detachments.' }
    }
    supervisorName = officer.fullName
    const allowed = new Set(access.detachmentIds)
    let ofDets = officer.detachmentIds.filter((id) => allowed.has(id))
    if (client) {
      const clientSet = new Set(access.detachments.filter((d) => d.clientId === client).map((d) => d.id))
      ofDets = ofDets.filter((id) => clientSet.has(id))
    }
    if (ofDets.length === 0) {
      return { ok: false, title: 'No detachments found', body: 'This officer has no detachments under the selected client.' }
    }
    scopeIds = ofDets
    combinedMode = scopeIds.length > 1
  } else if (!access.isAdmin && access.isSupervisor && access.detachmentIds.length > 0) {
    // Non-admin supervisor — auto-combined across their assigned detachments,
    // optionally narrowed by ?dets= bubble-picker selection. Empty/missing
    // selection falls back to "all" so first-time visitors see the same view
    // they always have.
    scopeIds = filteredDets && filteredDets.length > 0 ? filteredDets : access.detachmentIds
    supervisorName = 'My Detachments'
    combinedMode = scopeIds.length > 1
    if (scopeIds.length === 1) {
      // Single det assigned → use single-detachment mode (no need for "combined" styling)
      combinedMode = false
    }
  } else if (access.isAdmin && filteredDets && filteredDets.length > 0) {
    // Admin arrived with ?dets= (e.g. Demand page row click for a clustered
    // supervisor). Show a combined roster scoped to exactly those detachments.
    scopeIds = filteredDets
    combinedMode = scopeIds.length > 1
    // Try to derive the supervisor name from the SA assigned to all members.
    const owningSa = access.supervisors.find((s) => {
      if (s.employeeType !== 'sa') return false
      return scopeIds.every((id) => s.detachmentIds.includes(id))
    })
    supervisorName = owningSa?.fullName ?? (combinedMode ? 'Selected detachments' : null)
  } else {
    return { ok: false, title: 'Pick a detachment or supervisor', body: 'Choose a detachment or supervisor from the header to view a roster.' }
  }

  // Show the bubble picker only when the supervisor has >1 detachment to
  // choose from. We pass the raw `access.detachments` for that supervisor
  // (filtered to ones they own) plus their current selection.
  const showBubblePicker = !access.isAdmin && access.isSupervisor && access.detachmentIds.length > 1
  const pickerDetachments = showBubblePicker
    ? access.detachments.filter((d) => access.detachmentIds.includes(d.id))
    : []
  const pickerSelectedIds = showBubblePicker ? scopeIds : []

  // Who is looking, for pooled-staffing visibility (spec §8). A real admin and an admin on the generic
  // ?view=supervisor preview see everything; a supervisor sees what they own; an officer preview sees what the
  // officer owns (within the admin's own access). The page filter (?det/?dets/?client) never narrows this.
  let viewerAccessibleIds: string[] | null
  if (!access.isAdmin) {
    viewerAccessibleIds = access.detachmentIds
  } else if (viewingAsOfficerId) {
    const officer = access.supervisors.find((s) => s.id === viewingAsOfficerId)
    const allowed = new Set(access.detachmentIds)
    viewerAccessibleIds = officer ? officer.detachmentIds.filter((id) => allowed.has(id)) : []
  } else {
    viewerAccessibleIds = null
  }

  return {
    ok: true,
    scopeIds,
    combinedMode,
    supervisorName,
    effectiveIsAdmin,
    viewingAsOfficerId,
    showBubblePicker,
    pickerDetachments,
    pickerSelectedIds,
    viewerAccessibleIds,
  }
}

// ─── Single-detachment pages reached without ?det= ──────────────────────
//
// Inspections, Daily Reports and the augmentation form work on ONE detachment
// and read only ?det=. The tab links carry ?det= only once the header has a
// pick, so a supervisor who never touched the header (most of them — the Home
// and Roster pages default to "all my detachments") landed on a bare "Pick a
// detachment" card even when they own exactly one detachment.

export type SingleDetachmentDefault =
  /** The caller's only detachment — redirect to it so the header shows it too. */
  | { kind: 'sole'; detId: string }
  /** A supervisor with several detachments — offer them as one-tap choices. */
  | { kind: 'choose'; detIds: string[] }
  /** An admin (or a supervisor with none) — the header picker is the way in. */
  | { kind: 'header' }

export function singleDetachmentDefault(
  access: Pick<PortalAccessLike, 'isAdmin' | 'isSupervisor' | 'detachmentIds'>,
): SingleDetachmentDefault {
  if (access.isAdmin || !access.isSupervisor) return { kind: 'header' }
  if (access.detachmentIds.length === 1) return { kind: 'sole', detId: access.detachmentIds[0] }
  if (access.detachmentIds.length > 1) return { kind: 'choose', detIds: access.detachmentIds }
  return { kind: 'header' }
}
