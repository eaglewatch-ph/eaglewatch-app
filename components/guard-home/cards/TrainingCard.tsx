import { CardShell } from '@/components/dashboard/CardShell'
import { getGuardPortalHome } from '@/app/dashboard/training/loader'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function TrainingCard({ ctx }: { ctx: RoleHomeContext }) {
  const home = await getGuardPortalHome(ctx.previewEmployeeId ?? undefined)
  const pct = home?.overallPct ?? 0
  const continueHref = home?.continueLessonId
    ? `/dashboard/training/lesson/${home.continueLessonId}`
    : home?.continueExamModuleId
      ? `/dashboard/training/exam/${home.continueExamModuleId}`
      : '/dashboard/training'
  return (
    <CardShell cardKey="gd-training" title="My training" subtitle="overall complete"
      heroNum={`${pct}%`} severity={home?.requiredComplete ? 'ok' : 'warn'}
      viewAllHref={continueHref} viewAllLabel={home?.requiredComplete ? 'Review →' : 'Continue →'}>
      <p className="text-sm text-slate-600">{home?.requiredComplete ? 'All required modules done.' : 'Required modules in progress.'}</p>
    </CardShell>
  )
}
