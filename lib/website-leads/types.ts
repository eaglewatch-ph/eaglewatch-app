// lib/website-leads/types.ts
import type { StatusTaxonomyEntry } from '@/components/admin/queue-page/types'
import type { InquiryStatus, ApplicationStatus } from '@/lib/website-leads/transitions'

// `undo` / `rewind` mark corrective entries written by revertLastStatusChange
// and rewindStatus — they're what stop a correction from itself being undone
// (see lib/website-leads/undo.ts).
export type StatusHistoryEntry = { actor: string | null; from: string; to: string; reason: string | null; at: string; undo?: boolean; rewind?: boolean }

export type InquiryRow = {
  id: string
  created_at: string
  status: InquiryStatus
  company: string
  contact_person: string
  email: string | null
  phone: string | null
  num_guards: number | null
  site_details: string | null
  lang: string
  source: string | null            // derived from meta.utm/referrer
  assigned_to: string | null
  assignee_name: string | null
  status_history: StatusHistoryEntry[]
  // PR6d-1 conversion breadcrumb (derived from meta.converted in page.tsx)
  converted: { detachment_id: string; client_id: string | null } | null
  converted_detachment_name: string | null
  // PR6d-2 proposal breadcrumb (derived from meta.proposal_sent_at in page.tsx)
  proposal_sent_at: string | null
  // PR6d-5 ops-intelligence breadcrumbs
  client_scaffold: { client_id: string; client_name: string; matched: boolean } | null
  survey: { date: string; note: string | null } | null
  duplicates: { id: string; company: string; status: string }[]
}

export type ApplicationRow = {
  id: string
  created_at: string
  status: ApplicationStatus
  full_name: string
  mobile: string
  position: string
  license_no: string | null
  experience: string | null
  lang: string
  source: string | null
  assigned_to: string | null
  assignee_name: string | null
  status_history: StatusHistoryEntry[]
  // PR6d-1 conversion breadcrumb (derived from meta.hired_employee_id in page.tsx)
  hired_employee_id: string | null
  hired_employee_name: string | null
  // PR6d-4 self-service breadcrumbs (derived from meta.offer_accepted / meta.documents in page.tsx)
  offer_accepted_at: string | null
  documents: { type: string; path: string; name: string; at: string }[]
}

export const INQUIRY_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'new',       label: 'New',       tone: 'pending',      groupLabel: 'Pipeline' },
  { id: 'contacted', label: 'Contacted', tone: 'needs_review', groupLabel: 'Pipeline' },
  { id: 'qualified', label: 'Qualified', tone: 'acknowledged', groupLabel: 'Pipeline' },
  { id: 'quoted',    label: 'Quoted',    tone: 'acknowledged', groupLabel: 'Pipeline' },
  { id: 'won',       label: 'Won',       tone: 'deployed',  groupLabel: 'Closed' },
  { id: 'lost',      label: 'Lost',      tone: 'cancelled', selectable: false, defaultCollapsed: true, groupLabel: 'Closed' },
]

export const APPLICATION_TAXONOMY: StatusTaxonomyEntry[] = [
  { id: 'new',       label: 'New',       tone: 'pending',      groupLabel: 'Pipeline' },
  { id: 'screening', label: 'Screening', tone: 'needs_review', groupLabel: 'Pipeline' },
  { id: 'interview', label: 'Interview', tone: 'acknowledged', groupLabel: 'Pipeline' },
  { id: 'hired',     label: 'Hired',     tone: 'deployed',  selectable: false, groupLabel: 'Closed' },
  { id: 'rejected',  label: 'Rejected',  tone: 'cancelled', selectable: false, defaultCollapsed: true, groupLabel: 'Closed' },
]

/** meta.utm/referrer → a single human "source" string. */
export function deriveSource(meta: Record<string, unknown> | null): string | null {
  const m = (meta ?? {}) as { utm?: { source?: string; medium?: string; campaign?: string }; referrer?: string }
  if (m.utm?.source) return [m.utm.source, m.utm.medium, m.utm.campaign].filter(Boolean).join(' / ')
  if (m.referrer) { try { return new URL(m.referrer).hostname } catch { return m.referrer } }
  return null
}
