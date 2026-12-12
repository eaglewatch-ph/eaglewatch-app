// app/dashboard/admin/notifications/settings/AudiencePreview.tsx
'use client'
import { useState, useTransition } from 'react'
import { Loader2, TriangleAlert } from 'lucide-react'
import type { NotificationSource } from '@/lib/notifications/registry-types'
import { previewNotificationAudience, type AudiencePreviewResult } from './preview-actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export function AudiencePreview({ source, notifKey }: { source: NotificationSource; notifKey: string }) {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<AudiencePreviewResult | null>(null)
  const [pending, start] = useTransition()

  function toggle() {
    if (open) { setOpen(false); return }
    setOpen(true)
    if (!data) start(async () => setData(await previewNotificationAudience(source, notifKey)))
  }

  return (
    <div className="mt-1">
      <button onClick={toggle} className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-border bg-muted px-3 text-xs font-medium text-foreground hover:border-muted-foreground')}>
        {open ? 'Hide recipients' : 'Who gets this?'}
      </button>
      {open && (
        <div className="mt-1 rounded-md border bg-muted/30 p-2 text-xs space-y-1">
          {pending && <span className="inline-flex items-center gap-1 text-muted-foreground"><Loader2 className="size-3 animate-spin" aria-hidden="true" /> Resolving…</span>}
          {data && 'error' in data && <span className="text-destructive">{data.error}</span>}
          {data && !('error' in data) && (
            <>
              {data.retain && <p className="text-muted-foreground">Uses the default recipients (all admins) — audience editor is a preview until custom routing is on.</p>}
              {data.resolved && data.resolved.count === 0 && !data.retain && (
                <p className="flex items-start gap-1.5 font-medium text-warning-fg"><TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />Resolves to 0 recipients — this audience is misconfigured; the notice would send to no one.</p>
              )}
              {data.resolved && data.resolved.count > 0 && (
                <div>
                  <p className="font-medium text-foreground">{data.resolved.count} recipient{data.resolved.count === 1 ? '' : 's'}:</p>
                  <p className="text-muted-foreground">{data.resolved.names.slice(0, 20).join(', ')}{data.resolved.names.length > 20 ? ` +${data.resolved.names.length - 20} more` : ''}</p>
                </div>
              )}
              {data.contextualLabels.length > 0 && (
                <p className="text-muted-foreground">Plus resolved when the event fires: {data.contextualLabels.join(', ')}.</p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
