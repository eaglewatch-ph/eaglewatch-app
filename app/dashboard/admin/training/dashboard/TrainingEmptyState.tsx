// app/dashboard/admin/training/dashboard/TrainingEmptyState.tsx
//
// Honest empty-state for the Training dashboard when no required module is
// published yet. Without it, the underlying view marks every enrolled guard
// "vacuously complete" (required.every() over [] === true) — so the roster
// would otherwise read as "everyone 100% complete", which is misleading.
// Presentational only (no hooks) — safe to render from the client list.

import Link from 'next/link'
import { GraduationCap, ArrowRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export default function TrainingEmptyState({
  isAdminSurface,
  enrolledCount,
}: {
  isAdminSurface: boolean
  enrolledCount: number
}) {
  const enrolledLine =
    enrolledCount > 0
      ? `${enrolledCount} guard${enrolledCount === 1 ? '' : 's'} ${
          enrolledCount === 1 ? 'is' : 'are'
        } already enrolled and waiting — their progress will appear here as soon as a curriculum is published.`
      : 'Once a curriculum is published, enrolled guards and their progress will appear here.'

  return (
    <div className="mx-auto max-w-xl rounded-lg border bg-card p-8 text-center">
      <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-info-bg">
        <GraduationCap className="h-6 w-6 text-info-fg" aria-hidden="true" />
      </div>
      <h2 className="text-lg font-semibold">
        No required curriculum published yet
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{enrolledLine}</p>
      {isAdminSurface ? (
        <>
          <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
            Build the onboarding modules, lessons and exams, then publish at least
            one <span className="font-medium">required</span> module to start tracking
            completion. Until then, completion figures aren&apos;t meaningful.
          </p>
          <Button asChild className={cn(TAP_MD, 'mt-5')}>
            <Link href="/dashboard/admin/training" className={TAP_MD}>
              Open Training editor
              <ArrowRight aria-hidden="true" />
            </Link>
          </Button>
        </>
      ) : (
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
          HR hasn&apos;t published the onboarding curriculum yet. You&apos;ll be able to
          track your guards&apos; progress here once it goes live.
        </p>
      )}
    </div>
  )
}
