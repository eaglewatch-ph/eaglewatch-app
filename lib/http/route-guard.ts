// lib/http/route-guard.ts
//
// Shared request guard for route handlers that stand in for a Server Action.
// Two reasons to make one: Next runs every Server Action through ONE client
// queue (a slow, paid getGrammarReview would hold up the page's Send / Save /
// Resolve — /api/ai-grammar/*, 3a Codex C1), and every action dispatch goes
// through the App Router, so one fired while the page is still streaming in
// duplicates its unrevealed parts (/api/training/enrollment-sync,
// /api/offline/*; see lib/ui/stream-settled.ts). A route handler fetched with
// `fetch` avoids both — but loses the CSRF protection Next gives Server Actions
// for free (an Origin-vs-Host check), and the review route can SPEND MONEY. So
// a POST route calls rejectUnsafeRequest: it insists on a JSON content type (a
// cross-site form post can't send one without a CORS preflight) AND a
// same-origin `Origin`, compared exactly the way
// Next's action handler compares it (node_modules/next/dist/server/app-render/
// action-handler.js: `new URL(origin).host` against `x-forwarded-host` — first
// value, trimmed — else `host`). The repo sets no `serverActions.allowedOrigins`,
// so there is nothing else to honour. Stricter than Next on purpose: a missing
// Origin is refused (Next only warns), since a browser always sends one on a
// same-origin POST.
import { NextResponse } from 'next/server'

const NO_STORE = { 'Cache-Control': 'no-store' }

export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE })

function requestHost(headers: Headers): string | null {
  const forwarded = headers.get('x-forwarded-host')?.split(',')[0]?.trim()
  return forwarded || headers.get('host') || null
}

/** 403 unless the request is a same-origin JSON POST; null = allowed. */
export function rejectUnsafeRequest(request: Request): NextResponse | null {
  const type = request.headers.get('content-type') ?? ''
  if (!type.toLowerCase().startsWith('application/json')) return json({ error: 'Forbidden.' }, 403)
  return rejectCrossOrigin(request)
}

/** The Origin half of rejectUnsafeRequest, for a POST with no body: 403 unless same-origin; null = allowed. */
export function rejectCrossOrigin(request: Request): NextResponse | null {
  const origin = request.headers.get('origin')
  const host = requestHost(request.headers)
  if (!origin || !host) return json({ error: 'Forbidden.' }, 403)
  let originHost: string
  try {
    originHost = new URL(origin).host
  } catch {
    return json({ error: 'Forbidden.' }, 403)
  }
  return originHost === host ? null : json({ error: 'Forbidden.' }, 403)
}

/** The JSON body when it is a plain object, else null (caller answers 400). */
export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json()
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

// The digest parsers live in ./redirect-digest (pure, so client code can import them without `next/server`).
export { redirectUrlFromDigest, isLoginRedirect } from './redirect-digest'
