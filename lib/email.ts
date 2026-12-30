// Email helper for incident notifications.
// Sends via Resend; returns ok:false (never ok:true) when the flag is off or the key is missing.

import { isEmailGloballyPaused } from '@/lib/notifications/email-pause'
import { logEmailSend } from '@/lib/notifications/email-log'
import { isStaging } from '@/lib/staging/flag'
import { noteEmailsAccepted } from '@/lib/notifications/email-daily-usage'
import { fetchResendWithRetry } from '@/lib/notifications/resend-limiter'
import { buildIncidentEmailHtml, buildIncidentEmailSubject, type IncidentEmailMedia } from '@/lib/critical-incidents/incident-email-template'
import type { IncidentEmailAttachment } from '@/lib/critical-incidents/incident-email-media'
import type { IncidentNarrative } from '@/lib/reports/incident-summary'
import { CI_EMAIL_SEND_FETCH_TIMEOUT_MS, CI_EMAIL_SEND_INDETERMINATE } from '@/lib/critical-incidents/status-transition'

export interface IncidentEmailPayload extends Partial<IncidentEmailMedia> {
  recipientEmails: string[]
  /** Resend Idempotency-Key — the same key within 24h is delivered once. Live
   *  incident sends pass `<path>/<incidentId>/<claim timestamp>`. */
  idempotencyKey?: string
  /** Optional CC recipients (de-duplicated against `recipientEmails` upstream). */
  ccEmails?: string[]
  /** Optional BCC recipients (de-duplicated against To + CC upstream). */
  bccEmails?: string[]
  riskCategory: string
  incidentDate: string
  locationName: string | null
  saName: string | null
  /** Classified incident type — the email's headline. */
  incidentType?: string | null
  /** 1–10 assessment scales from the filing form (null on pre-rating incidents). */
  criticalityRating?: number | null
  agencyRating?: number | null
  guardRating?: number | null
  /** The 5W+H answers, one headed block each. */
  narrative?: IncidentNarrative | null
  /** Investigation + follow-up fields, one headed block each. */
  investigationResult?: string | null
  actionsTaken?: string | null
  recommendation?: string | null
  resolutionNotes?: string | null
  /** Optional detail rows, hidden when not on file. */
  incidentRef?: string | null
  timeSpentMins?: number | null
  latitude?: number | null
  longitude?: number | null
  /** Free-text note above the narrative — used by the diagnostic sends for their preamble. */
  summaryText?: string | null
  reportUrl: string
  /** When the incident was filed in the app (`created_at`). Renders as "Date Reported". */
  reportedAt?: string | null
  /** When the incident was marked resolved (`resolved_at`). Null renders as an em dash. */
  resolvedAt?: string | null
  /** The files themselves; the body shows the inline ones by their `content_id`. */
  attachments?: IncidentEmailAttachment[]
  /** No client address is on this email (see IncidentEmailTemplateArgs). */
  staffOnly?: boolean
  /** CCTV toggles — rendered as Yes/No rows in the CCTV section. */
  cctvRequested?: boolean | null
  cctvGivenToPolice?: boolean | null
  /** Public `/ci/share/<token>` link — set only when client contacts are on the email. */
  shareUrl?: string | null
  /** Expiry of `shareUrl`, rendered as a note under the share button. */
  shareExpiresAt?: string | null
  /** Diagnostic sends (test-copy) set this to bypass the master pause flag. */
  ignorePause?: boolean
  /** Local epoch ms after which no provider attempt may start (a send that holds the incident's send claim: see
   *  CI_EMAIL_SEND_*). When set, each provider fetch also gets a 30 s timeout. Absent for diagnostic sends. */
  notAfter?: number
  /** Real incident id — logged as resource_id so the email-log row deep-links. Omit for test copies. */
  incidentId?: string
  /** Log kind: 'incident.report' for live sends, 'incident.test_copy' for diagnostics. */
  kind?: string
}

/**
 * Result of an incident-email send attempt.
 * - `ok: true`  — Resend accepted it. Nothing else counts as sent.
 * - `ok: false` — the mail did not go out: the feature flag is off, the Resend key is
 *   missing, email is paused, Resend returned an error, or the request threw; `error`
 *   carries a short message that is surfaced on the incident's "Last Emailed" card.
 */
export type IncidentEmailResult = {
  ok: boolean; error?: string; providerMessageId?: string
  /** ok:false because the provider request TIMED OUT after it may have reached the provider: the email may have been sent. */
  indeterminate?: boolean
}

