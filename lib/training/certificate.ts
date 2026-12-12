// lib/training/certificate.ts
// PURE, EDGE-SAFE certificate helpers — serials, validity badge, curriculum
// min-due, date + filename formatting. NO `server-only`, no node/next imports
// (mirrors lib/training/recert.ts) so tests + the PDF Document can import freely.
import type { CertificateValidity } from '@/types/training'
import { recertState, DUE_SOON_DAYS } from '@/lib/training/recert'

/** First 8 hex chars of a UUID, hyphens stripped, uppercased. */
function id8(uuid: string): string {
  return uuid.replace(/-/g, '').slice(0, 8).toUpperCase()
}

/** Module certificate serial. A recert inserts a NEW completion row (new id,
 *  cycle+1), so this changes automatically on re-certification. */
export function moduleCertSerial(completionId: string, cycle: number): string {
  return `EW-TC-${id8(completionId)}-C${cycle}`
}

/** Curriculum completion certificate serial (one enrollment per guard+curriculum). */
export function curriculumCertSerial(enrollmentId: string): string {
  return `EW-TCC-${id8(enrollmentId)}`
}

/** Validity badge from the cert's valid-until + now. null valid-until (no
 *  recurring requirement) → "Valid · no expiry". */
export function certValidity(validUntil: string | null, now: number, dueSoonDays: number = DUE_SOON_DAYS): CertificateValidity {
  if (!validUntil) return { state: 'none', label: 'Valid · no expiry', tone: 'emerald' }
  const state = recertState(validUntil, now, dueSoonDays)
  switch (state) {
    case 'overdue':  return { state, label: 'Expired',       tone: 'red' }
    case 'due_soon': return { state, label: 'Expiring soon', tone: 'amber' }
    case 'up_to_date': return { state, label: 'Valid',       tone: 'emerald' }
    default:         return { state: 'none', label: 'Valid · no expiry', tone: 'emerald' }
  }
}

/** Earliest non-null due date among a curriculum's recurring member modules,
 *  or null when none recur (the curriculum has no expiry). ISO Z-suffix
 *  timestamps compare lexicographically. */
export function curriculumValidUntil(memberDueAts: (string | null)[]): string | null {
  let min: string | null = null
  for (const d of memberDueAts) if (d && (min === null || d < min)) min = d
  return min
}

/** Asia/Manila medium date for a full timestamp (or '—'). The cert prints on the
 *  UTC Node server, so the explicit timeZone is required (CLAUDE.md PHT rule). */
export function fmtCertDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
  })
}

/** Safe download filename (strips path separators, like the promotion-order route). */
export function certFilename(subjectTitle: string, fullName: string, serial: string): string {
  const safe = (s: string) => s.replace(/[\\/]/g, '-').trim()
  return `Certificate - ${safe(fullName)} - ${safe(subjectTitle)} - ${serial}.pdf`
}
