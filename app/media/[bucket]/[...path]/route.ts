// GET /media/<bucket>/<key>: the app's own link to a stored photo or video. It answers a redirect to a short-lived storage link, and
// only after the account is checked and the open is recorded in media_access_log. Middleware lets this path through for a session
// and answers signed-out requests itself; every check is repeated here.
import type { NextRequest } from 'next/server'
import { activeRoles, getAuthUser, getMyProfileRead } from '@/lib/auth'
import { canOpenMedia } from '@/lib/storage/media-access'
import { mediaPath, parseMediaRef, type MediaRef } from '@/lib/storage/media-ref'
import { getHourlySignedUrl } from '@/lib/storage/media-signed'
import { createAdminClient, verifiedImpersonatorId } from '@/lib/supabase/admin'

/** On every answer: nothing here may be stored or reused for another cookie, and the address never travels on as a referrer. */
const HEADERS = { 'Cache-Control': 'private, no-store', Vary: 'Cookie', 'Referrer-Policy': 'no-referrer' }

function refuse(status: number, message: string): Response {
  return new Response(message, { status, headers: { ...HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } })
}

const tryAgain = () => refuse(503, 'This file could not be opened. Please try again.')

/** One row per open, or false. A retry carries the same request_id, so a write whose answer was lost is not recorded twice. */
async function recordOpen(userId: string, ref: MediaRef): Promise<boolean> {
  try {
    const row = {
      request_id: crypto.randomUUID(),
      user_id: userId,
      impersonator_id: await verifiedImpersonatorId(userId),
      bucket: ref.bucket,
      object_name: ref.key,
    }
    const admin = createAdminClient()
    for (const attempt of [1, 2]) {
      const { error } = await admin.from('media_access_log').insert(row)
      // 23505 on the retry: the first write is there.
      if (!error || (attempt === 2 && error.code === '23505')) return true
      if (attempt === 2) console.error('[media] could not record an open', { userId, code: error.code, error })
    }
  } catch (error) {
    console.error('[media] could not record an open', { userId, error })
  }
  return false
}

// authz-ok: delegates to canOpenMedia in lib/storage/media-access.ts, which admits staff or the uploader of the object; the
// session and an active profile are required above it.
export async function GET(request: NextRequest): Promise<Response> {
  // The path as sent (dot segments already collapsed by the URL parser): the one (bucket, key) checked, recorded and signed.
  const { pathname, search } = request.nextUrl
  const ref = parseMediaRef(pathname)
  if (!ref || mediaPath(ref) !== pathname || search !== '') return refuse(404, 'Not found')

  const user = await getAuthUser()
  if (!user) return refuse(401, 'Please sign in')
  const { profile, readFailed } = await getMyProfileRead()
  if (readFailed) return tryAgain()
  if (!profile || profile.status !== 'active') return refuse(403, 'Not allowed')
  if (!canOpenMedia({ roles: activeRoles(profile), userId: user.id, bucket: ref.bucket, key: ref.key })) return refuse(403, 'Not allowed')

  const signed = await getHourlySignedUrl(ref.bucket, ref.key)
  if ('error' in signed) return signed.error === 'missing' ? refuse(404, 'Not found') : tryAgain()
  if (!(await recordOpen(user.id, ref))) return tryAgain()

  return new Response(null, { status: 302, headers: { ...HEADERS, Location: signed.url } })
}
