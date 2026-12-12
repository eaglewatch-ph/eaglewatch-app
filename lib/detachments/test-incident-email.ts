// Pure builder for a clearly-labeled [TEST] Critical Incident email payload, used to
// verify a detachment's client_email_recipients are configured + deliverable. No I/O.
import type { IncidentEmailPayload } from '@/lib/email'

export function buildTestIncidentPayload(opts: {
  detachmentName: string | null
  recipients: string[]
  reportUrl: string
  dateISO: string
}): IncidentEmailPayload {
  const recipientEmails = [...new Set(opts.recipients.map((e) => e.trim()).filter(Boolean))]
  const name = opts.detachmentName ?? 'this site'
  return {
    recipientEmails,
    riskCategory: 'TEST',
    incidentDate: opts.dateISO,
    locationName: `[TEST] ${opts.detachmentName ?? 'Detachment'}`,
    saName: null,
    summaryText:
      `This is a TEST Critical Incident email confirming that the client email ` +
      `recipients for ${name} are configured and deliverable. No action is needed — ` +
      `please disregard.`,
    reportUrl: opts.reportUrl,
  }
}
