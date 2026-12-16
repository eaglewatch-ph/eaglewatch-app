import { CardShell } from '@/components/dashboard/CardShell'
import { getGuardPortalHome } from '@/app/dashboard/training/loader'
import { TrainingReadError } from '@/lib/training/read-error'
import type { GuardPortalHome } from '@/types/training'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

export default async function TrainingCard({ ctx }: { ctx: RoleHomeContext }) {
  let home: GuardPortalHome | null
  try {
    home = await getGuardPortalHome(ctx.previewEmployeeId ?? undefined)
  } catch (e) {
    // Only a read error: anything else (a redirect, a bug) must keep propagating.
    if (!(e instanceof TrainingReadError)) throw e
    // "0%" would read as lost progress, so a read error shows a dash instead.
    return (
      <CardShell cardKey="gd-training" title="My training" subtitle="overall complete"
        heroNum="—" severity="ok"
        viewAllHref="/dashboard/training" viewAllLabel="Open training →">
        <p className="text-sm text-muted-foreground">Couldn&apos;t load your training.</p>
      </CardShell>
    )
  }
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
      <p className="text-sm text-muted-foreground">{home?.requiredComplete ? 'All required modules done.' : 'Required modules in progress.'}</p>
    </CardShell>
  )
}
