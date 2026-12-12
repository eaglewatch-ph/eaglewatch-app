'use client'
import { useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'

export function SummaryCard({ lines, markdown }: { lines: string[]; markdown: string }) {
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  async function copy() {
    try { await navigator.clipboard.writeText(markdown); setCopied(true); flashTimer.after(() => setCopied(false), 2000) } catch { /* clipboard unavailable */ }
  }
  return (
    <Card>
      <CardContent className="grid grid-cols-1 gap-2 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-gray-700">Summary for this view</h3>
          <button type="button" onClick={copy} className={cn(TAP_MD, 'rounded-md border px-3 text-xs font-medium')} aria-live="polite">{copied ? 'Copied' : 'Copy summary'}</button>
        </div>
        <ul className="grid max-w-[95ch] grid-cols-1 list-disc gap-1 pl-5 text-[13px] text-gray-700">{lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
      </CardContent>
    </Card>
  )
}
