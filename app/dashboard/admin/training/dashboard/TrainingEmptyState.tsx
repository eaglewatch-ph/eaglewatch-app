// app/dashboard/admin/training/dashboard/TrainingEmptyState.tsx
//
// Honest empty-state for the Training dashboard when no required module is
// published yet. Without it, the underlying view marks every enrolled guard
// "vacuously complete" (required.every() over [] === true) — so the roster
// would otherwise read as "everyone 100% complete", which is misleading.
// Presentational only (no hooks) — safe to render from the client shell wrapper.

import Link from 'next/link'
import { GraduationCap, ArrowRight } from 'lucide-react'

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
    <div className="mx-auto max-w-xl rounded-2xl border border-slate-200 bg-white p-8 text-center">
      <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-indigo-50">
        <GraduationCap className="h-6 w-6 text-indigo-600" aria-hidden="true" />
      </div>
      <h2 className="text-lg font-semibold text-slate-900">
        No required curriculum published yet
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-600">{enrolledLine}</p>
      {isAdminSurface ? (
        <>
          <p className="mt-3 text-sm leading-relaxed text-slate-600">
            Build the onboarding modules, lessons and exams, then publish at least
            one <span className="font-medium">required</span> module to start tracking
            completion. Until then, completion figures aren&apos;t meaningful.
          </p>
          <Link
            href="/dashboard/admin/training"
            className="mt-5 inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-5 py-3 text-sm font-semibold text-white hover:bg-indigo-700"
          >
            Open Training editor
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </>
      ) : (
        <p className="mt-3 text-sm leading-relaxed text-slate-600">
          HR hasn&apos;t published the onboarding curriculum yet. You&apos;ll be able to
          track your guards&apos; progress here once it goes live.
        </p>
      )}
    </div>
  )
}
