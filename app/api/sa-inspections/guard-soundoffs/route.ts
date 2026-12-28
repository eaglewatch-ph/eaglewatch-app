// app/api/sa-inspections/guard-soundoffs/route.ts
//
// GET ?guardId=<uuid>&kind=missed|incorrect -> { ok: true, data: rows } | { error } (400 bad request, 401 signed out,
// 403 denied, 500 read failed). The picked guard's 30-day sound-off history on the two new-inspection forms
// (app/dashboard/reports/securityassistant/_shared/useGuardSoundoffHistory.ts).
//
// A route handler, NOT a Server Action: Next runs every Server Action through ONE client queue, so a hung lookup would
// hold up the other list, its retry and the form's own Submit, and a timer cannot cancel it. A `fetch` can be aborted,
// and /api/ is NetworkOnly in app/sw.ts. A read-only GET, so there is no CSRF guard to run.
import { requireSaOrAdmin } from '@/lib/auth'
import { requireSectionView } from '@/lib/admin-rbac/require'
import { isLoginRedirect, json } from '@/lib/http/route-guard'
import { readIncorrectSoundoffs, readMissedSoundoffs } from '@/lib/sa-inspections/guard-soundoff-history'
import { UUID_RE } from '@/lib/uuid'

export const dynamic = 'force-dynamic'

const DENIED = 'SA or admin access is required.'

// authz-ok: the handler gates before any read: requireSaOrAdmin() (throws for a wrong role, redirects with no session) and
//   requireSectionView('reports-sa'), whose denial is returned as 403. The reads run on the caller's own cookie client.
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const guardId = params.get('guardId') ?? ''
  const kind = params.get('kind')
  if (!UUID_RE.test(guardId) || (kind !== 'missed' && kind !== 'incorrect')) return json({ error: 'Bad request.' }, 400)

  try {
    await requireSaOrAdmin()
    const view = await requireSectionView('reports-sa')
    if (!view.ok) return json({ error: view.error }, 403)
  } catch (e) {
    // requireSaOrAdmin() denies in TWO ways: it throws for a wrong role, but REDIRECTS to /login with no session.
    if (isLoginRedirect(e)) return json({ error: 'Signed out.' }, 401)
    return json({ error: DENIED }, 403)
  }

  try {
    const { rows, error } = await (kind === 'missed' ? readMissedSoundoffs(guardId) : readIncorrectSoundoffs(guardId))
    if (!error) return json({ ok: true, data: rows })
    console.error('[sa-inspections] guard sound-off read failed', { guardId, kind, code: error.code, error })
  } catch (error) {
    console.error('[sa-inspections] guard sound-off read failed', { guardId, kind, error })
  }
  return json({ error: "Couldn't load sound-offs." }, 500)
}
