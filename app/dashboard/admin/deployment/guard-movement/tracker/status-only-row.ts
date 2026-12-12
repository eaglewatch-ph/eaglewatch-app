import type { Row } from '@/lib/movements/types'

export type OutGuardEmployee = {
  id: string
  full_name: string | null
  guard_code: string | null
  position: string | null
  detachment_id: string | null
  photo_url: string | null
  contact_number: string | null
  status: string
}

/**
 * Synthesize a movement-less Row from an out-by-status employee (a guard whose
 * status puts them on the tracker but who has NO tracker movement record).
 *
 * `id` is '' so every `r.id`-gated path (View Sheet, Print, MovementRowActions,
 * origin/nudge enrichment) suppresses naturally; `movement_type` = the status
 * so the row chips + buckets exactly like a movement of that type;
 * `review_status` = 'status_only' (a sentinel that is NOT 'approved_back_to_duty'
 * so it never trips the discipline review-status branch in bucketOutGuards).
 */
export function statusOnlyRow(e: OutGuardEmployee, detachmentName: string, outSince: string | null): Row {
  return {
    id: '',
    movement_type: e.status,
    guard_id: e.id,
    guard_name: e.full_name ?? '(unnamed)',
    guard_code: e.guard_code ?? '',
    guard_position: e.position ?? '',
    guard_photo_url: e.photo_url ?? null,
    guard_contact_number: e.contact_number ?? null,
    detachment_id: e.detachment_id ?? '',
    detachment_name: e.detachment_id ? detachmentName : '—',
    effective_date: '',
    expected_return: null,
    notes: null,
    reviewer_notes: null,
    review_status: 'status_only',
    created_at: '',
    supervisor_name: '—',
    reviewed_at: null,
    reviewer_name: null,
    is_status_only: true,
    out_since: outSince,
  }
}
