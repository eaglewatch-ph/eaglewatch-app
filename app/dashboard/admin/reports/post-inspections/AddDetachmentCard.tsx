'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { TAP_MD } from '@/lib/ui/tap-target'
import { createInspectionConfig } from './actions'

export default function AddDetachmentCard() {
  const [detachmentId, setDetachmentId] = useState('')
  const [pending, startTransition] = useTransition()

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Set up a detachment</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="flex-1">
          <DetachmentPicker
            name="detachment_id"
            placeholder="Search detachment by name…"
            recentKey="post-inspections"
            onChange={(d) => setDetachmentId(d?.id ?? '')}
          />
        </div>
        <Button
          className={TAP_MD}
          disabled={!detachmentId || pending}
          onClick={() => startTransition(async () => {
            const res = await createInspectionConfig(detachmentId)
            if (res?.error) toast.error(res.error)
          })}
        >
          {pending ? 'Setting up…' : 'Configure inspections'}
        </Button>
      </CardContent>
    </Card>
  )
}
