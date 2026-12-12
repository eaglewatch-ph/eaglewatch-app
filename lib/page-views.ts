// Guard-portal page-view recorder (funnel spec §1). Daily grain, written AS
// THE SIGNED-IN USER — recording must never block or break the page it
// instruments.
//
// ⚠️ Do NOT reach for `.upsert(..., { ignoreDuplicates: true })` here, however
// natural it looks. PostgREST implements every upsert as `INSERT … ON CONFLICT
// …`, and Postgres applies the table's *SELECT* policy to the conflicting row —
// so an upsert needs a SELECT policy on top of the INSERT one. `guard_page_views`
// grants SELECT to admins only, which meant the upsert 403'd (42501) for every
// guard while silently succeeding for the admin who smoke-tested it. Measured on
// prod 2026-08-11: guard → plain insert 201 / upsert 403; admin → both 201.
// A plain INSERT plus tolerating the 23505 duplicate IS the daily-grain dedupe,
// and it needs nothing but the insert-own policy.
import 'server-only'

import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const GUARD_DOCUMENTS_PAGE_KEY = 'guard-documents'

// Guard Guide online opens: the index, and one key per topic. Daily grain, so a row means "opened that day".
// Only a section id from the guide content is ever appended (never user input), so the key set stays bounded.
export const GUARD_GUIDE_PAGE_KEY = 'guard-guide'
export const guardGuideTopicPageKey = (sectionId: string): string => `${GUARD_GUIDE_PAGE_KEY}:${sectionId}`

/** Postgres unique_violation — the second+ visit on the same PHT day. */
const DUPLICATE_KEY = '23505'

export type PageViewOutcome = 'recorded' | 'duplicate' | 'failed'

export async function recordGuardPageView(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  pageKey: string,
): Promise<PageViewOutcome> {
  try {
    const { error } = await supabase
      .from('guard_page_views')
      .insert({ user_id: userId, page_key: pageKey, view_date: getRequestTodayPHT() })

    if (!error) return 'recorded'
    // Already recorded today — the dedupe working, not a failure.
    if (error.code === DUPLICATE_KEY) return 'duplicate'

    // Anything else is a real instrumentation outage. supabase-js RETURNS
    // PostgREST errors rather than throwing, so the try/catch below never saw
    // these — a whole cohort read as "nobody visited" for 4 days. Never throw,
    // but never go quiet either: this lands in the Vercel runtime log.
    console.warn('[page-views] insert failed', { pageKey, code: error.code, error })
    return 'failed'
  } catch (err) {
    // Thrown (network/transport) failures — instrumentation must never take
    // down the guard's page.
    console.warn('[page-views] insert threw', { pageKey, error: err })
    return 'failed'
  }
}
