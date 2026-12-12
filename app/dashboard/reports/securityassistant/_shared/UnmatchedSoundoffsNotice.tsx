'use client'

// Shared between the McDonald's and Planet Sports sound-off tabs (each has its
// own DutyMonitorClient). Surfaces two related edge cases the duty grid can't
// show:
//   1. "Unmatched sound-offs" — sound-offs filed today at a detachment the grid
//      doesn't render (terminated, or active-but-no-IDOF). Without this they'd
//      vanish silently.
//   2. A notice NAMING each ACTIVE store hidden only for a missing / zero IDOF,
//      linked to its IDOF tab for admins — a bare count let a newly-opened
//      store stay invisible for two weeks (McDo Moncada, 2026-09).
// Renders nothing when there's nothing to surface.

import { useState } from 'react'
import Link from 'next/link'
import type { UnmatchedSoundoff, UnmatchedReason, HiddenActiveStore } from './soundoff-page-data'
import { TAP_SM } from '@/lib/ui/tap-target'

const TYPE_LABEL: Record<UnmatchedSoundoff['type'], string> = {
  start: 'Time-in',
  end: 'Time-out',
  day_off: 'Day-off',
}

const REASON_BADGE: Record<UnmatchedReason, string> = {
  terminated: 'bg-red-100 text-red-800 border border-red-200',
  no_idof: 'bg-amber-100 text-amber-800 border border-amber-200',
}
const REASON_LABEL: Record<UnmatchedReason, string> = {
  terminated: 'Terminated store',
  no_idof: 'No IDOF encoded',
}
const HIDDEN_REASON_LABEL: Record<HiddenActiveStore['reason'], string> = {
  no_idof: 'no guard order and no saved count',
  idof_zero: 'IDOF nets to zero',
}

function fmtTime(iso: string) {
  return new Date(iso).toLocaleTimeString('en-PH', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Manila',
  })
}

const COLLAPSED_LIMIT = 12

export default function UnmatchedSoundoffsNotice({
  unmatched,
  hiddenActiveNoIdof,
  canOpenDetachments = false,
}: {
  unmatched: UnmatchedSoundoff[]
  hiddenActiveNoIdof: HiddenActiveStore[]
  /** Admins get each store name linked to its IDOF tab; SAs can't open admin pages. */
  canOpenDetachments?: boolean
}) {
  const [expanded, setExpanded] = useState(false)

  if (unmatched.length === 0 && hiddenActiveNoIdof.length === 0) return null
  const hiddenCount = hiddenActiveNoIdof.length

  const visible = expanded ? unmatched : unmatched.slice(0, COLLAPSED_LIMIT)
  const hasMore = unmatched.length > COLLAPSED_LIMIT

  return (
    <div className="space-y-3">
      {unmatched.length > 0 && (
        <section
          className="rounded-xl border border-amber-300 bg-amber-50 overflow-hidden shadow-sm"
          aria-label="Unmatched sound-offs"
        >
          <div className="px-4 py-3 border-b border-amber-200 flex items-start gap-2">
            <span className="text-lg leading-none mt-0.5" aria-hidden="true">
              ⚠️
            </span>
            <div>
              <h2 className="text-sm font-bold text-amber-900">
                {unmatched.length} unmatched sound-off{unmatched.length === 1 ? '' : 's'}
              </h2>
              <p className="text-xs text-amber-800 mt-0.5">
                Filed today at a store the grid doesn&apos;t show (terminated, or no IDOF
                encoded). These won&apos;t appear in any branch row — reassign the guard or
                encode the store&apos;s IDOF so they land in the right place.
              </p>
            </div>
          </div>

          {/* Desktop table */}
          <div className="hidden sm:block overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-amber-900/70 bg-amber-100/60">
                  <th className="px-4 py-2 font-semibold">Guard</th>
                  <th className="px-4 py-2 font-semibold">Detachment</th>
                  <th className="px-4 py-2 font-semibold">Type / Shift</th>
                  <th className="px-4 py-2 font-semibold">Time</th>
                  <th className="px-4 py-2 font-semibold">Why hidden</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-amber-200">
                {visible.map((u) => (
                  <tr key={u.id} className="text-amber-950">
                    <td className="px-4 py-2 font-medium">{u.guardName}</td>
                    <td className="px-4 py-2">{u.detachmentName}</td>
                    <td className="px-4 py-2 whitespace-nowrap">
                      {TYPE_LABEL[u.type]}
                      <span className="text-amber-900/60"> · {u.shift ?? '—'}</span>
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap tabular-nums">{fmtTime(u.time)}</td>
                    <td className="px-4 py-2">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${REASON_BADGE[u.reason]}`}
                      >
                        {REASON_LABEL[u.reason]}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Mobile stacked cards */}
          <div className="sm:hidden divide-y divide-amber-200">
            {visible.map((u) => (
              <div key={u.id} className="px-4 py-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-semibold text-amber-950">{u.guardName}</p>
                  <span
                    className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0 ${REASON_BADGE[u.reason]}`}
                  >
                    {REASON_LABEL[u.reason]}
                  </span>
                </div>
                <p className="text-xs text-amber-900 mt-0.5">{u.detachmentName}</p>
                <p className="text-xs text-amber-900/70 mt-0.5">
                  {TYPE_LABEL[u.type]} · {u.shift ?? '—'} · {fmtTime(u.time)}
                </p>
              </div>
            ))}
          </div>

          {hasMore && (
            <div className="px-4 py-2 border-t border-amber-200">
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className={`text-xs font-semibold text-amber-900 hover:text-amber-950 underline underline-offset-2 inline-flex items-center ${TAP_SM}`}
              >
                {expanded ? 'Show fewer' : `Show all ${unmatched.length}`}
              </button>
            </div>
          )}
        </section>
      )}

      {hiddenCount > 0 && (
        <section
          className="rounded-xl border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700"
          aria-label="Active stores not shown"
        >
          <p className="flex items-start gap-1.5">
            <span aria-hidden="true">ℹ️</span>
            <span>
              <span className="font-semibold">{hiddenCount}</span> active store{hiddenCount === 1 ? '' : 's'} not
              shown — no guard headcount on file for them (the reason is shown on each store). Guards can still
              file here, but a store stays off this board until its IDOF is encoded or, for a store with no IDOF at all, a
              saved count is set.
            </span>
          </p>
          <ul className="mt-1.5 flex flex-wrap gap-1.5" aria-label="Stores not shown">
            {hiddenActiveNoIdof.map((s) => (
              <li
                key={s.id}
                className="inline-flex items-center gap-1.5 rounded-full border border-gray-300 bg-white px-2.5 py-1"
              >
                {canOpenDetachments ? (
                  <Link
                    href={`/dashboard/admin/clients/detachments/${s.id}?tab=manhours`}
                    className={`${TAP_SM} inline-flex items-center font-medium text-blue-700 hover:underline`}
                  >
                    {s.name}
                  </Link>
                ) : (
                  <span className="font-medium text-gray-900">{s.name}</span>
                )}
                <span className="text-[10px] uppercase tracking-wide text-gray-500">
                  {HIDDEN_REASON_LABEL[s.reason]}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
