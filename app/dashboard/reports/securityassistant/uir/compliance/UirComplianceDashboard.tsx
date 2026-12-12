'use client'

import { useMemo, useState } from 'react'
import type { UirSectionKey } from '@/lib/uir/sections'
import { DUTY_DAY_RULE_TEXT } from '@/lib/uir/duty-day-note'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import SaFilterSelect from '@/components/reports/SaFilterSelect'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { PhtDate } from '@/components/datetime/PhtDate'
import { CoveringViewOnlyBadge } from '../CoveringViewOnlyBadge'

type ComplianceRow = {
  guard_id: string
  full_name: string | null
  guard_code: string | null
  store_id: string
  store_name: string | null
  detachment_id: string | null
  detachment_name: string | null
  report_date: string
  uir_count: number
  /** A covered site (the viewer reads it only through a coverage window on this day): labelled, never the viewer's own. Server-computed. */
  view_only?: boolean
}

interface Props {
  rows: ComplianceRow[]
  stores: { id: string; name: string }[]
  isAdmin: boolean
  defaultDate: string
  sas: { id: string; name: string; storeIds: string[]; detachmentIds: string[] }[]
  storeToSaName: Record<string, string>
  detachmentToSaName: Record<string, string>
  /** Server-computed (uirCoachingAudience): show a "Coaching →" link per row. Defaults false so an unthreaded caller fails closed. */
  showCoaching?: boolean
  /** Server-computed waiting-AI-suggestion info (reviewers only). null/absent = show nothing; unavailable = one muted line. */
  aiReview?: { guardIds: string[]; uirCount: number } | { unavailable: true } | null
  /** The section's own queue route (UirSectionDef.basePath), for the page-top shortcut. */
  basePath: string
  /** The section the board belongs to: the guard-history link opens its calendar in the same section (default McDonald's). */
  sectionKey?: UirSectionKey
  /** No client of the section requires UIRs: this text replaces the board (the date picker stays). */
  notRequiredNote?: string | null
  /** The picked day is before the section's switch-on day: a one-line explanation above the board. */
  beforeSinceNote?: string | null
}

function complianceStatus(uir_count: number) {
  if (uir_count >= 2) return 'compliant'
  if (uir_count === 1) return 'shortfall'
  return 'no_uir'
}

