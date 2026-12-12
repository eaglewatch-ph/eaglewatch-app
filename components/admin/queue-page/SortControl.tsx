'use client'

// Card-view sort dropdown. Table view sorts via column headers; in card view
// those headers are gone, so the shell renders this instead. Options are the
// sortable columns; selecting one cycles/sets the direction via onSortCommit
// (the same URL-driven dispatch the headers use).
import { ArrowUpDown, ChevronDown, ChevronUp, Loader2 } from 'lucide-react'
import { TAP_MD } from '@/lib/ui/tap-target'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

export type SortOption = { key: string; label: string }

// Tiny direction chevron — same lucide glyph family as the table-header
// SortIndicator so the card-view control reads identically.
function DirChevron({ dir }: { dir: 'asc' | 'desc' }) {
  const Icon = dir === 'asc' ? ChevronUp : ChevronDown
  return <Icon aria-hidden="true" className="w-3.5 h-3.5 text-blue-600" />
}

export default function SortControl({
  options,
  sort,
  onSortCommit,
  busy = false,
}: {
  options: SortOption[]
  sort?: { key: string; dir: 'asc' | 'desc' } | null
  onSortCommit: (key: string | null, dir: 'asc' | 'desc' | null) => void
  /** When true, the trigger shows a spinner — the sort nav is in flight. */
  busy?: boolean
}) {
  if (options.length === 0) return null
  const active = sort ? options.find((o) => o.key === sort.key) : undefined

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Sort cards"
          aria-busy={busy}
          // TAP_MD, not a "desktop-only" opt-out: QueuePageShell does wrap this
          // in `hidden md:contents`, but the OTHER call site (the Discipline
          // Cases explorer) renders it unwrapped at every width, so the `md:`
          // half is inert in one place and load-bearing in the other.
          className={`inline-flex items-center gap-1 rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 cursor-pointer ${TAP_MD}`}
        >
          {busy ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600" />
          ) : (
            <ArrowUpDown className="w-3.5 h-3.5" />
          )}
          {active ? (
            <span className="inline-flex items-center gap-0.5">
              {active.label}
              <DirChevron dir={sort!.dir} />
            </span>
          ) : (
            'Sort'
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuLabel>Sort by</DropdownMenuLabel>
        {options.map((o) => {
          const isActive = sort?.key === o.key
          return (
            <DropdownMenuItem
              key={o.key}
              onClick={() =>
                onSortCommit(
                  o.key,
                  isActive ? (sort!.dir === 'asc' ? 'desc' : 'asc') : 'asc',
                )
              }
              className={isActive ? 'font-semibold' : ''}
            >
              {o.label}
              {isActive && (
                <span className="ml-auto">
                  <DirChevron dir={sort!.dir} />
                </span>
              )}
            </DropdownMenuItem>
          )
        })}
        {sort && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => onSortCommit(null, null)}>
              Clear sort
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
