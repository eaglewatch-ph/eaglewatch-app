// app/api/public/pagasa/route.ts
// PUBLIC PAGASA tropical-cyclone advisory feed for eaglewatch.ph (PR6f).
// ISR-cached; CORS scoped to the marketing apex. On any failure the fetcher
// already returns a quiet (active:false) status, so this route always serves a
// renderable 200 — a missing advisory is a clean "no disturbance", not an error.
import { NextResponse } from 'next/server'
import { fetchPagasaStatus } from '@/lib/pagasa/fetch'

export const revalidate = 900 // 15 min
export const runtime = 'nodejs'

// Single static origin = the site's apex canonical host. The marketing site serves
// from the apex (www → apex 308-redirects before any fetch runs), so apex-only CORS
// is correct for the deployed setup. NOTE: the payload is fully public — CORS here
// is brand/anti-leech scoping, not a security boundary.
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

// authz-ok: public-by-design — the PAGASA tropical-cyclone advisory is public weather data fetched from PAGASA (lib/pagasa/fetch.ts); no database read.
export async function GET() {
  const status = await fetchPagasaStatus()
  return NextResponse.json(status, {
    headers: { ...CORS, 'Cache-Control': 'public, s-maxage=900, stale-while-revalidate=1800' },
  })
}
