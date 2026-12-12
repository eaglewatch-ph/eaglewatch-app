// app/dashboard/admin/notifications/settings/DepartmentFilter.tsx
'use client'
import { useTransition } from 'react'
import { Loader2 } from 'lucide-react'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { ASSIGNABLE_DEPARTMENTS, classificationLabel } from '@/lib/admin-rbac/sections'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { FILTER_ITEM } from './EmailViewFilter'

export function DepartmentFilter({ current }: { current: string | null }) {
  const { writeParams } = useUrlParams()
  const [isPending, startTransition] = useTransition()

  function setDept(dept: string) {
    startTransition(() => writeParams((params) => {
      if (!dept || dept === 'all') params.delete('dept')
      else params.set('dept', dept)
    }, { push: true }))
  }

  return (
    <div className="flex flex-col gap-1.5" aria-busy={isPending}>
      <span className="text-xs font-medium text-muted-foreground">Department</span>
      <div className="flex items-center gap-2">
        <ToggleGroup
          type="single" value={current ?? 'all'} onValueChange={setDept}
          variant="outline" size="sm" spacing={2} aria-label="Department"
          className={cn('h-auto flex-wrap transition-opacity', isPending && 'opacity-60')}
        >
          <ToggleGroupItem value="all" className={cn(TAP_MD, FILTER_ITEM)}>All</ToggleGroupItem>
          {ASSIGNABLE_DEPARTMENTS.map((d) => (
            <ToggleGroupItem key={d} value={d} className={cn(TAP_MD, FILTER_ITEM)}>
              {classificationLabel(d)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        {isPending && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />}
      </div>
      {current && (
        <p className="text-xs text-muted-foreground">
          Showing notifications sent to {classificationLabel(current)} admins and managers (plus org-wide recipients).
        </p>
      )}
    </div>
  )
}
