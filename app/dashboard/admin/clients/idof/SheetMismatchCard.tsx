// app/dashboard/admin/clients/idof/SheetMismatchCard.tsx
//
// "Sheet ≠ app" KPI card: how many differences the daily master sheet check has open (job specs + status on the Tools page, headcount +
// the sheet's own arithmetic on the Sheet vs IDOF tab). Reads the saved check only. Own async component so the ledger header can mount it in
// a <Suspense>; degrades to a "—" card, never throws (the PostsMismatchCard precedent).
import type { ReactNode } from 'react'
import Link from 'next/link'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Skeleton } from '@/components/ui/skeleton'
import { createClient } from '@/lib/supabase/server'
import { countOpenDifferences, loadLastChecks } from '@/lib/master-sheet/read'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { Card } from './Card'

export const SHEET_TOOLS_HREF = '/dashboard/admin/clients/detachments/maintenance/master-sheet?tab=differences'
export const SHEET_IDOF_HREF = '/dashboard/admin/clients/idof/sheet-vs-idof'

export async function SheetMismatchCard() {
  let counts: { tools: number; idof: number } | null = null
  let hint: ReactNode = ''
  try {
    const sb = await createClient()
    counts = await countOpenDifferences(sb)
    const { latest, lastOk } = await loadLastChecks(sb)
    hint = latest?.check_outcome === 'failed' ? 'Last check failed' : lastOk ? <>Last check <PhtDate instant={lastOk.started_at} /></> : 'No check yet'
  } catch (err) {
    console.error('[SheetMismatchCard] failed to load sheet differences', err)
    counts = null
  }
  const total = counts ? counts.tools + counts.idof : null
  const link = cn(TAP_MD, 'inline-flex items-center underline')
  return (
    <Card
      title="Sheet ≠ app"
      value={total === null ? '—' : total.toLocaleString()}
      severity={total !== null && total > 0 ? 'warn' : 'ok'}
      hint={
        <span className="flex flex-wrap gap-x-3 text-xs">
          {hint && <span>{hint}</span>}
          <Link href={SHEET_TOOLS_HREF} className={link}>Specs{counts ? ` (${counts.tools})` : ''} →</Link>
          <Link href={SHEET_IDOF_HREF} className={link}>Headcount{counts ? ` (${counts.idof})` : ''} →</Link>
        </span>
      }
    />
  )
}

export function SheetMismatchCardSkeleton() {
  return (
    <div className="rounded-xl border bg-white p-4 flex flex-col gap-1">
      <Skeleton className="h-3 w-20" />
      <Skeleton className="h-7 w-10" />
      <Skeleton className="h-3 w-12" />
    </div>
  )
}

export default SheetMismatchCard
