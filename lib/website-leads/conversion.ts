// lib/website-leads/conversion.ts
// The §4 analytics-breadcrumb contract + pure builders/guards for the PR6d-1
// conversion loop-closers. Every stamp is idempotent (a second call is a no-op)
// so a loop-closer never double-converts/double-imports (spec §4 idempotency rule).
// Side-effect payload builders return plain row objects the actions INSERT.

export type ConvertedMeta = {
  client_id: string | null
  detachment_id: string
  at: string
  by: string | null
}

export function isInquiryConverted(meta: Record<string, unknown> | null | undefined): boolean {
  // Guard on PRESENCE of the breadcrumb object, not the truthiness of a nested
  // field, so idempotency holds even if a future writer stamps a blank id.
  const c = (meta ?? {}) as { converted?: unknown }
  return c.converted != null
}

/** Returns meta with `converted` stamped; unchanged if already converted. */
export function markInquiryConverted(
  meta: Record<string, unknown> | null | undefined,
  conv: ConvertedMeta,
): Record<string, unknown> {
  const base = (meta ?? {}) as Record<string, unknown>
  if (isInquiryConverted(base)) return base
  return { ...base, converted: conv }
}

export function isApplicationHired(meta: Record<string, unknown> | null | undefined): boolean {
  // Presence check (non-null) rather than truthiness — robust to a blank id.
  const m = (meta ?? {}) as { hired_employee_id?: unknown }
  return m.hired_employee_id != null
}

/** Returns meta with `hired_employee_id`/`hired_at`/`hired_by` stamped;
 *  unchanged if already hired. */
export function markApplicationHired(
  meta: Record<string, unknown> | null | undefined,
  args: { employeeId: string; at: string; by: string | null },
): Record<string, unknown> {
  const base = (meta ?? {}) as Record<string, unknown>
  if (isApplicationHired(base)) return base
  return { ...base, hired_employee_id: args.employeeId, hired_at: args.at, hired_by: args.by }
}

// PR6d-5: client-scaffold breadcrumb (bulk find-or-create clients on the inbox).
// DISTINCT from `converted` (which means a real detachment exists) — see plan
// "Deviation from spec §5.6". A scaffold records the matched/created client only.
export type ClientScaffoldMeta = {
  client_id: string
  client_name: string
  matched: boolean   // true = matched an existing client; false = created a new one
  at: string
  by: string | null
}

export function readClientScaffold(meta: Record<string, unknown> | null | undefined): ClientScaffoldMeta | null {
  const m = (meta ?? {}) as { client_scaffold?: unknown }
  const v = m.client_scaffold
  if (!v || typeof v !== 'object') return null
  const o = v as Partial<ClientScaffoldMeta>
  if (typeof o.client_id !== 'string' || !o.client_id) return null
  return { client_id: o.client_id, client_name: o.client_name ?? '', matched: !!o.matched, at: o.at ?? '', by: o.by ?? null }
}

export function isClientScaffolded(meta: Record<string, unknown> | null | undefined): boolean {
  return readClientScaffold(meta) != null
}

export function markClientScaffolded(
  meta: Record<string, unknown> | null | undefined,
  scaffold: ClientScaffoldMeta,
): Record<string, unknown> {
  const base = (meta ?? {}) as Record<string, unknown>
  if (isInquiryConverted(base) || isClientScaffolded(base)) return base // idempotent; never overwrite
  return { ...base, client_scaffold: scaffold }
}

// --- Work-experience import (spec §5.2 "+Work-experience import", former OOS 1) ---
// employer_name is NOT NULL, so the flag string lives there; the applicant's
// free-text experience goes into `responsibilities`. Returns null when there is
// nothing to import.
export function buildImportedWorkExperienceRow(args: {
  employeeId: string
  experience: string | null | undefined
  createdBy: string | null
  /** The application the text came from: with employee_id it is the table's unique key, so a repeat import is a 23505 instead of a second row. */
  applicationId: string
}): Record<string, unknown> | null {
  const text = args.experience?.trim()
  if (!text) return null
  return {
    employee_id: args.employeeId,
    employer_name: 'Imported from website application',
    responsibilities: text,
    is_security_related: false,
    created_by: args.createdBy,
    imported_from_application: args.applicationId,
  }
}
