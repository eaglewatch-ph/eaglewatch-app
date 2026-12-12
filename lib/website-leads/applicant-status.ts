// lib/website-leads/applicant-status.ts
// Pure helpers for the public applicant status checker (PR6d-3). No Supabase,
// no Next.js, no React — safe to import in both server (API route) and client
// (React component) contexts. Only exported symbols and types; nothing
// external is side-effected.

import type { ApplicationStatus } from './transitions'

// ---------------------------------------------------------------------------
// Language
// ---------------------------------------------------------------------------

export type ApplicantLang = 'en' | 'fil'

// ---------------------------------------------------------------------------
// normalizeMobile
// ---------------------------------------------------------------------------

/** Return the canonical 10-digit national significant number (NSN) for a
 *  Philippine mobile number, stripping all non-digit characters and then
 *  taking the last 10 digits.
 *
 *  All of these normalize to `'9171234567'`:
 *   - `'+63 917 123 4567'`  — international with spaces
 *   - `'0917-123-4567'`     — local prefix with dashes
 *   - `'(0917) 123-4567'`   — local with parens
 *   - `'639171234567'`      — international without +
 *   - `'9171234567'`        — bare NSN
 *
 *  If fewer than 10 digits are present the full digit string is returned
 *  unchanged (no padding). Null / undefined / empty → ''.
 *
 *  The API compares the stored mobile's own normalized last-10 to this
 *  value, so the only contract is symmetry: same function, same result.
 */
export function normalizeMobile(raw: string | null | undefined): string {
  if (!raw) return ''
  const digits = raw.replace(/\D/g, '')
  if (!digits) return ''
  // Return the last 10 digits (or all of them if fewer than 10 remain).
  return digits.slice(-10)
}

// ---------------------------------------------------------------------------
// Tone
// ---------------------------------------------------------------------------

export type ApplicantStatusTone =
  | 'received'
  | 'review'
  | 'shortlisted'
  | 'selected'
  | 'closed'

/** Maps each application status to a presentation-agnostic tone so the page
 *  can choose its own icon/colour without coupling to DB status keys. */
export const APPLICANT_STATUS_TONE: Record<ApplicationStatus, ApplicantStatusTone> = {
  new:       'received',
  screening: 'review',
  interview: 'shortlisted',
  hired:     'selected',
  rejected:  'closed',
}

// ---------------------------------------------------------------------------
// Bilingual labels
// ---------------------------------------------------------------------------

export interface ApplicantStatusLabel {
  status: string
  nextStep: string
}

const LABELS_EN: Record<ApplicationStatus, ApplicantStatusLabel> = {
  new: {
    status:   'Received',
    nextStep: "We've received your application and it's in the queue. There's nothing you need to do right now.",
  },
  screening: {
    status:   'Under review',
    nextStep: "Our recruitment team is reviewing your application. We'll reach out if you're shortlisted.",
  },
  interview: {
    status:   'Shortlisted — interview stage',
    nextStep: "You've been shortlisted. Our team will contact you to arrange an interview.",
  },
  hired: {
    status:   "Selected — we'll contact you",
    nextStep: "Congratulations! You've been selected. We'll contact you shortly with the next steps.",
  },
  rejected: {
    status:   'Not selected at this time',
    nextStep: "Thank you for your interest. We won't be moving forward at this time, but we encourage you to apply again in the future.",
  },
}

const LABELS_FIL: Record<ApplicationStatus, ApplicantStatusLabel> = {
  new: {
    status:   'Natanggap',
    nextStep: 'Natanggap na namin ang iyong aplikasyon at nasa pila na ito. Wala ka munang kailangang gawin sa ngayon.',
  },
  screening: {
    status:   'Sinusuri',
    nextStep: 'Sinusuri ng aming recruitment team ang iyong aplikasyon. Kokontakin ka namin kung ikaw ay ma-shortlist.',
  },
  interview: {
    status:   'Na-shortlist — yugto ng panayam',
    nextStep: 'Ikaw ay na-shortlist. Kokontakin ka ng aming team upang ayusin ang iyong panayam (interview).',
  },
  hired: {
    status:   'Napili — kokontakin ka namin',
    nextStep: 'Binabati kita! Ikaw ay napili. Kokontakin ka namin sa lalong madaling panahon para sa mga susunod na hakbang.',
  },
  rejected: {
    status:   'Hindi napili sa ngayon',
    nextStep: 'Salamat sa iyong interes. Hindi kami magpapatuloy sa ngayon, ngunit hinihikayat ka naming mag-apply muli sa hinaharap.',
  },
}

/** Return the friendly status label and one-line next-step for the given
 *  application status in the requested language. */
export function applicantStatusLabel(
  statusKey: ApplicationStatus,
  lang: ApplicantLang,
): ApplicantStatusLabel {
  return lang === 'fil' ? LABELS_FIL[statusKey] : LABELS_EN[statusKey]
}
