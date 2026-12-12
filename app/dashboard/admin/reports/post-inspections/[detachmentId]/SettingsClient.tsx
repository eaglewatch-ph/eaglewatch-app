'use client'

import type { InspectionSettingsBundle } from '@/lib/post-inspections/types'
import GeneralCard from './GeneralCard'
import QuadrantBoard from './QuadrantBoard'
import AssignmentsEditor from './AssignmentsEditor'
import RoundWindowsEditor from './RoundWindowsEditor'

export default function SettingsClient({
  bundle,
  canEdit,
}: {
  bundle: InspectionSettingsBundle
  canEdit: boolean
}) {
  const config = bundle.config
  if (!config) return null
  return (
    <div className="space-y-6">
      <GeneralCard config={config} canEdit={canEdit} />
      <QuadrantBoard
        detachmentId={bundle.detachment.id}
        quadrants={bundle.quadrants}
        quadrantPosts={bundle.quadrantPosts}
        posts={bundle.posts}
        canEdit={canEdit}
      />
      <AssignmentsEditor
        detachmentId={bundle.detachment.id}
        assignments={bundle.assignments}
        quadrants={bundle.quadrants}
        quadrantPosts={bundle.quadrantPosts}
        posts={bundle.posts}
        canEdit={canEdit}
      />
      <RoundWindowsEditor
        // key: the editor keeps its own knownRev; a different detachment must remount it so a rev can never carry across.
        key={bundle.detachment.id}
        detachmentId={bundle.detachment.id}
        roundWindows={bundle.roundWindows}
        rev={config.round_windows_rev}
        canEdit={canEdit}
      />
    </div>
  )
}
