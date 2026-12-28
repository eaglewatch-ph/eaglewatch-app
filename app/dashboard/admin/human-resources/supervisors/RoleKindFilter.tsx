'use client'

import { Button } from '@/components/ui/button'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'

export type RoleKind = 'supervisory' | 'support'

// Role kind. Support roles are assigned to detachments but are not in the chain of command, so they'd otherwise read as commanders.
export default function RoleKindFilter({
  kind,
  counts,
}: {
  kind: RoleKind | null
  counts: { all: number; supervisory: number; support: number }
}) {
  // Writes through the shared URL writer: a link built from the last rendered params would drop a filter change still loading.
  const { writeParams } = useUrlParams()
  const options = [
    { key: null,          label: 'All roles',   count: counts.all },
    { key: 'supervisory', label: 'Supervisory', count: counts.supervisory },
    { key: 'support',     label: 'Support',     count: counts.support },
  ] as const

  return (
    <div className="mb-3 flex flex-wrap items-center gap-2" role="group" aria-label="Filter by role kind">
      {options.map((opt) => {
        const active = kind === opt.key
        return (
          <Button
            key={opt.label}
            type="button"
            size="sm"
            variant={active ? 'default' : 'outline'}
            className={TAP_MD}
            aria-current={active ? 'true' : undefined}
            onClick={() => writeParams((sp) => {
              if (opt.key) sp.set('kind', opt.key)
              else sp.delete('kind')
              sp.delete('page')
            })}
          >
            {opt.label}
            <span className="tabular-nums">{opt.count.toLocaleString()}</span>
          </Button>
        )
      })}
    </div>
  )
}
