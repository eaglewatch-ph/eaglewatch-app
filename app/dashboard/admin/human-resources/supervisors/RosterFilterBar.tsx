'use client'

// The filter row of the Supervisors and Security Assistants rosters.

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { ListFilter, Search, X } from 'lucide-react'
import { STATUS_LABELS } from '@/lib/employees'
import { clearUrlDrafts } from '@/lib/url-draft-registry'
import { useUrlDraft } from '@/lib/use-url-draft'
import { subscribeUrlWrites, useUrlParams } from '@/lib/use-url-params'
import type { EmployeeStatus } from '@/types/master-lists'
import SearchableSelect from '@/components/SearchableSelect'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Panel } from '@/components/ui/panel'
import {
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetFooter,
  SheetClose,
} from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

interface RosterFilterBarProps {
  detachments: { id: string; name: string }[]
  initial: { det?: string; code?: string; status?: string; q?: string }
  /**
   * Statuses to omit from the Status dropdown. Opt-in only — omitting this
   * prop shows every EmployeeStatus. The rosters (which already exclude
   * permanent-out statuses from their query) pass EMPLOYEE_INACTIVE_STATUSES
   * here so the dropdown never offers a filter that always returns 0 rows.
   */
  excludeStatuses?: readonly EmployeeStatus[]
}

type FilterKey = 'det' | 'code' | 'status' | 'q'

const LABEL_CLASS = 'mb-1 block text-xs font-medium text-muted-foreground'

