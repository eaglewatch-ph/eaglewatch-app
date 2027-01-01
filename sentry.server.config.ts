// Sentry runs on every server invocation (RSC, server actions, route
// handlers). Initialized via instrumentation.ts -> register().
import * as Sentry from '@sentry/nextjs'
import { SERVER_IGNORE_ERRORS } from '@/lib/monitoring/ignore-errors'
import { scrubApplicantRequest } from '@/lib/monitoring/scrub-applicant-request'
import { scrubLog } from '@/lib/monitoring/scrub-log'

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  // 100% trace sample in dev, 20% in prod. Bump up if you need more
  // visibility, but each sampled transaction counts toward your quota.
  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.2 : 1.0,
  // Adds request/headers/server-action params. Disable if PII becomes a
  // concern — but the default Sentry scrubber redacts known sensitive
  // header names already.
  sendDefaultPii: true,
  // Surface unhandled NEXT_REDIRECT errors as plain redirects, not errors.
  // The app intentionally throws redirects in server actions; they're not bugs.
  // Also the signed-out Error throwSignedOut() throws (expected, repeats per backoff retry): see SERVER_IGNORE_ERRORS.
  ignoreErrors: SERVER_IGNORE_ERRORS,
  // sendDefaultPii sends bodies, cookies and query strings: this strips them on the applicant pages, and the
  // two applicant cookies everywhere (the phone cookie travels with every request).
  beforeSend: scrubApplicantRequest,
  beforeSendTransaction: scrubApplicantRequest,
  // Server code reports handled failures with tagged console.error calls
  // ('[ci-status] …', '[share-token] …'). Without this, Sentry never saw
  // them — only thrown errors became events. Send console.error lines to
  // Sentry Logs (not Issues) so they are searchable by tag; warn/info stay
  // in Vercel logs to keep the log quota small. scrubLog keeps only allow-listed attributes,
  // rebuilds the message from the constant template and rate-limits bursts —
  // Vercel-only lines may carry names, emails and tokens.
  enableLogs: true,
  beforeSendLog: scrubLog,
  integrations: [Sentry.consoleLoggingIntegration({ levels: ['error'] })],
})
