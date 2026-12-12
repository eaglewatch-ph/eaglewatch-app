// app/api/cron/experience-milestone-nudge/route.ts
//
// Vercel-Cron (monthly: 1st, 02:30 UTC = 10:30 PHT) that checks whether LAST
// month's 1/5/10-yr loyalty-award milestone anniversaries were actually
// actioned in the Awards worklist (/dashboard/admin/human-resources/experience/awards).
// Reuses loadAwardsWorklist (already computes the trailing-12-month milestone
// rows via milestonesForMonth — no anniversary math re-derived here) and the
// pure decision logic in lib/experience/milestone-nudge.ts.
//
// Silent (successful no-op) when last month has zero un-actioned ('pending')
// milestones — a clean month must stay quiet or the nudge becomes noise
// people filter out. When un-actioned > 0, fires ONE admin notification
// (experience.milestone_nudge) summarizing last month's total/un-actioned/tier
// breakdown plus a heads-up count of this month's upcoming anniversaries.
//
// Dedup: only fires once per PHT calendar MONTH — before calling notifyAdmins,
// checks for an admin_notifications row of this type already created since
// the start of the current PHT month (mirrors experience-drain-watch's
// same-day dedup, adapted to a monthly cadence).
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { experienceMilestoneNudge } from '@/lib/cron-health/registry'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { loadAwardsWorklist } from '@/app/dashboard/admin/human-resources/experience/awards/data'
import { planMilestoneNudge } from '@/lib/experience/milestone-nudge'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const KIND = 'experience.milestone_nudge'

// Date-only render anchored to noon UTC + explicit timeZone — same calendar
// month in any host zone (invariant #5 / lint:tz exemption).
function monthLabel(monthKey: string): string {
  return new Date(`${monthKey}-01T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'long', year: 'numeric', timeZone: 'UTC',
  })
}

export const GET = withCronHealth(experienceMilestoneNudge, async (sb) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const worklist = await loadAwardsWorklist(sb as any)
  // months = trailing12Months(today): oldest→newest, 12 entries. Index 11 is
  // the current (in-progress) month, index 10 is the month that just closed.
  const lastMonthKey = worklist.months[10]
  const thisMonthKey = worklist.months[11]
  const plan = planMilestoneNudge(worklist.rows, lastMonthKey, thisMonthKey)

  if (!plan.notify) {
    return { notified: false, reason: 'no-unactioned-milestones', lastMonthKey, totalLastMonth: plan.totalLastMonth }
  }

  // Same-month dedup — don't re-notify if this month's read already fired.
  const monthStart = `${thisMonthKey}-01`
  const { gteUtc } = phtDayBoundsUtc(monthStart)
  const { data: already, error: dupErr } = await sb
    .from('admin_notifications')
    .select('id')
    .eq('type', KIND)
    .gte('created_at', gteUtc)
    .limit(1)
    .maybeSingle()
  if (dupErr) throw new Error(`admin_notifications dedup check failed: ${dupErr.message}`)
  if (already) return { notified: false, reason: 'already-notified-this-month' }

  const tierText = plan.tierBreakdown.map(t => `${t.years}-yr: ${t.count}`).join(' · ')
  const title = `${plan.unactionedLastMonth} loyalty-award milestone${plan.unactionedLastMonth === 1 ? '' : 's'} from ${monthLabel(lastMonthKey)} still pending`
  const body =
    `${plan.totalLastMonth} service-anniversary milestone${plan.totalLastMonth === 1 ? '' : 's'} fell in ${monthLabel(lastMonthKey)}; ` +
    `${plan.unactionedLastMonth} ${plan.unactionedLastMonth === 1 ? 'is' : 'are'} still un-actioned (${tierText}). ` +
    `${plan.upcomingThisMonth} more anniversar${plan.upcomingThisMonth === 1 ? 'y is' : 'ies are'} coming up this month.`

  await notifyAdmins({
    allFailed: 'queue',
    type: KIND,
    priority: 'medium',
    title,
    body,
    payload: {
      lastMonthKey: plan.lastMonthKey,
      totalLastMonth: plan.totalLastMonth,
      unactionedLastMonth: plan.unactionedLastMonth,
      tierBreakdown: plan.tierBreakdown,
      thisMonthKey: plan.thisMonthKey,
      upcomingThisMonth: plan.upcomingThisMonth,
    },
  })

  // notifyAdmins returns void and swallows insert failures internally — verify
  // the row actually landed (reusing the dedup window) before reporting
  // success, else throw so the drop is recorded as a run FAILURE.
  const { data: landed } = await sb
    .from('admin_notifications')
    .select('id')
    .eq('type', KIND)
    .gte('created_at', gteUtc)
    .limit(1)
    .maybeSingle()
  if (!landed) throw new Error('notifyAdmins did not persist an admin_notifications row')

  return {
    notified: true,
    lastMonthKey: plan.lastMonthKey,
    totalLastMonth: plan.totalLastMonth,
    unactionedLastMonth: plan.unactionedLastMonth,
    upcomingThisMonth: plan.upcomingThisMonth,
  }
})
