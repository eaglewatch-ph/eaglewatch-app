// Shared types for the per-type guard-movement form components.
//
// Forms render inside FormShell.tsx and submit a FormData blob to a server
// action (`adminSubmitMovement` for admin-side, `submitGuardMovement` for
// supervisor-side). The action shape is the same — same field names,
// validation routes by movement_type.

import type { ModalGuard } from '@/lib/movements/modal-guard'

export type MovementFormProps = {
  guard: ModalGuard
  // status / end_date are optional: only the movement detail page reads them (X3: the "Closed" chip on a pending order's store).
  detachments: { id: string; name: string; status?: string | null; end_date?: string | null }[]
  // Some forms (Borrowed) need to pick a SECONDARY detachment.
  audience: 'admin' | 'supervisor'
  // True when the person filling out the form is an admin, regardless of the
  // portal `audience`. The supervisors-portal roster passes audience:'supervisor'
  // even for an admin filer, but since PR #244 an admin filer applies the
  // movement immediately (server gates on the filer's RBAC, not the portal).
  // Forms use this to show the "applies immediately" footnote instead of the
  // "forwarded to admin for review" supervisor copy. Undefined in the admin
  // portal (where `audience === 'admin'` already implies an admin filer).
  viewerIsAdmin?: boolean
  onClose: () => void
  // Both audiences submit through a Server Action wrapper passed in by the modal.
  // The wrapper handles toast / refresh / close on success.
  //
  // The result carries the newly-created movement `id` (and `isDuplicate`) so a
  // form can chain follow-up writes against the row it just created — e.g. a
  // brand-new SL/EL filing files its pending 3rd-day updates against the new
  // leave id once `submitMovement` returns it. Both modal wrappers propagate
  // the real `submitMovement` result.
  onSubmit: (fd: FormData) => Promise<{ ok: boolean; error?: string; id?: string; isDuplicate?: boolean; openRbtdId?: string }>
  // When set, the FormShell renders a movement-type switcher at the top so
  // the user can change form without re-opening the modal. Parent passes the
  // current allowed types + a callback that swaps the active form.
  availableTypes?: { value: string; label: string }[]
  onTypeChange?: (newType: string) => void
  // Optional pre-fill data for edit mode. When supplied, each form populates
  // its useState defaults from the matching column (e.g., `sl_sakit`),
  // hides the type switcher, and the parent wires `onSubmit` to an UPDATE
  // path instead of the create path. `initial` is a flat snapshot of the
  // guard_movement_reports row (column names == DB column names) so the
  // forms can look up fields without per-form type narrowing.
  initial?: Record<string, unknown> | null
  // When `initial` is supplied, this carries the row id the parent's
  // onSubmit will UPDATE. Forms typically don't need to read it — they
  // submit the FormData and the parent dispatches.
  editingId?: string
  /** Current auth user id: the draft-autosave storage key (PWA PR4c) and the account every attachment upload is
   *  checked against / filed under (an empty id makes the upload stack refuse, issue #1940). Required: a mount site
   *  without a signed-in id must not render the form. */
  userId: string
  /** Whether the current user has discipline-staff authority to fill Section C of
   *  the IAS form (RBTD only). Passed down from the parent server component via
   *  getAdminAccess() / requireDisciplineEditor() so no classification logic ships
   *  to the browser. Defaults to false when not provided — safe, since Section C
   *  edit also requires commander_signed_at to be set. */
  canEditSectionC?: boolean
}

// JSONB shape for the Recalled Guard tab on AWOL / SL / EL.
export type RecalledGuardData = {
  guard_id?: string
  guard_name?: string
  recalled_by_supervisor_id?: string
  time_texted?: string
  time_called_supv?: string
  time_arrived?: string
  no_of_hours_duty?: string
  eligible_hazard_pay?: boolean
}

// JSONB shape for the Extended (Outgoing) Guard tab on AWOL / SL / EL.
export type ExtendedGuardData = {
  guard_id?: string
  guard_name?: string
  shift?: 'DS' | 'NS'
  post_assigned?: string
  end_time_regular_duty?: string
  time_out?: string
  no_of_hours_extended?: string
}

export type FormResult = { ok: true } | { ok: false; error: string }
