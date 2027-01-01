// lib/offline/replay-draft-clear.ts
// Which local drafts a SUCCESSFUL queue replay clears. Every form clears its whole draft family (the exact key plus its ':'-subkeys),
// except the Beyond 12 supervisor report, whose drafts are one per detachment (`<form>:<user>:det:<id>`): replaying one detachment's
// report must not wipe another detachment's unsent draft, and an EDIT has no draft at all (the form keeps none), so it clears nothing.
// The same names say which drafts are copied onto the row when it is queued (#776): a replay then clears only the unchanged ones.
// This matches the scoped online clear (lib/forms/flash-draft-clear.ts, `draft_scope`). Pure: the caller does the removing.

import { draftKey } from '@/lib/forms/draft-storage'

export const BEYOND_12_SUPERVISOR_FORM_ID = 'beyond-12-supervisor'

export type DraftClearTargets = { exact: string[]; prefixes: string[] }

type ReplayedItem = { formId: string; userId: string; payload: unknown }

function payloadValue(payload: unknown, name: string): string {
  if (!Array.isArray(payload)) return ''
  const hit = (payload as Array<[string, unknown]>).find(([k]) => k === name)
  return hit && typeof hit[1] === 'string' ? hit[1] : ''
}

export function draftClearTargets(item: ReplayedItem): DraftClearTargets {
  if (item.formId === BEYOND_12_SUPERVISOR_FORM_ID) {
    if (payloadValue(item.payload, 'id')) return { exact: [], prefixes: [] } // an edit: no draft exists
    const detachmentId = payloadValue(item.payload, 'detachment_id')
    if (!detachmentId) return { exact: [], prefixes: [] } // cannot tell whose draft it was: clear nothing rather than every site's
    const draft = draftKey(item.formId, item.userId, `det:${detachmentId}`)
    return { exact: [draft], prefixes: [`${draft}:`] }
  }
  const draft = draftKey(item.formId, item.userId)
  return { exact: [draft], prefixes: [`${draft}:`] }
}
