// lib/website-leads/transitions.ts — pure status state machine (mirrors
// lib/guard-requests/status-transitions.ts). Drives the shell AND server-side
// validation. No Supabase imports — unit-tested.

export type InquiryStatus = 'new' | 'contacted' | 'qualified' | 'quoted' | 'won' | 'lost'
export type ApplicationStatus = 'new' | 'screening' | 'interview' | 'hired' | 'rejected'

export const INQUIRY_ALLOWED: Record<InquiryStatus, ReadonlySet<InquiryStatus>> = {
  new:       new Set<InquiryStatus>(['contacted', 'lost']),
  contacted: new Set<InquiryStatus>(['qualified', 'lost']),
  qualified: new Set<InquiryStatus>(['quoted', 'lost']),
  quoted:    new Set<InquiryStatus>(['won', 'lost']),
  won:       new Set<InquiryStatus>(),
  lost:      new Set<InquiryStatus>(),
}

export const APPLICATION_ALLOWED: Record<ApplicationStatus, ReadonlySet<ApplicationStatus>> = {
  new:       new Set<ApplicationStatus>(['screening', 'rejected']),
  screening: new Set<ApplicationStatus>(['interview', 'rejected']),
  interview: new Set<ApplicationStatus>(['hired', 'rejected']),
  hired:     new Set<ApplicationStatus>(),
  rejected:  new Set<ApplicationStatus>(),
}

export const INQUIRY_TERMINAL: ReadonlySet<InquiryStatus> = new Set(['won', 'lost'])
export const APPLICATION_TERMINAL: ReadonlySet<ApplicationStatus> = new Set(['hired', 'rejected'])

/** Terminal "negative" outcomes require a reason on entry (spec §3). */
export const TRANSITIONS_REQUIRING_REASON: ReadonlySet<string> = new Set(['lost', 'rejected'])

export function isAllowedInquiryTransition(from: InquiryStatus, to: InquiryStatus): boolean {
  return INQUIRY_ALLOWED[from]?.has(to) ?? false
}
export function isAllowedApplicationTransition(from: ApplicationStatus, to: ApplicationStatus): boolean {
  return APPLICATION_ALLOWED[from]?.has(to) ?? false
}
