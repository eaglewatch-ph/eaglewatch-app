// components/post-proposals/DeactivatedPosts.tsx — the site's deactivated posts, folded under the post grid. Reactivate puts
// one into the request (same post, same code); the row then shows in the grid as "Coming back".
'use client'

import { Button } from '@/components/ui/button'
import { formatDaysActive } from '@/components/ui/DaysActivePopover'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { LivePost } from '@/lib/post-proposals/types'

export function DeactivatedPosts({ posts, readOnly, busy, onReactivate }: {
  /** Deactivated posts the request does not already hold. */
  posts: LivePost[]
  /** The grid is read-only: the list stays, without its buttons. */
  readOnly: boolean
  /** A write is running: the buttons stay where they are, switched off. */
  busy: boolean
  onReactivate: (postId: string) => void
}) {
  if (posts.length === 0) return null
  return (
    <details className="rounded-lg border bg-card">
      <summary className={cn(TAP_MD, 'cursor-pointer px-3 py-3 text-sm font-medium text-foreground md:py-2')}>
        Deactivated posts ({posts.length})
      </summary>
      <ul className="divide-y border-t">
        {posts.map(p => (
          <li key={p.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
            <span className="min-w-0 break-words text-foreground">
              <span className="font-mono font-semibold">{p.post_code}</span> {p.post_name}
              <span className="text-muted-foreground"> · {p.shift_filter} · {formatDaysActive(p.days_active)}</span>
            </span>
            {!readOnly && (
              <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={busy} aria-label={`Reactivate ${p.post_code}`} onClick={() => onReactivate(p.id)}>
                Reactivate
              </Button>
            )}
          </li>
        ))}
      </ul>
    </details>
  )
}
