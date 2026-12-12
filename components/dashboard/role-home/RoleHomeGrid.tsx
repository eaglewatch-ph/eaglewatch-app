// components/dashboard/role-home/RoleHomeGrid.tsx
import { Suspense } from 'react'
import { CardErrorBoundary } from '@/components/dashboard/CardErrorBoundary'
import { cardsForRole } from '@/lib/dashboard/role-home/resolve'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'
import { CardSkeleton } from './CardSkeleton'

export function RoleHomeGrid({ ctx }: { ctx: RoleHomeContext }) {
  const cards = cardsForRole(ctx.role)
  if (cards.length === 0) return null
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      {cards.map(({ key, title, span, Component }) => (
        <div key={key} className={span === 2 ? 'sm:col-span-2' : undefined}>
          <CardErrorBoundary cardKey={key} title={title}>
            <Suspense fallback={<CardSkeleton />}>
              <Component ctx={ctx} />
            </Suspense>
          </CardErrorBoundary>
        </div>
      ))}
    </div>
  )
}