export async function sendIncidentEmail(payload: IncidentEmailPayload): Promise<IncidentEmailResult> {
  // Staging: send nothing, report success so the incident UI behaves as on live. First, before the flag and key checks
  // (same sink as lib/notifications/email.ts).
  if (isStaging()) {
    console.log('[email sink] staging', { source: 'incident', kind: payload.kind })
    return { ok: true }
  }
  // Same delivery gate as sendEmail (lib/notifications/email.ts): the feature
  // flag and the provider key. Before 2026-10-05 this path ignored the flag and
  // returned ok:true with no key, so a disabled or unconfigured environment
  // recorded "sent" for mail that never left.
  if (process.env.EMAIL_NOTIFICATIONS_ENABLED !== 'true') {
    return { ok: false, error: 'Email notifications disabled by feature flag' }
  }
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) {
    return { ok: false, error: 'Email provider not configured (RESEND_API_KEY missing)' }
  }

  // Shared log context — incident rows deep-link only when a real incident id is present.
  const logCtx = {
    source: 'incident' as const,
    kind: payload.kind,
    resourceType: payload.incidentId ? 'sa_critical_incident' : undefined,
    resourceId: payload.incidentId,
  }

  if (!payload.ignorePause && (await isEmailGloballyPaused())) {
    console.log('[email] paused (master switch) — skipping incident email')
    await logEmailSend({
      to: payload.recipientEmails.join(', '),
      subject: `[EAGLEWATCH] ${payload.riskCategory.toUpperCase()} Incident — ${payload.locationName ?? 'Unknown Location'}`,
      ...logCtx, status: 'suppressed', reason: 'paused',
      ccCount: payload.ccEmails?.length ?? 0, bccCount: payload.bccEmails?.length ?? 0,
    })
    return { ok: false, error: 'Email paused (master switch)' }
  }

  const { recipientEmails, ccEmails = [], bccEmails = [], riskCategory, incidentDate, locationName } = payload

  const subject = buildIncidentEmailSubject({ riskCategory, locationName, incidentDate })
  const html = buildIncidentEmailHtml(payload)

  try {
    // Shares the notifications sender's pacing gate + 429 retry — Resend's
    // rate limit is per API key, so both senders must draw on one budget.
    const response = await fetchResendWithRetry('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(payload.idempotencyKey ? { 'Idempotency-Key': payload.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: process.env.RESEND_FROM_EMAIL ?? 'noreply@eaglewatch.app',
        to: recipientEmails,
        ...(ccEmails.length > 0 ? { cc: ccEmails } : {}),
        ...(bccEmails.length > 0 ? { bcc: bccEmails } : {}),
        subject,
        html,
        ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
      }),
    }, payload.notAfter === undefined ? undefined : { notAfter: payload.notAfter, attemptTimeoutMs: CI_EMAIL_SEND_FETCH_TIMEOUT_MS })

    if (!response.ok) {
      // The status is already a definite answer: a stalled or broken error body must not turn it into "maybe sent".
      const body = await response.text().catch(() => '')
      console.error('[email] Resend API error', response.status, body)
      // A gateway timeout/unavailable on a claimed send does not prove the provider rejected the mail (the upstream may have queued it), so it is indeterminate like our own timeout.
      if (payload.notAfter !== undefined && [502, 503, 504].includes(response.status)) {
        await logEmailSend({
          to: recipientEmails.join(', '), subject, ...logCtx, status: 'failed', error: CI_EMAIL_SEND_INDETERMINATE,
          ccCount: ccEmails.length, bccCount: bccEmails.length,
        })
        return { ok: false, error: CI_EMAIL_SEND_INDETERMINATE, indeterminate: true }
      }
      const error = `Resend ${response.status}: ${body.slice(0, 300) || 'request rejected'}`
      await logEmailSend({
        to: recipientEmails.join(', '), subject, ...logCtx, status: 'failed', error,
        ccCount: ccEmails.length, bccCount: bccEmails.length,
      })
      return { ok: false, error }
    }
    let providerMessageId: string | undefined
    try { providerMessageId = (await response.json())?.id } catch { /* non-JSON or unexpected content-type from Resend */ }
    await logEmailSend({
      to: recipientEmails.join(', '), subject, ...logCtx, status: 'sent', providerMessageId,
      ccCount: ccEmails.length, bccCount: bccEmails.length,
    })
    // Never held, but counted: the daily-reserve count (email-daily-usage.ts) must see incident recipients too.
    noteEmailsAccepted(recipientEmails.length + ccEmails.length + bccEmails.length, new Date())
    return { ok: true, ...(providerMessageId ? { providerMessageId } : {}) }
  } catch (e) {
    // Our own per-attempt abort (claimed sends only): the request may already have been accepted, so this is not a plain failure.
    // Same for a socket reset/closed after the request went out (undici: TypeError 'fetch failed' + cause code); DNS / refused
    // connections never reached the provider and stay plain failures.
    const causeCode = (e as { cause?: { code?: unknown } } | null)?.cause?.code
    const timedOut = payload.notAfter !== undefined && e instanceof Error && (
      e.name === 'TimeoutError' || e.name === 'AbortError' ||
      (typeof causeCode === 'string' && ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(causeCode))
    )
    const message = timedOut ? CI_EMAIL_SEND_INDETERMINATE : e instanceof Error ? e.message : 'Email request failed'
    console.error('[email] Resend request failed', message)
    await logEmailSend({
      to: recipientEmails.join(', '), subject, ...logCtx, status: 'failed', error: message,
      ccCount: ccEmails.length, bccCount: bccEmails.length,
    })
    return { ok: false, error: message, ...(timedOut ? { indeterminate: true } : {}) }
  }
}
