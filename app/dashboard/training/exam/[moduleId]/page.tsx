import { notFound } from 'next/navigation'
import { getExamIntro } from '../../loader'
import { ExamFlow } from './ExamFlow'
import { trainingModuleTitleForTab } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { TrainingReadError } from '@/lib/training/read-error'
import type { ExamIntro } from '@/types/training'

export async function generateMetadata({ params }: { params: Promise<{ moduleId: string }> }) {
  const { moduleId } = await params
  const name = await trainingModuleTitleForTab(moduleId)
  return { title: name ? `Exam — ${name}` : 'Exam' }
}


export default async function ExamPage({
  params, searchParams,
}: {
  params: Promise<{ moduleId: string }>
  searchParams: Promise<{ as?: string; review?: string }>
}) {
  const { moduleId } = await params
  const { as, review } = await searchParams
  let intro: ExamIntro | null
  try {
    intro = await getExamIntro(moduleId, as)
  } catch (e) {
    // Only a read error: a redirect or any other throw keeps propagating. A short read must
    // not render the "Finish all lessons" lock.
    if (!(e instanceof TrainingReadError)) throw e
    return <LoadFailedAlert what="this exam" />
  }
  if (!intro) notFound()
  return (
    <>
      {/* The static `exam` step has no page and is dropped from the trail, so the name says it. */}
      <BreadcrumbName value={moduleId} label={`Exam — ${intro.moduleTitle}`} />
      <ExamFlow intro={intro} previewAs={intro.preview ? as : undefined} autoReview={review === '1'} />
    </>
  )
}
