// The viewing link of a case's guard explanation. The row carries the STORED reference (guardExplanationUrl: truthy = a file is on record);
// it is never an href, because the file is private: /api/movements/attachment authorises through RLS and signs it for 60 s.
// Pass `origin` (e.g. https://host) for an absolute link that works outside the app (CSV / PDF exports); omit it for in-app links.
import { iasAttachmentHref, movementAttachmentHref } from '@/lib/movements/attachment-ref'
import type { DeviationCaseRow, RbtdCaseRow } from './types'

/** IAS-backed rows only: a flagged deviation has no IAS record yet, so there is nothing to open. */
export function deviationExplanationHref(r: Pick<DeviationCaseRow, 'kind' | 'iasId' | 'guardExplanationUrl'>, origin = ''): string | null {
  return r.kind === 'ias' && r.iasId && r.guardExplanationUrl ? iasAttachmentHref(r.iasId, origin) : null
}

/** An RBTD movement's rbtd_guard_explanation_url. */
export function rbtdExplanationHref(r: Pick<RbtdCaseRow, 'id' | 'guardExplanationUrl'>, origin = ''): string | null {
  return r.guardExplanationUrl ? movementAttachmentHref(r.id, 'rbtd_guard_explanation_url', undefined, origin) : null
}
