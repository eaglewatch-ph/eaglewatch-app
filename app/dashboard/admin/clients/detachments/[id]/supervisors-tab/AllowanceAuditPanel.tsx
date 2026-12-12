// Shows the last 50 audit entries for a detachment's allowance changes.
// Uses HTML <details>/<summary> for native collapse; closed by default.
//
// Presentation only — the rows arrive with their actor and employee names
// already resolved (see ./data.ts). It used to read them itself as an async
// server component, which meant three queries ran on every view of the
// detachment page for a collapsed panel inside a tab nobody had opened.
'use client'

import type { AllowanceAuditEntry } from './data'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

interface Props {
  entries: AllowanceAuditEntry[]
}

const FIELD_LABELS: Record<string, string> = {
  client_subsidized: 'Client',
  agency_subsidized: 'Agency',
  count_override: 'Count override',
  standard_override: 'Standard override',
}

function fmtValue(v: unknown): string {
  if (v === null || v === undefined || v === '') return '—'
  return String(v)
}

export default function AllowanceAuditPanel({ entries }: Props) {
  if (entries.length === 0) {
    return (
      <details className="bg-white border border-gray-200 rounded-xl">
        <summary className="px-4 py-3 cursor-pointer text-sm font-semibold text-gray-700 select-none hover:bg-gray-50 rounded-xl">
          Audit log{' '}
          <span className="text-gray-400 font-normal">(no changes recorded yet)</span>
        </summary>
      </details>
    )
  }

  return (
    <details className="bg-white border border-gray-200 rounded-xl">
      <summary className="px-4 py-3 cursor-pointer text-sm font-semibold text-gray-700 select-none hover:bg-gray-50 rounded-xl">
        Audit log{' '}
        <span className="text-gray-400 font-normal">({entries.length} entries)</span>
      </summary>
      <ul className="divide-y divide-gray-100 px-4 pb-4 text-xs">
        {entries.map((row) => {
          const fields = row.changed_fields ?? []
          return (
            <li key={row.id} className="py-2">
              <div className="flex items-baseline justify-between gap-3">
                <div className="text-gray-700">
                  <span className="font-semibold">{row.employeeName}</span>
                  <span className="text-gray-400 mx-1">·</span>
                  <span
                    className={
                      row.op === 'INSERT'
                        ? 'text-green-700'
                        : row.op === 'DELETE'
                          ? 'text-red-700'
                          : 'text-blue-700'
                    }
                  >
                    {row.op}
                  </span>
                </div>
                <div className="text-gray-400 whitespace-nowrap">
                  <PhtDateTime value={row.changed_at} preset="medium" /> · {row.actorName}
                </div>
              </div>

              {/* UPDATE: show per-field old → new diff */}
              {row.op === 'UPDATE' && fields.length > 0 && (
                <ul className="mt-1 ml-3 text-gray-600 space-y-0.5">
                  {fields.map((f) => (
                    <li key={f}>
                      <span className="text-gray-500">{FIELD_LABELS[f] ?? f}:</span>{' '}
                      <span className="text-gray-400 line-through">
                        {fmtValue(row.old_row?.[f])}
                      </span>
                      {' → '}
                      <span className="text-gray-900">{fmtValue(row.new_row?.[f])}</span>
                    </li>
                  ))}
                </ul>
              )}

              {/* INSERT: show the new values for tracked fields */}
              {row.op === 'INSERT' && row.new_row && (
                <ul className="mt-1 ml-3 text-gray-600 space-y-0.5">
                  {(Object.keys(FIELD_LABELS) as Array<keyof typeof FIELD_LABELS>)
                    .filter((f) => row.new_row?.[f] !== null && row.new_row?.[f] !== '')
                    .map((f) => (
                      <li key={f}>
                        <span className="text-gray-500">{FIELD_LABELS[f]}:</span>{' '}
                        <span className="text-gray-900">{fmtValue(row.new_row?.[f])}</span>
                      </li>
                    ))}
                </ul>
              )}
            </li>
          )
        })}
      </ul>
    </details>
  )
}
