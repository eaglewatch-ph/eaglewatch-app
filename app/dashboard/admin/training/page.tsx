import Link from 'next/link'
import { getAllCurricula, getCurriculum, getModulesWithDetail, getCurriculumAssignments, getAllClients } from './loader'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { NewModuleButton, ModuleList } from './ModuleEditor'
import { PreviewAsGuard } from './PreviewAsGuard'
import { CurriculumSelector } from './CurriculumSelector'
import { CurriculumAssignmentPanel } from './CurriculumAssignmentPanel'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'

export const metadata = { title: 'Training Curricula' }


export default async function TrainingAdminPage({ searchParams }: { searchParams: Promise<{ curriculum?: string }> }) {
  const { curriculum: curriculumParam } = await searchParams
  // Every training write needs Training edit (requireSectionEdit / requireAdminSectionEdit); the layout only
  // guarantees VIEW, so a view-only admin reads the curricula without the editing controls.
  const canEdit = canEditSection(await getAdminAccess(), 'training')
  const curricula = await getAllCurricula()
  if (curricula.length === 0) return <div className="p-6 text-sm text-muted-foreground">No curriculum found. Run the Plan 1 migration.</div>
  const selected = (curriculumParam ? await getCurriculum(curriculumParam) : null) || curricula.find((c) => c.is_default) || curricula[0]
  const [modules, assignmentView, clients] = await Promise.all([
    getModulesWithDetail(selected.id),
    selected.is_default ? Promise.resolve(null) : getCurriculumAssignments(selected.id),
    selected.is_default ? Promise.resolve([]) : getAllClients(),
  ])

  return (
    <div className="p-6 space-y-4 max-w-3xl">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h1 className="text-lg font-semibold flex items-center gap-2">
          <span>Curricula — {selected.name}</span>
          {selected.show_to_all && (
            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-700">Shown to all</span>
          )}
        </h1>
        <div className="flex items-center gap-2">
          <Link href="/dashboard/admin/training/dashboard" className={cn('inline-flex items-center gap-1.5 rounded-md border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-sm font-medium text-indigo-700 hover:bg-indigo-100', TAP_MD)}>HR Dashboard</Link>
          {canEdit && <NewModuleButton curriculumId={selected.id} existingTitles={modules.map((m) => m.title)} />}
        </div>
      </div>
      {!canEdit && (
        <ReadOnlyNotice>
          Read-only — your classification can view training but not add, edit or publish curricula and modules.
        </ReadOnlyNotice>
      )}
      <CurriculumSelector curricula={curricula} selectedId={selected.id} canEdit={canEdit} />
      {!selected.is_default && assignmentView && (
        <div className="space-y-2">
          {selected.show_to_all && (
            <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
              This track is shown to all guards regardless of assignment. Detachment / client targets below are optional and only add it to enrollment for those guards.
            </p>
          )}
          {/* disabled fieldset: a view-only admin sees the assignments but cannot change them */}
          <fieldset disabled={!canEdit} className="contents">
            <CurriculumAssignmentPanel curriculumId={selected.id} view={assignmentView} clients={clients} />
          </fieldset>
        </div>
      )}
      <PreviewAsGuard />
      {modules.length === 0 ? <p className="text-sm text-muted-foreground">No modules yet. Add your first one.</p> : <ModuleList modules={modules} assignmentView={assignmentView} canEdit={canEdit} />}
    </div>
  )
}
