// components/movements/records/status-options.ts
//
// Shared review-status filter options for the movement Records status
// dropdown — used by BOTH the admin Records page
// (app/dashboard/admin/deployment/guard-movement/records/page.tsx) and the
// portal Movements & Requests page's MovementsSection (which appends the
// portal-only synthetic ['out', 'Currently Out'] entry locally).
//
// Derived from MOVEMENT_ALLOWED_TRANSITIONS' keys (a Record<MovementStatus,…>
// — TS proves this covers the full canonical review_status taxonomy, so
// nothing is hand-rolled) paired with the shared STATUS_LABELS map (the same
// source statusPill() uses everywhere else in the movement UI). The older
// lib/movements/labels.ts STATUS_OPTS was considered but rejected — it's a
// stale 4-of-10-status list (pending/acknowledged/flagged/cancelled) left
// over from the pre-refactor GuardMovementSection status-cycling <select>;
// using it here would silently omit needs_review/deployed/borrowed/
// withdrawn/approved_back_to_duty/back_to_duty from the filter.
//
// Client-safe: imports only data-only modules (no server deps).

import { MOVEMENT_ALLOWED_TRANSITIONS, type MovementStatus } from '@/lib/movements/transitions-data'
import { STATUS_LABELS } from '@/components/admin/queue-page/tokens'

export const MOVEMENT_STATUS_OPTIONS: [string, string][] =
  (Object.keys(MOVEMENT_ALLOWED_TRANSITIONS) as MovementStatus[]).map((s) => [s, STATUS_LABELS[s]])
