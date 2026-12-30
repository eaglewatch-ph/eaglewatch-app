'use client'
// app/dashboard/admin/training/RetroLockPreviewPanel.tsx
//
// The "Preview who locks" dry-run roster on the Compliance lens. Split out of
// RetroEnforcementSettingsCard (mirroring how RetroExemptionsPanel already
// is) because it grew a filter band of its own.
//
// This list is the evidence an admin checks BEFORE flipping retro enforcement
// to hard — i.e. before restricting real guards out of everything but their
// duty surfaces. It used to be a flat <ul> in a 240px scroll box with no
// search, no sort, and no export, which is fine at today's size (0 curricula
// are enforced, so the roster is empty) and unusable the moment the default
// onboarding curriculum is enforced across the active workforce.
//
// Everything here is client-side over props — the rows are already in the
// page payload, so filtering is instant and nothing round-trips.
import { useMemo, useState } from 'react'
import Link from 'next/link'
import { ChevronDown, Info, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import { PhtDate } from '@/components/datetime/PhtDate'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import {
  RETRO_LOCK_SORTS, EMPTY_RETRO_LOCK_FILTERS, filterLockRoster, sortLockRoster,
  lockRosterCurricula, type RetroLockSortKey, type RetroLockRow,
} from '@/lib/training/retro-lock-roster'
import { cn } from '@/lib/utils'
import { useToday } from '@/lib/datetime/today-context'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

const REASON_LABEL: Record<string, string> = {
  incomplete: 'Never completed',
  overdue: 'Refresher overdue',
}

// Flat CSV columns — plain string field keys (csv-export coerces undefined → '').
const ROSTER_CSV_COLUMNS: ColumnDef<RetroLockRow>[] = [
  { label: 'Guard', field: 'fullName' },
  { label: 'Guard code', field: 'guardCode' },
  { label: 'Detachment', field: 'detachmentName' },
  { label: 'Curriculum', field: 'curriculumName' },
  { label: 'Reason', field: 'reason' },
  { label: 'Grace ends', field: 'graceEndsAt' },
]

export function RetroLockPreviewPanel({ lockedGuards, lockedTotal }: {
  lockedGuards: RetroLockRow[]
  /** TRUE total from the impact counts. The server caps the named roster, so
   *  this can exceed lockedGuards.length — the gap is surfaced below rather
   *  than silently swallowed. */
  lockedTotal: number
}) {
  const today = useToday() // server-computed PHT day for the export filename
  const [open, setOpen] = useState(false)
  const [filters, setFilters] = useState(EMPTY_RETRO_LOCK_FILTERS)
  const [sortKey, setSortKey] = useState<RetroLockSortKey>('graceEndsAt')

  // Options come from the FULL roster so picking one never empties its own
  // dropdown (same rule as the Refreshers lens's Track filter).
  const curricula = useMemo(() => lockRosterCurricula(lockedGuards), [lockedGuards])
  const visible = useMemo(
    () => sortLockRoster(filterLockRoster(lockedGuards, filters), sortKey),
    [lockedGuards, filters, sortKey],
  )

  if (lockedGuards.length === 0) return null

  const truncated = lockedTotal > lockedGuards.length
  const filtering = filters.q.trim() !== '' || !!filters.curriculumName || !!filters.reason

  return (
    <div>
      <Button
        type="button"
        variant="link"
        size="sm"
        onClick={() => setOpen((s) => !s)}
        aria-expanded={open}
        className={cn('h-auto gap-1 px-0 text-xs text-link has-[>svg]:px-0', TAP_MD)}
      >
        <ChevronDown className={`h-3.5 w-3.5 transition ${open ? 'rotate-180' : ''}`} aria-hidden />
        Preview who locks ({lockedGuards.length}{truncated ? ` of ${lockedTotal}` : ''})
      </Button>

      {open && (
        <div className="mt-2 space-y-2">
          {/* The server caps the named roster to keep the page payload sane.
              Saying so is the whole point — an admin sizing up a lock decision
              must not read a truncated list as the complete one. */}
          {truncated && (
            <div className="flex items-start gap-2 rounded-lg bg-warning-bg p-2.5 text-xs text-warning-fg">
              <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <span>
                The list and its CSV hold the first <strong>{lockedGuards.length}</strong> of <strong>{lockedTotal}</strong> guards
                who would lock.
              </span>
            </div>
          )}

          {/* Filter band */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <input
                type="search"
                value={filters.q}
                onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
                placeholder="Search guard, code or detachment…"
                aria-label="Search the lock preview"
                className={cn('h-8 w-60 max-w-full rounded-md border border-input bg-background pl-7 pr-2 text-base md:text-xs', TAP_MD)}
              />
            </div>

            {/* Hidden while one curriculum is enforced — no choice, no control. */}
            {curricula.length > 1 && (
              <label className="flex min-w-0 max-w-full flex-col gap-1 text-xs text-muted-foreground md:flex-row md:items-center md:gap-1.5">
                Curriculum
                <select
                  value={filters.curriculumName ?? ''}
                  onChange={(e) => setFilters((f) => ({ ...f, curriculumName: e.target.value || null }))}
                  className={cn('min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-base text-foreground md:text-xs', TAP_SELECT_MD, 'md:h-8')}
                >
                  <option value="">All curricula</option>
                  {curricula.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
            )}

            <label className="flex min-w-0 max-w-full flex-col gap-1 text-xs text-muted-foreground md:flex-row md:items-center md:gap-1.5">
              Reason
              <select
                value={filters.reason ?? ''}
                onChange={(e) => setFilters((f) => ({ ...f, reason: (e.target.value || null) as 'incomplete' | 'overdue' | null }))}
                className={cn('min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-base text-foreground md:text-xs', TAP_SELECT_MD, 'md:h-8')}
              >
                <option value="">Any reason</option>
                <option value="incomplete">Never completed</option>
                <option value="overdue">Refresher overdue</option>
              </select>
            </label>

            <label className="flex min-w-0 max-w-full flex-col gap-1 text-xs text-muted-foreground md:flex-row md:items-center md:gap-1.5">
              Sort
              <select
                value={sortKey}
                onChange={(e) => setSortKey(e.target.value as RetroLockSortKey)}
                className={cn('min-w-0 max-w-full rounded-md border border-input bg-background px-2 text-base text-foreground md:text-xs', TAP_SELECT_MD, 'md:h-8')}
              >
                {RETRO_LOCK_SORTS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
            </label>

            <ListExportMenu<RetroLockRow>
              label="Lock preview"
              csv={{
                filename: `retro-lock-preview-${today}.csv`,
                columns: ROSTER_CSV_COLUMNS,
                // The FILTERED, SORTED set — the file matches what's on screen.
                rows: visible,
              }}
            />
          </div>

          <p className="text-xs text-muted-foreground" role="status">
            {filtering
              ? <>Showing <strong>{visible.length}</strong> of {lockedGuards.length} · </>
              : <><strong>{visible.length}</strong> guard{visible.length === 1 ? '' : 's'} · </>}
            soonest grace expiry first unless you change the sort
            {filtering && (
              <button
                type="button"
                onClick={() => setFilters(EMPTY_RETRO_LOCK_FILTERS)}
                className={cn('ml-2 font-medium text-link hover:underline', TAP_MD)}
              >
                Clear filters
              </button>
            )}
          </p>

          {visible.length === 0 ? (
            <p className="rounded-lg border bg-muted px-3 py-6 text-center text-xs text-muted-foreground">
              No guards match these filters.
            </p>
          ) : (
            <ul className="max-h-96 overflow-auto rounded-lg border divide-y text-xs">
              {visible.map((gd) => (
                <li key={gd.employeeId} className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 px-3 py-1.5">
                  <span className="min-w-0 break-words font-medium">
                    {/* Every other roster in the app links the guard — the point
                        of a named dry-run is to go look at one. */}
                    <Link
                      href={`/dashboard/admin/human-resources/employees/${gd.employeeId}`}
                      className={cn('text-link hover:underline', TAP_MD, 'inline-flex items-center md:inline')}
                    >
                      {gd.fullName}
                    </Link>
                    {gd.guardCode ? <span className="font-mono text-muted-foreground"> · {gd.guardCode}</span> : ''}
                  </span>
                  <span className="min-w-0 break-words text-muted-foreground">
                    {gd.curriculumName}
                    {gd.reason ? ` · ${REASON_LABEL[gd.reason] ?? gd.reason}` : ''}
                    {gd.detachmentName ? ` · ${gd.detachmentName}` : ''}
                    {/* graceEndsAt was loaded and thrown away by the old list,
                        which left the most actionable field invisible. */}
                    {gd.graceEndsAt && (
                      <span className="ml-1 rounded bg-warning-bg px-1 py-0.5 text-xs font-medium text-warning-fg">
                        grace ends <PhtDate instant={gd.graceEndsAt} />
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
