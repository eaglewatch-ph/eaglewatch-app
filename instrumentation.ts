// Next.js calls register() once on server startup (Node + Edge). Defer
// to the runtime-specific Sentry init so each runtime gets the right
// integrations (e.g. nodejs-only profiling).
import * as Sentry from '@sentry/nextjs'
import { installStagingFetchGuard } from '@/lib/staging/fetch-guard'

export async function register() {
  // First, before Sentry or anything else can capture the unguarded fetch: on the staging deploy every server-side
  // fetch (Node and Edge) goes through the outbound allowlist. A no-op everywhere else.
  installStagingFetchGuard()
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config')
  }
  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config')
  }
}

// Captures errors thrown during RSC / route-handler / server-action
// execution and sends them to Sentry with the request context attached.
export const onRequestError = Sentry.captureRequestError
