'use client'

import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { Search } from 'lucide-react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Input } from '@/components/ui/input'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// Token-driven shadcn controls so the filter bar is readable in BOTH light and
// dark mode (native <select>/<input> inherit a global form text color that goes
// invisible on dark surfaces). 'all' is the sentinel for "no filter" — Radix
// Select items can't have an empty value.
const SOURCES: [string, string][] = [
  ['all', 'All sources'],
  ['admin', 'Admin'],
  ['personal', 'My items'],
  ['supervisor', 'Supervisor'],
]
const SEVERITIES: [string, string][] = [
  ['all', 'All severities'],
  ['critical', 'Critical'],
  ['high', 'High'],
  ['medium', 'Medium'],
  ['low', 'Low'],
]
const READ_STATES: [string, string][] = [
  ['all', 'All'],
  ['unread', 'Unread'],
  ['read', 'Read'],
]

export default function InboxFilters({
  tab,
  severity,
  read,
  topic,
  source,
  q,
  topicOptions,
}: {
  tab: 'action' | 'all' | 'archived'
  severity?: string
  read?: string
  topic?: string
  source?: string
  q?: string
  topicOptions: string[]
}) {
  const router = useRouter()
  const pathname = usePathname()
  const sp = useSearchParams()
  const [search, setSearch] = useState(q ?? '')

  function pushWith(key: string, value: string | null) {
    const params = new URLSearchParams(sp?.toString() ?? '')
    if (value && value !== 'all') params.set(key, value)
    else params.delete(key)
    params.delete('page') // any filter change returns to page 1
    const qs = params.toString()
    router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
  }

  function submitSearch(e: React.FormEvent) {
    e.preventDefault()
    pushWith('q', search.trim() || null)
  }

  function clearAll() {
    const params = new URLSearchParams()
    if (tab !== 'all') params.set('tab', tab)
    setSearch('')
    const qs = params.toString()
    router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
  }

  const hasFilters = Boolean(severity || read || topic || source || q)
  const triggerCls = `${TAP_MD} h-9 text-xs font-medium`

  return (
    <div className="flex flex-wrap gap-2 items-center mb-4">
      <Select value={source ?? 'all'} onValueChange={(v) => pushWith('source', v)}>
        <SelectTrigger className={`${triggerCls} w-[140px]`} aria-label="Filter by source"><SelectValue /></SelectTrigger>
        <SelectContent>{SOURCES.map(([v, l]) => <SelectItem key={v} value={v} className="text-xs">{l}</SelectItem>)}</SelectContent>
      </Select>

      <Select value={severity ?? 'all'} onValueChange={(v) => pushWith('severity', v)}>
        <SelectTrigger className={`${triggerCls} w-[150px]`} aria-label="Filter by severity">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {SEVERITIES.map(([v, label]) => (
            <SelectItem key={v} value={v} className="text-xs">{label}</SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select value={read ?? 'all'} onValueChange={(v) => pushWith('read', v)}>
        <SelectTrigger className={`${triggerCls} w-[120px]`} aria-label="Filter by read status">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {READ_STATES.map(([v, label]) => (
            <SelectItem key={v} value={v} className="text-xs">{label}</SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select value={topic ?? 'all'} onValueChange={(v) => pushWith('topic', v)}>
        <SelectTrigger className={`${triggerCls} w-[180px]`} aria-label="Filter by topic">
          <SelectValue placeholder="All topics" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="all" className="text-xs">All topics</SelectItem>
          {topicOptions.map((t) => (
            <SelectItem key={t} value={t} className="text-xs">{t}</SelectItem>
          ))}
        </SelectContent>
      </Select>

      <form onSubmit={submitSearch} className="relative flex items-center">
        <Search className="absolute left-2.5 h-3.5 w-3.5 text-muted-foreground pointer-events-none" aria-hidden />
        <Input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search…"
          aria-label="Search notifications"
          className={cn(TAP_MD, 'h-9 w-[180px] pl-8 text-xs')}
        />
      </form>

      <button
        type="button"
        onClick={() => pushWith('q', search.trim() || null)}
        className={cn(TAP_MD, 'h-9 rounded-md bg-foreground text-background px-3 text-xs font-semibold hover:opacity-90')}
      >
        Apply
      </button>

      {hasFilters && (
        <button
          type="button"
          onClick={clearAll}
          className={cn(TAP_MD, 'text-xs text-muted-foreground hover:text-foreground underline')}
        >
          Clear filters
        </button>
      )}
    </div>
  )
}
