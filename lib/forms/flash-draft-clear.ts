// lib/forms/flash-draft-clear.ts
// Maps success-flash keys (?flash=<key>) to the draft formIds they confirm.
// FlashToast calls clearDraftsForFlash on landing — that is the server-
// truthful clear signal for redirect-on-success forms (spec §4.6): the
// draft is wiped only after the action actually redirected to the success
// URL. An offline (failed) submit never lands there → the draft survives.
//
// Account-scoped (Fable F13): with a signed-in cookie user, only THAT account's
// draft key is cleared, so on a shared phone B's successful submit never deletes
// A's unsent draft for the same form. When the cookie cannot name a user
// (`unknown` / `signed-out`) it falls back to the prefix clear across users — an
// accepted over-clear (spec §11): leaving a submitted draft behind could be
// re-sent as a duplicate, which is worse than losing an unsent one. Keys must
// stay distinct per formId — one flash key per form.

import { localSessionUser } from '@/lib/offline/local-session'
import { DRAFT_PREFIX, clearDraftsByPrefix, clearDraftsByPrefixScope, draftKey, removeDraft } from './draft-storage'

export const FLASH_DRAFT_CLEAR: Record<string, string[]> = {
  uir_submitted: ['guard-uir'],
  soundoff_submitted: ['guard-soundoff'],
  // PR4b — SA page forms (distinct key per formId, no shared-prefix over-clear)
  critical_incident_submitted: ['sa-critical-incident'],
  sa_insp_det_mcdo_submitted: ['sa-inspection-det-mcdo'],
  sa_insp_det_ps_submitted: ['sa-inspection-det-ps'],
  sa_other_activity_submitted: ['sa-other-activity'],
  beyond12_submitted: ['beyond-12-hours'],
  sa_soundoff_submitted: ['sa-soundoff'],
  sa_insp_sp_mcdo_submitted: ['sa-inspection-sp-mcdo'],
  sa_insp_sp_ps_submitted: ['sa-inspection-sp-ps'],
  // Beyond 12 supervisor report: one draft per detachment, so its redirect also carries `draft_scope=det:<id>` (see clearDraftsForFlash).
  beyond12_sent: ['beyond-12-supervisor'],
}

export function draftPrefixesForFlash(key: string): string[] {
  return (FLASH_DRAFT_CLEAR[key] ?? []).map((formId) => `${DRAFT_PREFIX}${formId}:`)
}

/**
 * `scope` (the `draft_scope` URL param) narrows the clear to ONE record's draft: only `draftKey(formId, user, scope)` and its
 * ':'-subkeys go, so filing for one detachment never deletes another detachment's unsent draft. Without a scope the whole form's
 * drafts are cleared, as before.
 */
export function clearDraftsForFlash(key: string, scope?: string | null): void {
  const session = localSessionUser()
  if (session.kind === 'user') {
    for (const formId of FLASH_DRAFT_CLEAR[key] ?? []) {
      const draft = draftKey(formId, session.id, scope || undefined)
      removeDraft(draft)
      // Upload subkeys (`:photos`, `:videos`, `:cctv`) belong to the same submission: left behind they are
      // restored into the NEXT report. Same account only, like run-queue.
      clearDraftsByPrefix(`${draft}:`)
    }
    return
  }
  for (const prefix of draftPrefixesForFlash(key)) {
    if (scope) clearDraftsByPrefixScope(prefix, scope)
    else clearDraftsByPrefix(prefix)
  }
}
