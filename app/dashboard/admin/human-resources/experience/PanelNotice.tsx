'use client'

import { TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'

/** One warning line under the heading when a secondary read errored. `text` is a plain string from lib/experience/panel-notice.ts. */
export function PanelNotice({ text }: { text: string }) {
  const safeRefresh = useSafeRefresh()
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 text-sm text-warning-fg">
      <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
      <p className="min-w-0 flex-1 break-words">{text}</p>
      <Button type="button" variant="outline" className={TAP_MD} onClick={() => void safeRefresh()}>
        Retry
      </Button>
    </div>
  )
}
