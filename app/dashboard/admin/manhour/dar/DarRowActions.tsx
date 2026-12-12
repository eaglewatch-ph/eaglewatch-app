// app/dashboard/admin/manhour/dar/DarRowActions.tsx
'use client';

import Link from 'next/link';
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent,
  DropdownMenuItem, DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target';
import type { DarDashboardRow } from '@/lib/dar/list-dar-rows';

function clientSlug(label: string | null): 'mcdonalds' | 'planet-sports' | null {
  if (label === 'McDo') return 'mcdonalds';
  if (label === 'Planet Sports') return 'planet-sports';
  return null;
}

export function DarRowActions({
  row,
  today,
  onOpenAudit,
}: {
  row: DarDashboardRow;
  // Server-computed todayPHT() (PHT calendar date), threaded from page.tsx.
  // Previously read new Date() (host clock, UTC digits) — never the device
  // clock here, or a skewed admin's browser can disagree with the server HTML.
  // Switching this from UTC to PHT is intentional (PHT is the product rule).
  today: string;
  onOpenAudit: () => void;
}) {
  const slug = clientSlug(row.client_label);

  return (
    <div className="flex items-center gap-2 justify-end">
      {row.is_dar_enabled && (
        <Link
          href={`/dashboard/admin/manhour/dar/${row.detachment_id}/${today}`}
          className={cn('text-xs text-blue-700 underline inline-flex items-center', TAP_MD)}
        >
          Open DAR
        </Link>
      )}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="sm" className={cn('h-6 px-2 text-xs', TAP_ICON_MD)}>
            ⋯
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {row.is_dar_enabled && (
            <>
              <DropdownMenuItem onSelect={onOpenAudit}>
                View audit log
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild merges its own TAP_MD (components/ui/dropdown-menu.tsx) onto this Link via Radix Slot at render */}
            <Link href={`/dashboard/admin/clients/detachments/${row.detachment_id}`}>
              Detachment profile
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild merges its own TAP_MD (components/ui/dropdown-menu.tsx) onto this Link via Radix Slot at render */}
            <Link href={`/dashboard/admin/clients/detachments/${row.detachment_id}/posts`}>
              Posts editor
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild merges its own TAP_MD (components/ui/dropdown-menu.tsx) onto this Link via Radix Slot at render */}
            <Link href={`/dashboard/admin/clients/detachments/${row.detachment_id}?tab=manhours`}>
              IDOF entries
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild merges its own TAP_MD (components/ui/dropdown-menu.tsx) onto this Link via Radix Slot at render */}
            <Link href={`/dashboard/admin/clients/detachments/${row.detachment_id}?tab=dar`}>
              Timekeeping & DAR settings
            </Link>
          </DropdownMenuItem>
          {slug && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild>
                {/* tap-ok: DropdownMenuItem asChild merges its own TAP_MD (components/ui/dropdown-menu.tsx) onto this Link via Radix Slot at render */}
                <Link href={`/dashboard/reports/securityassistant/${slug}/dtr/dmc`}>
                  Open DMC pivot
                </Link>
              </DropdownMenuItem>
              <DropdownMenuItem asChild>
                {/* tap-ok: DropdownMenuItem asChild merges its own TAP_MD (components/ui/dropdown-menu.tsx) onto this Link via Radix Slot at render */}
                <Link href={`/dashboard/reports/securityassistant/${slug}/manhour-deviation`}>
                  Open Manhour Audit
                </Link>
              </DropdownMenuItem>
            </>
          )}
          {row.dar_status === 'past_deadline' && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild>
                {/* tap-ok: DropdownMenuItem asChild merges its own TAP_MD (components/ui/dropdown-menu.tsx) onto this Link via Radix Slot at render */}
                <Link href={`/dashboard/admin/discipline-cases?detachment=${row.detachment_id}&reason=dar_overdue&date=${today}`}>
                  Send to discipline queue
                </Link>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
