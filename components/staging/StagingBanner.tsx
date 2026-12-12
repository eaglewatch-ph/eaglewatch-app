import 'server-only'
import { cache } from 'react'
import { connection } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { isStaging } from '@/lib/staging/flag'
import { formatPhtDateTime, parsePhtInstant } from '@/lib/datetime/pht-datetime'

// When the refresh script last finished: an ISO instant with an offset, written to app_settings AFTER a successful
// refresh only (PR B). null = unreadable or never refreshed.
const readRefreshedAt = cache(async (): Promise<string | null> => {
  try {
    const { data, error } = await createAdminClient()
      .from('app_settings').select('value').eq('key', 'staging.refreshed_at').maybeSingle()
    if (error || typeof data?.value !== 'string') return null
    return Number.isNaN(parsePhtInstant(data.value).getTime()) ? null : data.value
  } catch {
    return null
  }
})

/** The "this is staging" strip across the top of every page. Renders nothing (and reads nothing) anywhere but staging. */
export async function StagingBanner() {
  if (!isStaging()) return null
  // Reads the database per request: keep every staging page dynamic so the time is never frozen at build.
  await connection()
  const refreshedAt = await readRefreshedAt()
  const when = refreshedAt ? `refreshed ${formatPhtDateTime(refreshedAt, 'medium')}` : 'refreshed: unknown'
  return (
    <div role="status" className="border-b border-amber-300 bg-amber-100 px-4 py-1.5 text-center text-xs font-semibold text-amber-900">
      STAGING — test copy of live data · {when} · nothing here is sent to anyone
    </div>
  )
}
