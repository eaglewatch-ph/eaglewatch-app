import { CardShell } from '@/components/dashboard/CardShell'
import { getFatigueForDetachments } from '@/lib/dashboard/role-home/fetchers/fatigue'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function FatigueCard({ ctx }: { ctx: RoleHomeContext }) {
  const { count, boundedCount, minStreak } = await getFatigueForDetachments(ctx.detachmentIds, 7)
  return (
    <CardShell
      cardKey="sup-fatigue"
      title="Fatigue Watch"
      subtitle="current streaks"
      heroNum={count}
      severity={count > 0 ? 'warn' : 'ok'}
      viewAllHref="/dashboard/supervisors-portal/roster"
    >
      <p className="text-sm text-slate-600">guards on {minStreak}+ day streaks</p>
      {count > boundedCount && (
        <p className="text-xs text-slate-500 mt-0.5">
          {boundedCount} with a verified rest day before the streak
        </p>
      )}
    </CardShell>
  )
}
