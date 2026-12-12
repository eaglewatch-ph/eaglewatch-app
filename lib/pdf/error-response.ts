import { NextResponse } from 'next/server'
import { routeLogSlug } from '@/lib/monitoring/log-slug'

/** Digests of the framework signals Next's own `unstable_rethrow` rethrows besides redirect / not-found:
 *  dynamic-server usage (cookies()/headers() under a static render), bail-out-to-CSR and the prerender hanging promise. */
const SIGNAL_DIGESTS = new Set(['DYNAMIC_SERVER_USAGE', 'BAILOUT_TO_CLIENT_SIDE_RENDERING', 'HANGING_PROMISE_REJECTION'])

/** Next's own message-based test for a dynamic postpone (`isDynamicPostpone`): the postpone reason an error carries when a route
 *  "needs to bail out of prerendering" and the app caught it. Same two phrases as Next 15's dynamic-rendering.js. */
const isDynamicPostponeError = (e: object): boolean => {
  const message = (e as { message?: unknown }).message
  return typeof message === 'string'
    && message.includes('needs to bail out of prerendering at this point because it used')
    && message.includes('Learn more: https://nextjs.org/docs/messages/ppr-caught-error')
}

/** The recursion lives here so the exported predicate keeps ONE parameter (a caller can never pass a depth). */
function isControlFlowAtDepth(e: unknown, depth: number): boolean {
  if (!e || typeof e !== 'object') return false
  if ((e as { $$typeof?: unknown }).$$typeof === Symbol.for('react.postpone')) return true
  if (isDynamicPostponeError(e)) return true
  const digest = (e as { digest?: unknown }).digest
  if (
    typeof digest === 'string' &&
    (digest.startsWith('NEXT_REDIRECT') || digest.startsWith('NEXT_NOT_FOUND') || digest.startsWith('NEXT_HTTP_ERROR_FALLBACK') || SIGNAL_DIGESTS.has(digest))
  ) return true
  return e instanceof Error && depth < 5 && isControlFlowAtDepth(e.cause, depth + 1)
}

/** True for Next.js control-flow throws (redirect() / notFound() and the dynamic-rendering signals) that must
 *  bubble so the framework can act on them — swallowing one into a 500 would
 *  break auth redirects and 404s inside PDF routes. Covers every check `unstable_rethrow` makes (router-error digests, bail-out-to-CSR,
 *  dynamic-server usage, the dynamic-postpone message, React postpone, the hanging prerender promise, and any of them wrapped as an
 *  error `cause`, bounded at 5 levels), so a catch using it can never swallow a framework signal. */
export function isNextControlFlowError(e: unknown): boolean {
  return isControlFlowAtDepth(e, 0)
}

/** Friendly terminal response for a failed PDF route. PDF links open in a new
 *  tab via plain <a>, so an unhandled throw shows Next's raw 500 — return a
 *  tiny self-contained HTML page instead. Logs the real error server-side and
 *  leaks nothing to the client. Re-throws Next control-flow errors. */
export function pdfErrorResponse(context: string, err: unknown): NextResponse {
  if (isNextControlFlowError(err)) throw err
  console.error('[pdf] generation failed', { context: routeLogSlug(context), error: err })
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>PDF generation failed</title>
<meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="font-family: ui-sans-serif, system-ui, sans-serif; display: grid; place-items: center; min-height: 90vh; margin: 0; color: #1f2937; background: #f9fafb;">
<div style="text-align: center; padding: 24px; max-width: 28rem;">
<h1 style="font-size: 1.125rem; margin: 0 0 8px;">PDF generation failed</h1>
<p style="font-size: 0.875rem; color: #6b7280; margin: 0;">Something went wrong while generating this PDF. Close this tab and try again — if it keeps failing, contact the administrator.</p>
</div></body></html>`
  return new NextResponse(html, {
    status: 500,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

/** Same contract as pdfErrorResponse for the Excel downloads: a plain-text 500 with fixed wording (an `.xlsx` link must never save an HTML
 *  error page as a workbook), the real error logged server-side under a constant message, nothing about it sent to the client. Re-throws
 *  Next control-flow errors. */
export function xlsxErrorResponse(context: string, err: unknown): NextResponse {
  if (isNextControlFlowError(err)) throw err
  console.error('[xlsx] generation failed', { context: routeLogSlug(context), error: err })
  return new NextResponse('Excel export failed. Close this tab and try again — if it keeps failing, contact the administrator.', {
    status: 500,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}
