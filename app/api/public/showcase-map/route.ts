// app/api/public/showcase-map/route.ts
//
// PUBLIC (no auth) consent-safe map feed for eaglewatch.ph (spec §5). Returns
// only the redacted payload from loadPublicShowcaseData(). CORS allows the
// marketing-site origin; cached 5 min at the edge.

import { NextResponse } from 'next/server'
import { loadPublicShowcaseData } from '@/lib/showcase/public-feed'

export const revalidate = 300 // ISR: regenerate at most every 5 min
export const runtime = 'nodejs'

// Single static origin = the site's apex canonical host. The route is kept
// statically cached (ISR) on purpose; reading the request Origin to echo a
// per-request value would opt the handler OUT of caching (Next 15) and force a
// DB round-trip on every hit. The marketing site serves from the apex
// (www → apex 308-redirects before any fetch runs), so apex-only CORS is correct
// for the deployed setup. NOTE: the payload is fully public/redacted — CORS here
// is brand/anti-leech scoping, not a security boundary. If the site is ever
// served FROM www without redirect, add www as a second allowlisted origin
// (which then requires going dynamic / dropping the cache — a conscious trade).
const ALLOW_ORIGIN = 'https://eaglewatch.ph'

const CORS = {
  'Access-Control-Allow-Origin': ALLOW_ORIGIN,
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  Vary: 'Origin',
}

// authz-ok: public-by-design — CORS preflight, returns headers only.
export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS })
}

// authz-ok: public-by-design — consent-safe marketing map. loadPublicShowcaseData (lib/showcase/public-feed.ts) selects a minimal column set and
//   projects to a redacted payload (no names, contacts, health or commanders; client logos only where logo_public). ISR-cached.
export async function GET() {
  try {
    const payload = await loadPublicShowcaseData()
    return NextResponse.json(payload, {
      headers: {
        ...CORS,
        'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
      },
    })
  } catch (err) {
    console.error('[public/showcase-map] failed', err)
    // Never leak internals; the site renders its typed fallback on a non-200.
    return NextResponse.json({ error: 'unavailable' }, { status: 503, headers: CORS })
  }
}
