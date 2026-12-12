import type { ModalGuard } from '@/lib/movements/modal-guard'
import type { RequestType } from '@/lib/guard-requests/types'

export type QuickFileGuard = ModalGuard

/**
 * Preloaded guard passed by scoped surfaces (e.g. the supervisor roster).
 * Structurally a `ModalGuard` plus an optional display-only detachment name,
 * so it stays in sync if `ModalGuard` ever gains a required field.
 */
export type PreloadedGuard = ModalGuard & {
  detachment_name?: string | null
}

export type QuickFileScope =
  | { mode: 'admin' }
  | { mode: 'scoped'; detachmentIds: string[]; guards?: PreloadedGuard[] }

export type QuickFileKind = 'movement' | 'request'
export type QuickFileResult = { ok: boolean; id?: string }

export type QuickFileRequestInput = {
  kind: QuickFileKind
  /** Pin the modal to `kind`: hides the Movement⇄Request toggle and refuses a switch. For a viewer who may file one
   *  kind only (e.g. an admin without Deployment edit may file requests but not movements). */
  lockKind?: boolean
  audience: 'admin' | 'supervisor'
  scope: QuickFileScope
  /** Pre-known guard. Omit to show the picker. */
  guard?: QuickFileGuard
  /** Prefill/scope context; `label` seeds the detachment field default. */
  detachment?: { id: string; label: string }
  /** Movement: a starting movement type (e.g. tracker row status). */
  prefillType?: string
  /** Request: the request type the form opens on (default 'vacation_leave'). */
  prefillRequestType?: RequestType
  /** Movement: additional prefill values for the typed form's `initial` prop
   *  (e.g. `borrowed_to_detachment_id` / `effective_date` / `expected_return`
   *  for an `on_duty_borrowed` deep-link). Flows straight through to
   *  `MovementFormProps.initial` — create-mode only (no `editingId` is ever
   *  passed alongside it), so forms populate their useState defaults from it
   *  without switching into edit mode. */
  prefillInitial?: Record<string, unknown> | null
  /** Optional detachment options for the movement detachment dropdown default-label. */
  detachments?: { id: string; name: string }[]
  /** Called after a successful submit so the surface can refresh. */
  onSubmitted?: (r: QuickFileResult) => void
}

export type QuickFileContextValue = {
  open: (req: QuickFileRequestInput) => void
}
