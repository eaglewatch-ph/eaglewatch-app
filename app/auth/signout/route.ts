// app/auth/signout/route.ts
//
// POST -> the same sign-out as signOutAction, for a person the account gates block (#716): the middleware answers their
// server actions with a refusal (lib/auth/account-gate.ts), signOutAction included. /auth/* is sessionless in the
// middleware, so no account gate applies here. The client goes through signOutIfGated (lib/auth/already-signed-out.ts).
import { NextResponse } from 'next/server'
import { endOwnSession } from '@/lib/auth/end-session'
import { json, rejectCrossOrigin } from '@/lib/http/route-guard'

export const dynamic = 'force-dynamic'

// authz-ok: self-scoped — acts only on the caller's own session cookie via supabase.auth.signOut(); it takes no
//   parameter at all. CSRF: rejectCrossOrigin below.
export async function POST(request: Request) {
  const blocked = rejectCrossOrigin(request)
  if (blocked) return blocked
  try {
    const { error } = await endOwnSession()
    if (error) throw error
  } catch (e) {
    console.error('[auth] sign-out route failed', e)
    return json({ error: 'Sign out failed.' }, 500)
  }
  return new NextResponse(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
}
