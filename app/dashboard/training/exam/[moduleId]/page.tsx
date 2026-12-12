import { notFound } from 'next/navigation'
import { getExamIntro } from '../../loader'
import { ExamFlow } from './ExamFlow'
import { trainingModuleTitleForTab } from '@/lib/page-titles'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'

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
  const intro = await getExamIntro(moduleId, as)
  if (!intro) notFound()
  return (
    <>
      {/* The static `exam` step has no page and is dropped from the trail, so the name says it. */}
      <BreadcrumbName value={moduleId} label={`Exam — ${intro.moduleTitle}`} />
      <ExamFlow intro={intro} previewAs={intro.preview ? as : undefined} autoReview={review === '1'} />
    </>
  )
}
