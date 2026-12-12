// app/api/public/ping/route.ts
//
// "Can this browser reach the server right now?" probe for lib/ui/safe-refresh.ts. A client checks it before
// `router.refresh()`: Next 16.4.3 turns a refresh whose own request fails into a hard (MPA) navigation, which reloads
// the page and drops the user's unsaved edits.
//
// Deliberately empty: no database, no Supabase, no session or cookie work, no rate limiter. (`/api/public/health` is
// NOT reusable: it reads the database and is rate limited for the uptime monitor.) Sessionless because `/api/public/`
// is exempt in middleware.ts, and never cached by the service worker because every `/api/*` request is NetworkOnly
// (app/sw.ts rule 4), so an offline browser's probe really fails. 204 + `no-store` + `force-dynamic` rule out Next's
// and any CDN's cache, which would answer "reachable" while the network is down.
import { NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'

const reply = () => new NextResponse(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })

// authz-ok: public-by-design — empty 204 reachability probe: reads nothing, writes nothing, no session (lib/ui/safe-refresh.ts)
export function GET() { return reply() }
// authz-ok: public-by-design — same empty 204 probe as GET
export function HEAD() { return reply() }
