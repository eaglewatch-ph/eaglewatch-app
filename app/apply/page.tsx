// PUBLIC (no auth): the applicant's page, opened from the QR poster. It reads only this phone's own cookie.

import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import { APPLY_COOKIE, readLimitedApplyState, tokenHashFromCookie } from '@/lib/applicants/session'
import type { ApplyState } from '@/lib/applicants/types'
import ApplyPhone from './ApplyPhone'

export const metadata: Metadata = {
  title: 'Apply',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
}

/**
 * The same read as GET /api/public/apply/state, on the same allowance. null when the database could not answer or the
 * allowance is used up: never `none` then, and the phone's poll asks again.
 */
async function firstState(): Promise<ApplyState | null> {
  const hash = tokenHashFromCookie((await cookies()).get(APPLY_COOKIE)?.value)
  if (!hash) return { kind: 'none' }
  try {
    const state = await readLimitedApplyState(hash)
    return state === 'rate_limited' ? null : state
  } catch (error) {
    console.error('[apply] first state failed', { error })
    return null
  }
}

export default async function ApplyPage() {
  return (
    <ApplyPhone
      initialState={await firstState()}
      turnstileSiteKey={process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || null}
    />
  )
}
