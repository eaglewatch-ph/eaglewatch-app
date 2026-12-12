'use client'

import { useEffect, useState } from 'react'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

/** "Sep 24, 2026, 10:30 AM" in PHT (invariant #5 / lint:tz). */
function nowPht(): string {
  return formatPhtDateTime(new Date(), 'medium')
}

/**
 * Masthead that exists only on paper: report name, the scope the page is
 * showing (period, filters, counts), and when it was printed — so a loose
 * page from a stack is still identifiable. Used by the per-client Dashboards
 * (McDonald's / Planet Sports) and the exam summary. Hidden on screen (`hidden
 * print:block`); pair it with the shared `.print-root` isolation in
 * app/globals.css.
 *
 * The print time is taken on mount and again on `beforeprint`, never during
 * render — a render-time clock would differ between the server pass and the
 * browser (hydration error #418), and a tab left open would print a stale time.
 */
export default function PrintOnlyHeader({
  title,
  meta,
}: {
  title: string
  /** Scope lines, joined with " · ". Falsy entries are skipped. */
  meta: Array<string | null | false | undefined>
}) {
  const [printedAt, setPrintedAt] = useState<string | null>(null)
  useEffect(() => {
    const stamp = () => setPrintedAt(nowPht())
    stamp()
    window.addEventListener('beforeprint', stamp)
    return () => window.removeEventListener('beforeprint', stamp)
  }, [])

  const scope = meta.filter(Boolean).join(' · ')
  return (
    <header className="hidden print:block mb-3 border-b border-black pb-2 text-black">
      <div className="flex items-baseline justify-between gap-4">
        <h1 className="text-[15px] font-bold tracking-wide">{title}</h1>
        <span className="shrink-0 text-[9px] text-gray-600">Eagle Watch Security Services</span>
      </div>
      <div className="mt-0.5 flex items-baseline justify-between gap-4 text-[10px]">
        <span>{scope}</span>
        {printedAt && <span className="shrink-0 text-gray-600">Printed {printedAt}</span>}
      </div>
    </header>
  )
}
