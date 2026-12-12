// app/dashboard/admin/clients/detachments/map/WorkforceSiteDrawer.tsx
'use client'
// Desktop side drawer for the workforce lens. Opens when the user clicks
// "View roster →" on a site pin popup. Renders inside the WorkforceViewContext
// provider (same tree as the map) so WorkforceRosterBody reads live/range mode
// without any additional prop threading. Sheet API matches DetachmentCommandDrawer.
import Link from 'next/link'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Sheet, SheetContent, SheetTitle, SheetDescription } from '@/components/ui/sheet'
import { WorkforceRosterBody } from './WorkforceSitePanel'
import type { LensPin } from '@/lib/map-lenses/types'

export type WorkforceSiteDrawerProps = {
  pin: LensPin | null
  open: boolean
  onOpenChange: (o: boolean) => void
  openCommandCenter?: () => void
  /** Deployment-section access — gates the "Build roster" link (Roster Builder
   *  lives under deployment). The workforce lens is visible to deployment OR
   *  discipline admins, so a discipline-only admin must not see this link. */
  canRoster?: boolean
}

export function WorkforceSiteDrawer({ pin, open, onOpenChange, openCommandCenter, canRoster = false }: WorkforceSiteDrawerProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full sm:max-w-[420px] p-0 gap-0 flex flex-col"
      >
        {/* Header */}
        <div className="border-b border-gray-100 px-4 py-3 pr-10">
          <SheetTitle className="text-base">
            {pin?.name ?? '—'}
          </SheetTitle>
          {/* SheetDescription wires aria-describedby (Radix a11y); show the site
              subtitle when present, else keep it screen-reader-only. */}
          <SheetDescription className={pin?.popup.subtitle ? 'text-xs text-gray-500 mt-0.5' : 'sr-only'}>
            {pin?.popup.subtitle || 'Per-site workforce roster'}
          </SheetDescription>
        </div>

        {/* Body — scrolls; WorkforceRosterBody already caps at 60dvh when inline,
            but inside the Sheet it should fill the available height. Override the
            max-h so the Sheet itself handles scroll. */}
        <div className="flex-1 overflow-y-auto px-4 py-3">
          {pin && (
            <WorkforceRosterBody
              pin={pin}
              openCommandCenter={openCommandCenter}
              className="text-sm"
            />
          )}
        </div>

        {/* Quick links footer — deployment-gated (Roster Builder is a deployment tool). */}
        {pin && canRoster && (
          <div className="border-t border-gray-100 bg-gray-50 px-4 py-2.5">
            <Link
              href={`/dashboard/admin/deployment/roster-builder?detachmentId=${pin.id}`}
              className={cn(TAP_MD, 'inline-flex items-center text-xs font-medium text-blue-600 hover:underline')}
            >
              Build roster →
            </Link>
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}
