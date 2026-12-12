// app/api/time/route.ts
//
// The clock-skew banner's CONFIRM step (see lib/datetime/today-context.tsx /
// lib/datetime/skew.ts). The client records a device timestamp (`t0`)
// immediately before calling this route and another (`t1`) immediately after
// the response arrives, then estimates the server/device offset from the
// RTT midpoint — so this handler's only job is to hand back the server's OWN
// instant, as fresh as possible, every single time.
//
// `force-dynamic` + `Cache-Control: no-store` together rule out every layer
// that could otherwise serve a stale `nowMs` (Next's data cache, a CDN edge
// cache, a shared browser disk cache on a flaky mobile connection) — a stale
// value here would manufacture a false skew reading or mask a real one.
import { NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'

// authz-ok: public-by-design — returns only the server clock (Date.now()) for the clock-skew banner; reads no data.
export async function GET() {
  return NextResponse.json(
    { nowMs: Date.now() },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