export default function RosterFilterBar({ detachments, initial, excludeStatuses = [] }: RosterFilterBarProps) {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const { writeParams } = useUrlParams()

  const [det,    setDet]    = useState(initial.det    ?? '')
  const [status, setStatus] = useState(initial.status ?? '')

  // Each control writes only its own key, so the city, sort and role kind chosen elsewhere on the page survive.
  function write(key: FilterKey, value: string) {
    writeParams((sp) => {
      if (value) sp.set(key, value)
      else sp.delete(key)
      sp.delete('page')
    })
  }

  // Guard code and the name search each debounce their own commit and ignore their own echo coming back down from the URL — see
  // lib/use-url-draft.ts ("eats keystrokes" bug).
  const codeField = useUrlDraft(searchParams.get('code') ?? '', (value) => write('code', value), { debounceMs: 250 })
  const qField = useUrlDraft(searchParams.get('q') ?? '', (value) => write('q', value), { debounceMs: 250 })

  // Sync det/status from the URL on outside changes (Reset link, back button). The two text fields are handled by their own
  // useUrlDraft hooks above, because adopting them blindly is the "eats keystrokes" bug.
  const query = searchParams.toString()
  useEffect(() => {
    const sp = new URLSearchParams(query)
    setDet(sp.get('det') ?? '')
    setStatus(sp.get('status') ?? '')
  }, [query])

  // The selects also follow every write as it is made: clearing a pick whose page has not landed leaves the query as it was, so the
  // effect above stays silent. The text fields must not follow: a search may still be waiting to be written.
  useEffect(() => subscribeUrlWrites((sp) => {
    setDet(sp.get('det') ?? '')
    setStatus(sp.get('status') ?? '')
  }), [])

  // A bare <Link> left a waiting search to be written after it, which brought the old filters back. The href stays for
  // open-in-new-tab: modifier clicks never reach `onNavigate`.
  function reset(e: { preventDefault: () => void }) {
    e.preventDefault()
    clearUrlDrafts()
    writeParams((sp) => {
      for (const key of [...sp.keys()]) sp.delete(key)
    }, { push: true, scroll: true })
  }

  function pickDet(id: string) {
    setDet(id)
    write('det', id)
  }

  function changeStatus(value: string) {
    setStatus(value)
    write('status', value)
  }

  const activeCount = (det ? 1 : 0) + (codeField.draft ? 1 : 0) + (status ? 1 : 0) + (qField.draft ? 1 : 0)
  const hasFilters = activeCount > 0

  // Reusable controls block (rendered both inline on desktop and inside the
  // mobile sheet body). State is hoisted here so both renders share it.
  const controls = (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
      <div>
        <span className={LABEL_CLASS}>Detachment</span>
        {/* Above the roster's sticky header (z-30) only while the list is open: closed, the field must still scroll under the app's top bar. */}
        <SearchableSelect
          className="has-[[role=listbox]]:z-40"
          ariaLabel="Detachment"
          value={det}
          onChange={pickDet}
          options={detachments.map((d) => ({ value: d.id, label: d.name }))}
          placeholder="All detachments"
          emptyText="No matching detachments."
          buttonClassName="border-input bg-background text-foreground md:h-9"
        />
      </div>

      <label className="block">
        <span className={LABEL_CLASS}>Guard code</span>
        <Input
          type="text"
          value={codeField.draft}
          onChange={(e) => codeField.setDraft(e.target.value)}
          placeholder="e.g. 00000"
          className={cn(TAP_MD, 'bg-background text-base md:text-sm')}
        />
      </label>

      <label className="block">
        <span className={LABEL_CLASS}>Status</span>
        <select
          value={status}
          onChange={(e) => changeStatus(e.target.value)}
          className={cn(TAP_SELECT_MD, 'w-full rounded-md border border-input bg-background px-3 text-base md:text-sm')}
        >
          <option value="">All statuses</option>
          {(Object.keys(STATUS_LABELS) as EmployeeStatus[])
            .filter((s) => !excludeStatuses.includes(s))
            .map((s) => (
              <option key={s} value={s}>{STATUS_LABELS[s]}</option>
            ))}
        </select>
      </label>

      <div className="relative">
        <label className="block">
          <span className={LABEL_CLASS}>Search by name</span>
          <span className="relative block">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              type="text"
              value={qField.draft}
              onChange={(e) => qField.setDraft(e.target.value)}
              placeholder="e.g. Juan Dela Cruz"
              className={cn(TAP_MD, 'bg-background pl-9 pr-11 text-base md:text-sm')}
            />
          </span>
        </label>
        {qField.draft && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => qField.setDraft('')}
            className={cn(TAP_ICON_MD, 'absolute bottom-0 right-0 text-muted-foreground')}
            aria-label="Clear name search"
          >
            <X aria-hidden="true" />
          </Button>
        )}
      </div>
    </div>
  )

  return (
    <>
      {/* Desktop ≥ md: inline filter row */}
      <Panel as="div" className="mb-4 hidden md:block">
        {controls}
        {hasFilters && (
          <div className="mt-2 flex justify-end">
            <Button asChild variant="ghost" size="sm" className={TAP_MD}>
              {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
              <Link href={pathname} onNavigate={reset}>Reset filters</Link>
            </Button>
          </div>
        )}
      </Panel>

      {/* Mobile < md: button + sheet */}
      <div className="mb-4 flex items-center gap-2 md:hidden">
        <Sheet>
          <SheetTrigger asChild>
            <Button type="button" variant="outline" className={TAP_MD}>
              <ListFilter aria-hidden="true" />
              Filters
              {activeCount > 0 && (
                <span className="rounded-full bg-primary px-2 py-0.5 text-xs text-primary-foreground">
                  {activeCount}
                </span>
              )}
            </Button>
          </SheetTrigger>
          <SheetContent side="bottom" className="max-h-[85dvh] overflow-y-auto rounded-t-2xl">
            <SheetHeader>
              <SheetTitle>Filter employees</SheetTitle>
            </SheetHeader>
            <div className="px-4">{controls}</div>
            <SheetFooter className="flex-row gap-2">
              {hasFilters && (
                <Button asChild variant="outline" className={cn(TAP_MD, 'flex-1')}>
                  {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
                  <Link href={pathname} onNavigate={reset}>Reset all</Link>
                </Button>
              )}
              <SheetClose asChild>
                <Button type="button" className={cn(TAP_MD, 'flex-1')}>Apply</Button>
              </SheetClose>
            </SheetFooter>
          </SheetContent>
        </Sheet>

        {hasFilters && (
          <span className="text-xs text-muted-foreground">
            {activeCount} filter{activeCount === 1 ? '' : 's'} active
          </span>
        )}
      </div>
    </>
  )
}