export default function UirComplianceDashboard({ rows, stores, isAdmin, defaultDate, sas, storeToSaName, detachmentToSaName, showCoaching = false, aiReview = null, basePath, sectionKey = 'mcdonalds', notRequiredNote = null, beforeSinceNote = null }: Props) {
  const router = useRouter()
  const [saFilter, setSaFilter] = useState('')
  const [storeFilter, setStoreFilter] = useState('')
  const [guardSearch, setGuardSearch] = useState('')
  const [aiFirst, setAiFirst] = useState(false)

  const unavailable = aiReview !== null && 'unavailable' in aiReview
  const markedGuards = useMemo(
    () => new Set(aiReview !== null && 'guardIds' in aiReview ? aiReview.guardIds : []),
    [aiReview],
  )
  const uirWaiting = aiReview !== null && 'uirCount' in aiReview ? aiReview.uirCount : 0

  const filtered = useMemo(() => {
    const q = guardSearch.trim().toLowerCase()
    const sa = saFilter ? sas.find(s => s.id === saFilter) : null
    const saStoreSet = sa ? new Set(sa.storeIds) : null
    const saDetSet = sa ? new Set(sa.detachmentIds) : null
    return rows.filter((r) => {
      if (sa) {
        // Match by EITHER store or detachment — catches detachment-anchored
        // shortfalls for a store the SA isn't directly assigned.
        const matches = (r.store_id && saStoreSet?.has(r.store_id))
          || (r.detachment_id && saDetSet?.has(r.detachment_id))
        if (!matches) return false
      }
      if (storeFilter && r.store_id !== storeFilter) return false
      if (q && !(r.full_name ?? '').toLowerCase().includes(q) && !(r.guard_code ?? '').toLowerCase().includes(q)) return false
      return true
    })
  }, [rows, saFilter, storeFilter, guardSearch, sas])

  // "AI review first": a stable partition (marked rows first, each group keeps today's order).
  const shown = useMemo(
    () => aiFirst && markedGuards.size > 0
      ? [...filtered.filter((r) => markedGuards.has(r.guard_id)), ...filtered.filter((r) => !markedGuards.has(r.guard_id))]
      : filtered,
    [filtered, aiFirst, markedGuards],
  )

  const hasFilters = saFilter || storeFilter || guardSearch

  function clearFilters() {
    setSaFilter('')
    setStoreFilter('')
    setGuardSearch('')
  }

  // Covered-site (view_only) rows are listed below but are never the viewer's own compliance numbers (R1-F2).
  const counted = filtered.filter((r) => !r.view_only)
  const totalOnDuty = counted.length
  const compliantCount = counted.filter((r) => r.uir_count >= 2).length
  const shortfallCount = counted.filter((r) => r.uir_count === 1).length
  const noUirCount = counted.filter((r) => r.uir_count === 0).length

  const tallies = [
    { label: 'Total Guards On Duty', value: totalOnDuty, color: 'text-gray-900' },
    { label: 'Compliant', value: compliantCount, color: 'text-green-600' },
    { label: '1 of 2', value: shortfallCount, color: 'text-amber-600' },
    { label: 'No UIR', value: noUirCount, color: 'text-red-600' },
  ]

  const datePicker = (
    <div className="flex flex-col gap-1">
      <Label className="text-xs text-gray-500">Date</Label>
      <input
        type="date"
        defaultValue={defaultDate}
        // Under THIS section's route, never the McDonald's one.
        onChange={(e) => router.push(`${basePath}/compliance?date=${e.target.value}`)}
        className={`text-base md:text-sm border border-gray-300 rounded-md px-2 py-1.5 h-9 ${TAP_ALWAYS}`}
      />
    </div>
  )
  // Filed UIRs (and their pending AI suggestions) exist whether or not the client requires them, so these notices show in both branches.
  const aiNotices = (
    <>
      {unavailable && (
        <p className="text-xs text-gray-500">AI review markers couldn&apos;t be loaded.</p>
      )}
      {uirWaiting > 0 && (
        <p className="text-sm text-gray-700">
          {uirWaiting} {uirWaiting === 1 ? 'UIR' : 'UIRs'} from <PhtDate ymd={defaultDate} />{' '}
          {uirWaiting === 1 ? 'has' : 'have'} AI suggestions waiting{' '}
          <Link
            href={`${basePath}?ai=1`}
            className={`text-blue-600 hover:text-blue-700 font-medium inline-flex items-center md:inline ${TAP_MD}`}
          >
            → Review all AI suggestions
          </Link>
        </p>
      )}
    </>
  )
  if (notRequiredNote) {
    return (
      <>
        <div className="flex flex-wrap items-end gap-2">{datePicker}</div>
        <p className="text-sm text-gray-600">{notRequiredNote}</p>
        {aiNotices}
      </>
    )
  }

  return (
    <>
      {beforeSinceNote && <p className="text-sm text-gray-600">{beforeSinceNote}</p>}
      {aiNotices}

      {/* Tally cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {tallies.map((t) => (
          <Card key={t.label}>
            <CardContent className="p-4">
              <p className="text-xs text-gray-500">{t.label}</p>
              <p className={`text-3xl font-bold mt-1 ${t.color}`}>{t.value}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Filter bar */}
      <div className="flex flex-wrap items-end gap-2">
        {/* Date filter — triggers server re-fetch via URL param */}
        {datePicker}

        {/* SA filter */}
        {sas.length > 0 && (
          <SaFilterSelect
            value={saFilter}
            onChange={setSaFilter}
            options={sas.map(s => ({ id: s.id, name: s.name }))}
            placeholder="All SAs"
            emptyText="No matching SA."
            ariaLabel="Filter by Security Assistant"
          />
        )}

        {/* Store filter */}
        {(isAdmin || stores.length > 1) && (
          <Select
            value={storeFilter || '__all__'}
            onValueChange={(v) => setStoreFilter(v === '__all__' ? '' : v)}
          >
            <SelectTrigger className={`w-48 text-sm ${TAP_ALWAYS}`}>
              <SelectValue placeholder="All stores" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">All stores</SelectItem>
              {stores.map((s) => (
                <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        {/* Guard search */}
        <Input
          type="text"
          placeholder="Search guard…"
          value={guardSearch}
          onChange={(e) => setGuardSearch(e.target.value)}
          className={`text-base md:text-sm min-w-48 flex-1 ${TAP_ALWAYS}`}
        />

        {/* Sort marked guard-days first (only when something is marked) */}
        {markedGuards.size > 0 && (
          <Button
            variant="outline"
            size="sm"
            aria-pressed={aiFirst}
            onClick={() => setAiFirst((v) => !v)}
            className={`self-end ${TAP_ALWAYS}`}
          >
            AI review first
          </Button>
        )}

        {/* Clear filters */}
        {hasFilters && (
          <Button variant="ghost" size="sm" onClick={clearFilters} className={`self-end ${TAP_ALWAYS}`}>
            Clear filters
          </Button>
        )}
      </div>

      {/* The counting rule, in the same words as the "No UIR" card's drill-down on the queue page. */}
      <p className="text-[11px] text-gray-500">{DUTY_DAY_RULE_TEXT}</p>

      {/* Compliance table */}
      <div className="bg-white border border-gray-200 rounded-xl overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow className="bg-gray-50 text-xs text-gray-600">
              <TableHead className="font-medium">#</TableHead>
              <TableHead className="font-medium">Guard</TableHead>
              <TableHead className="font-medium">Guard Code</TableHead>
              <TableHead className="font-medium">Detachment</TableHead>
              <TableHead className="font-medium">SA in Charge</TableHead>
              <TableHead className="font-medium">UIRs counted</TableHead>
              <TableHead className="font-medium">Status</TableHead>
              <TableHead className="font-medium">View</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.length === 0 ? (
              <TableRow>
                <TableCell colSpan={8} className="px-4 py-10 text-center text-sm text-gray-400">
                  No compliance data for this date.
                </TableCell>
              </TableRow>
            ) : (
              shown.map((r, i) => {
                const status = complianceStatus(r.uir_count)
                return (
                  <TableRow key={`${r.guard_id}-${r.store_id}-${r.report_date}`} className="hover:bg-gray-50">
                    <TableCell className="text-gray-400 text-xs">{i + 1}</TableCell>
                    <TableCell>
                      <p className="font-medium text-gray-900 text-sm">{r.full_name ?? '—'}{r.view_only && <CoveringViewOnlyBadge />}</p>
                    </TableCell>
                    <TableCell className="text-gray-600 text-xs">{r.guard_code ?? '—'}</TableCell>
                    <TableCell className="text-gray-600 text-xs">{r.detachment_name ?? r.store_name ?? '—'}</TableCell>
                    <TableCell className="text-gray-600 text-xs">{(r.detachment_id ? detachmentToSaName[r.detachment_id] : undefined) ?? storeToSaName[r.store_id] ?? '—'}</TableCell>
                    <TableCell className="text-gray-700 text-sm">{r.uir_count} of 2</TableCell>
                    <TableCell>
                      {status === 'compliant' && (
                        <Badge className="bg-green-100 text-green-800 border-0">Compliant</Badge>
                      )}
                      {status === 'shortfall' && (
                        <Badge className="bg-amber-100 text-amber-800 border-0">1 of 2</Badge>
                      )}
                      {status === 'no_uir' && (
                        <Badge className="bg-red-100 text-red-800 border-0">No UIR</Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      {/* There is no coarser target to fall back to: `<TableRow>` here
                          carries only `hover:bg-gray-50`, no handler and no `href`, and
                          the table has no card view at any width — so this link IS the
                          only way into a guard's history and a phone really does tap it.
                          `TAP_MD` rather than the page's `TAP_ALWAYS` so the floor is a
                          touch-width affordance and the roll-up keeps its density with a
                          pointer. A bare inline anchor ignores min-height outright
                          (measured 14.13px with the constant and no box, #1023), so it
                          takes `inline-flex items-center` to get one and `md:inline` to
                          hand the original box back: 14.13 → 44px at 390, 42.22x14.13 at
                          1024 either way. `e2e/tap-targets/density-exemption-probe.mjs`. */}
                      <Link
                        href={`/dashboard/reports/securityassistant/uir/guards/${r.guard_id}/history?section=${sectionKey}`}
                        className={`text-xs text-blue-600 hover:text-blue-700 font-medium inline-flex items-center md:inline ${TAP_MD}`}
                      >
                        View →
                      </Link>
                      {showCoaching && (
                        <Link
                          href={`/dashboard/reports/securityassistant/uir/guards/${r.guard_id}/history#ai-coaching`}
                          className={`ml-3 text-xs text-blue-600 hover:text-blue-700 font-medium inline-flex items-center md:inline ${TAP_MD}`}
                        >
                          Coaching →{' '}<span className="sr-only">for {r.full_name ?? r.guard_code ?? 'Guard'}</span>
                        </Link>
                      )}
                      {markedGuards.has(r.guard_id) && (
                        <Link
                          href={`/dashboard/reports/securityassistant/uir/guards/${r.guard_id}/day/${r.report_date}`}
                          className={`ml-3 text-xs text-blue-600 hover:text-blue-700 font-medium inline-flex items-center md:inline ${TAP_MD}`}
                        >
                          AI review →{' '}<span className="sr-only">for {r.full_name ?? r.guard_code ?? 'Guard'} on <PhtDate ymd={r.report_date} /></span>
                        </Link>
                      )}
                    </TableCell>
                  </TableRow>
                )
              })
            )}
          </TableBody>
        </Table>
      </div>
    </>
  )
}
