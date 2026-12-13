// The filter row above a list: search (committed after a short pause), an optional detachment picker and any extra controls. All values live in the
// URL and are written by the page (through useUrlParams); this only draws them.
'use client'

import type { MutableRefObject, ReactNode } from 'react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { Input } from '@/components/ui/input'
import { useUrlDraft } from '@/lib/use-url-draft'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export const SELECT_CLASS = cn(TAP_SELECT_MD, 'rounded-md border border-input bg-transparent px-2 text-base md:text-sm')

export function FilterRow({ searchValue, searchPlaceholder, onSearchCommit, searchResetRef, detachmentId, onDetachmentCommit, children }: {
  searchValue: string
  searchPlaceholder: string
  onSearchCommit: (value: string) => void
  /** Filled with a function that drops the search draft and its pending commit; the page calls it when a chip clears the search (#2630). */
  searchResetRef?: MutableRefObject<(() => void) | null>
  /** Omit both to leave the detachment picker out (a page whose extra controls already carry one). */
  detachmentId?: string | null
  onDetachmentCommit?: (id: string | null) => void
  /** Extra controls (selects, dates). */
  children?: ReactNode
}) {
  const { draft, setDraft, commit, markCommitted } = useUrlDraft(searchValue, onSearchCommit, { debounceMs: 300 })
  if (searchResetRef) searchResetRef.current = () => { markCommitted(''); setDraft('') }
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
      <Input
        type="search"
        value={draft}
        placeholder={searchPlaceholder}
        aria-label={searchPlaceholder}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(draft) } }}
        className={cn(TAP_MD, 'w-full sm:w-64 [&::-webkit-search-cancel-button]:appearance-none')}
      />
      {onDetachmentCommit && (
        <DetachmentPicker
          key={detachmentId ?? 'empty'}
          name="detachment_filter"
          defaultValue={detachmentId ?? ''}
          placeholder="Detachment"
          onChange={(d) => onDetachmentCommit(d?.id ?? null)}
        />
      )}
      {children}
    </div>
  )
}
