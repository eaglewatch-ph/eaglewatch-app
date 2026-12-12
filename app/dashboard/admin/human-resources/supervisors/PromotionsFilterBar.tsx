'use client'
import { useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function PromotionsFilterBar() {
  const sp = useSearchParams()
  const { writeParams } = useUrlParams()
  const [q, setQ] = useState(sp.get('q') ?? '')
  const from = sp.get('from') ?? ''
  const to = sp.get('to') ?? ''

  function push(updates: Record<string, string | null>) {
    writeParams((params) => {
      params.set('view', 'promotions')
      for (const [k, v] of Object.entries(updates)) {
        if (v) params.set(k, v); else params.delete(k)
      }
      params.delete('page') // any filter change resets to page 1
    }, { push: true })
  }

  const first = useRef(true)
  useEffect(() => {
    if (first.current) { first.current = false; return }
    const t = setTimeout(() => push({ q: q.trim() || null }), 400)
    return () => clearTimeout(t)
  }, [q]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="flex flex-wrap items-end gap-3 mb-3">
      <div className="flex flex-col gap-1">
        <Label htmlFor="filter-from" className="text-xs text-gray-500">From</Label>
        <Input
          id="filter-from"
          type="date"
          defaultValue={from}
          onChange={(e) => push({ from: e.target.value || null })}
          className={cn(TAP_MD, 'text-sm text-gray-900')}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="filter-to" className="text-xs text-gray-500">To</Label>
        <Input
          id="filter-to"
          type="date"
          defaultValue={to}
          onChange={(e) => push({ to: e.target.value || null })}
          className={cn(TAP_MD, 'text-sm text-gray-900')}
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="filter-search" className="text-xs text-gray-500">Search</Label>
        <Input
          id="filter-search"
          type="text"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="person, guard code, or detachment"
          className={cn(TAP_MD, 'text-sm w-64 text-gray-900')}
        />
      </div>
      {(from || to || q) && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => { setQ(''); push({ from: null, to: null, q: null }) }}
          className={TAP_MD}
        >
          Clear
        </Button>
      )}
    </div>
  )
}
