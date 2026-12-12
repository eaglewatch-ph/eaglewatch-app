'use client'

import { useTransition } from 'react'
import { toast } from 'sonner'
import { ClipboardList, Copy, FilePlus2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import type { CopySource } from '@/lib/post-inspections/load-form'
import { STANDARD_TEMPLATE_QUESTIONS } from '@/lib/post-inspections/default-template'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import CopyFromDetachmentDialog from './CopyFromDetachmentDialog'
import { createInspectionTemplate } from './actions'

export default function FormSetup({
  detachmentId, copySources, canEdit,
}: {
  detachmentId: string
  copySources: CopySource[]
  canEdit: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  if (!canEdit) {
    return <p className="text-sm text-muted-foreground">No inspection form set up yet.</p>
  }
  const create = (seed: 'blank' | 'standard') =>
    startTransition(async () => {
      const res = await createInspectionTemplate(detachmentId, seed)
      if (res?.error) toast.error(res.error)
      else { toast.success('Draft created'); void safeRefresh() }
    })
  return (
    <div className="grid gap-4 md:grid-cols-3">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <ClipboardList className="h-4 w-4" /> Standard template
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            The proven post-check form ({STANDARD_TEMPLATE_QUESTIONS.length} questions): photo,
            post turnover, equipment C/I/N-A checks, breaktime, comments.
          </p>
          <Button size="sm" className={TAP_MD} disabled={pending} onClick={() => create('standard')}>
            Start with standard
          </Button>
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Copy className="h-4 w-4" /> Copy a detachment’s form
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Start from another detachment’s published form and adjust from there.
          </p>
          <CopyFromDetachmentDialog detachmentId={detachmentId} copySources={copySources} hasDraftWithQuestions={false} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <FilePlus2 className="h-4 w-4" /> Blank form
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">Build every section and question yourself.</p>
          <Button size="sm" variant="outline" className={TAP_MD} disabled={pending} onClick={() => create('blank')}>
            Start blank
          </Button>
        </CardContent>
      </Card>
    </div>
  )
}
