// Edge runtime is used for middleware. Same DSN, lighter sample rate.
import * as Sentry from '@sentry/nextjs'
import { SERVER_IGNORE_ERRORS } from '@/lib/monitoring/ignore-errors'
import { scrubApplicantRequest } from '@/lib/monitoring/scrub-applicant-request'
import { scrubLog } from '@/lib/monitoring/scrub-log'

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,
  sendDefaultPii: true,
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
