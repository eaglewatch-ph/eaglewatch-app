import { notFound } from 'next/navigation'
import { getLessonForGuard } from '../../loader'
import { ModuleNav } from '../../ModuleNav'
import { LessonPlayer } from './LessonPlayer'
import { trainingLessonTitleForTab } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { TrainingReadError } from '@/lib/training/read-error'
import type { GuardLessonView } from '@/types/training'

export async function generateMetadata({ params }: { params: Promise<{ lessonId: string }> }) {
  const { lessonId } = await params
  const name = await trainingLessonTitleForTab(lessonId)
  return { title: name ? `Lesson — ${name}` : 'Lesson' }
}


export default async function LessonPage({
  params,
  searchParams,
}: {
  params: Promise<{ lessonId: string }>
  searchParams: Promise<{ as?: string }>
}) {
  const { lessonId } = await params
  const { as } = await searchParams
  let view: GuardLessonView | null
  try {
    view = await getLessonForGuard(lessonId, as)
  } catch (e) {
    // Only a read error: anything else keeps propagating. A short read must not show a wrong next step.
    if (!(e instanceof TrainingReadError)) throw e
    return <LoadFailedAlert what="this lesson" />
  }
  if (!view) notFound()
  const previewAs = view.preview ? as : undefined
  return (
    <div className="space-y-5">
      <BreadcrumbName value={lessonId} label={view.lesson.title} />
      <ModuleNav toc={view.toc} currentTitle={view.lesson.title} as={previewAs} />
      <LessonPlayer view={view} previewAs={previewAs} />
    </div>
  )
}
