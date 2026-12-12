'use client'

// Read-only chips shown above Vacation Leave form fields. Pulls
// tenure / last VL date / recruitment-benefit usage from the guard's
// employees row. Loads once per modal-open.

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { fetchProfileFacts } from './profile-facts-actions'
import { todayPHT } from '@/lib/datetime/pht'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

type Facts = {
  tenure: string
  lastVacationLeave: string | null
  recruitmentBenefitUsed: boolean
}

function fmtDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'short', day: 'numeric', year: 'numeric',
  })
}

/** `today` is the PHT day (`todayPHT()`) — the UTC month of `new Date()` is
 *  last month from 00:00 to 08:00 PHT on the 1st. */
function fmtTenure(startDate: string | null, today: string): string {
  if (!startDate) return '—'
  const start = new Date(startDate + 'T00:00:00Z')
  if (Number.isNaN(start.getTime())) return '—'
  const [ty, tm] = today.split('-').map(Number)
  let years = ty - start.getUTCFullYear()
  let months = tm - 1 - start.getUTCMonth()
  if (months < 0) { years -= 1; months += 12 }
  if (years <= 0 && months <= 0) return '< 1 month'
  if (years <= 0) return `${months}m`
  return `${years}y ${months}m`
}

export default function ProfileFacts({ guardId }: { guardId: string }) {
  const [facts, setFacts] = useState<Facts | null>(null)

  useEffect(() => {
    if (!guardId) return
    let cancelled = false
    const supabase = createClient()

    ;(async () => {
      // // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
      await whenStreamSettled()
      if (cancelled) return
      // recruitment_benefit_used is closed to `authenticated` by the employees
      // column grant — no browser client can read it, so it (and start_date,
      // fetched alongside it) come from a server action instead. The sound-off
      // query below stays a direct browser read; none of its columns are closed.
      // allSettled, not all: fetchProfileFacts is a server action, and a
      // server action REJECTS (rate limit, or a deploy invalidating the action
      // id baked into an open tab) where the browser query it replaced merely
      // resolved to { data: null }. With Promise.all one rejection leaves this
      // async IIFE unhandled and the card stuck on '…' forever. Same shape as
      // the sibling autofill loader in RequestBackToDutyForm.
      const [profileRes, lastVlRes] = await Promise.allSettled([
        fetchProfileFacts(guardId),
        (supabase as any)
          .from('guard_movement_reports')
          .select('effective_date')
          .eq('guard_id', guardId)
          .eq('movement_type', 'on_vacation_leave')
          .eq('review_status', 'acknowledged')
          .order('effective_date', { ascending: false })
          .limit(1)
          .maybeSingle(),
      ])

      if (cancelled) return
      const profile = profileRes.status === 'fulfilled' ? profileRes.value : null
      const lastVl = lastVlRes.status === 'fulfilled' ? lastVlRes.value?.data : null
      setFacts({
        tenure: fmtTenure(profile?.startDate ?? null, todayPHT()), // post-mount (inside the effect), not render
        lastVacationLeave: lastVl?.effective_date ?? null,
        recruitmentBenefitUsed: profile?.recruitmentBenefitUsed ?? false,
      })
    })()

    return () => { cancelled = true }
  }, [guardId])

  return (
    <div className="bg-cyan-50 border border-cyan-100 rounded-md px-3 py-2 grid grid-cols-3 gap-3 text-xs">
      <div>
        <div className="text-cyan-700 uppercase tracking-wide font-medium">Tenure</div>
        <div className="text-cyan-900 font-semibold">{facts?.tenure ?? '…'}</div>
      </div>
      <div>
        <div className="text-cyan-700 uppercase tracking-wide font-medium">Last VL</div>
        <div className="text-cyan-900 font-semibold">{fmtDate(facts?.lastVacationLeave ?? null)}</div>
      </div>
      <div>
        <div className="text-cyan-700 uppercase tracking-wide font-medium">Recruitment Benefit</div>
        <div className="text-cyan-900 font-semibold">
          {facts == null ? '…' : facts.recruitmentBenefitUsed ? 'Used' : 'Unused'}
        </div>
      </div>
    </div>
  )
}
