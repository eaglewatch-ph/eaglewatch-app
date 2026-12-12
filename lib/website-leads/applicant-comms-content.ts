// lib/website-leads/applicant-comms-content.ts
// Pure content for applicant milestone notifications (PR6d-4). No IO.
import type { ApplicationStatus } from './transitions'
import { applicantStatusLabel, type ApplicantLang } from './applicant-status'

export const MILESTONE_STATUSES: ReadonlySet<ApplicationStatus> = new Set<ApplicationStatus>([
  'interview', 'hired', 'rejected',
])

export function isMilestoneStatus(s: ApplicationStatus): boolean {
  return MILESTONE_STATUSES.has(s)
}

function firstName(fullName: string): string {
  return (fullName ?? '').trim().split(/\s+/)[0] || 'Applicant'
}

/** SMS ≤160 chars: greeting + friendly status + next step + agency tag. Bilingual. */
export function applicantSmsBody(args: {
  fullName: string
  statusKey: ApplicationStatus
  lang: ApplicantLang | string
}): string {
  const lang: ApplicantLang = args.lang === 'fil' ? 'fil' : 'en'
  const label = applicantStatusLabel(args.statusKey, lang)
  const hi = lang === 'fil' ? `Hi ${firstName(args.fullName)}` : `Hi ${firstName(args.fullName)}`
  // Keep it short; trim the nextStep if needed to stay within 160.
  const tag = 'Eaglewatch'
  const core = `${hi}: ${label.status}. ${label.nextStep}`
  const full = `${core} — ${tag}`
  if (full.length <= 160) return full
  const room = 160 - (hi.length + label.status.length + tag.length + 8)
  const trimmedNext = label.nextStep.slice(0, Math.max(0, room)).trim()
  return `${hi}: ${label.status}. ${trimmedNext} — ${tag}`.slice(0, 160)
}
