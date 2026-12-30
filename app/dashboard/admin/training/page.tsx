import Link from 'next/link'
import { Info } from 'lucide-react'
import { getAllCurricula, getModulesWithDetail, getCurriculumAssignments, getAllClients } from './loader'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { NewModuleButton, ModuleList } from './ModuleEditor'
import { PreviewAsGuard } from './PreviewAsGuard'
import { CurriculumSelector } from './CurriculumSelector'
import { CurriculumAssignmentPanel } from './CurriculumAssignmentPanel'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'

export const metadata = { title: 'Training Curricula' }

const FRAME = cn(DOCUMENT_PAGE, 'py-6 space-y-6')
const HEADING = { title: 'Training curricula', caption: 'The modules, lessons and exams guards learn from' }


export default async function TrainingAdminPage({ searchParams }: { searchParams: Promise<{ curriculum?: string }> }) {
  const { curriculum: curriculumParam } = await searchParams
  // Every training write needs Training edit (requireSectionEdit / requireAdminSectionEdit); the layout only
  // guarantees VIEW, so a view-only admin reads the curricula without the editing controls.
  const canEdit = canEditSection(await getAdminAccess(), 'training')
  // Each read fails on its own: a lost one is said in its own place and the rest of the page still shows.
  const curricula = await getAllCurricula().catch((error: unknown) => {
    if (isNextRedirect(error)) throw error
    console.error('[training-curricula] the curricula did not load', { error })
    return null
  })
  if (!curricula) {
    return (
      <div className={FRAME}>
        <PageHeading {...HEADING} />
        <LoadFailedAlert what="the curricula" />
      </div>
    )
  }
  const dashboardLink = (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href="/dashboard/admin/training/dashboard">Onboarding dashboard</Link>
    </Button>
  )
  const readOnlyNotice = !canEdit && (
    <ReadOnlyNotice>
      Read-only — your classification can view training but not add, edit or publish curricula and modules.
    </ReadOnlyNotice>
  )
  if (curricula.length === 0) {
    return (
      <div className={FRAME}>
        <PageHeading {...HEADING} secondary={dashboardLink} />
        {readOnlyNotice}
        <Panel>
          <EmptyState kind="nothing-yet" message="No curriculum yet."
            action={canEdit ? <CurriculumSelector curricula={curricula} selectedId="" canEdit /> : undefined} />
        </Panel>
      </div>
    )
  }
  const picked = curricula.find((c) => c.id === curriculumParam)
  const selected = picked ?? curricula.find((c) => c.is_default) ?? curricula[0]
  const [modules, assignmentView, clients] = await Promise.all([
    getModulesWithDetail(selected.id).catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[training-curricula] the modules did not load', { error })
      return null
    }),
    selected.is_default ? Promise.resolve(null) : getCurriculumAssignments(selected.id).catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[training-curricula] the assignments did not load', { error })
      return null
    }),
    selected.is_default ? Promise.resolve([]) : getAllClients().catch((error: unknown) => {
      if (isNextRedirect(error)) throw error
      console.error('[training-curricula] the client list did not load', { error })
      return null
    }),
  ])

  return (
    <div className={FRAME}>
      <PageHeading
        {...HEADING}
        // Stays mounted when the module list is lost (off until it loads): its draft and duplicate check must survive. Keyed: a
        // half-typed module belongs to one curriculum.
        action={canEdit
          ? <NewModuleButton key={selected.id} curriculumId={selected.id} existingTitles={modules ? modules.map((m) => m.title) : null} />
          : undefined}
        secondary={dashboardLink}
      />
      {readOnlyNotice}
      {curriculumParam && !picked && (
        <Alert role="status" className="flex items-center gap-3 border-info-fg/30 bg-info-bg text-info-fg">
          <Info aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-info-fg">
            That curriculum was not found. Showing {selected.name} instead.
          </AlertDescription>
        </Alert>
      )}
      <CurriculumSelector curricula={curricula} selectedId={selected.id} canEdit={canEdit} />
      {!selected.is_default && (assignmentView ? (
        <div className="space-y-2">
          {selected.show_to_all && (
            <p className="rounded-md bg-info-bg px-3 py-2 text-sm text-info-fg">
              This track is shown to all guards regardless of assignment. Detachment / client targets below are optional and only add it to enrollment for those guards.
            </p>
          )}
          {!clients && <LoadFailedAlert what="the client list" />}
          {/* disabled fieldset: a view-only admin sees the assignments but cannot change them */}
          <fieldset disabled={!canEdit} className="contents">
            {/* Keyed: a waiting confirm writes to the curriculum it was opened for. */}
            <CurriculumAssignmentPanel key={selected.id} curriculumId={selected.id} view={assignmentView} clients={clients ?? []} shownToAll={selected.show_to_all} />
          </fieldset>
        </div>
      ) : (
        <LoadFailedAlert what="who this curriculum is assigned to" />
      ))}
      <PreviewAsGuard />
      {!modules ? (
        <LoadFailedAlert what="the modules" />
      ) : modules.length === 0 ? (
        <Panel>
          <EmptyState kind="nothing-yet" message={canEdit ? 'No modules yet. Add the first one with Add module.' : 'No modules yet.'} />
        </Panel>
      ) : (
        <ModuleList modules={modules} assignmentView={assignmentView} canEdit={canEdit} />
      )}
    </div>
  )
}
