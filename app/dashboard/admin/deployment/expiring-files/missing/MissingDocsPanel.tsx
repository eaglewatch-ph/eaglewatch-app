'use client'
// app/dashboard/admin/deployment/expiring-files/missing/MissingDocsPanel.tsx
//
// The Missing tab's two tables under ONE per-document selection (the "Documents" dropdown the Overview's by-detachment table and the chase
// pages use: everything ticked until you untick, carried in the shared `?types=` URL param, written shallow because nothing server-side
// reads it). The selection narrows the per-type coverage rows, recounts and re-ranks the detachment league table, and rides every download
// (CSV, the per-row menu, the ticked-rows bar, the all-detachments packs). The tab counts REQUIRED document types, so a control row that
// matches no required type is hidden rather than given invented semantics - see lib/doc201/missing-selection.ts.
//
// Client component because the selection is interactive state; the server component (MissingDocsView) loads the data once and passes it down.

import { useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import DocSelectControl from '@/components/doc201/DocSelectControl'
import {
  docSelectionFileSuffix, parseDocSelection, sameDocSelection, serializeDocSelection, type Doc201DocSelection,
} from '@/lib/doc201/doc-selection'
import {
  DOC201_TYPEVIEW_STORAGE_KEY, selectionFromStoredView, storedViewForSelection,
} from '@/lib/doc201/doc-filter-views'
import {
  effectiveMissingSelection, missingControlAvailability, selectMissingByDetachment, selectMissingByType,
} from '@/lib/doc201/missing-selection'
import { useUrlParams } from '@/lib/use-url-params'
import { MetricHint } from '@/components/ui/MetricHint'
import TableEmptyRow from '@/components/tables/TableEmptyRow'
import { TABLE_NUM, TABLE_TH } from '@/lib/ui/table-styles'
import type { MissingByType } from '@/lib/employees/missing-docs'
import MissingByDetachmentTable from './MissingByDetachmentTable'
import MissingByTypeExport from './MissingByTypeExport'
import { coveragePct } from './coverage'
import type { MissingByDetachmentNamed } from './queries'

// What the top table counts, in plain words (shown in the ⓘ beside its title).
const COVERAGE_HELP = [
  'For each required document: how many guards it applies to, how many have no copy on file, and the percentage who have it.',
  'Only the active workforce is counted: guards who are out, training-only and office staff, and test accounts are left out (the note under the page heading gives the count). The LESP licence counts as held when a licence expiry date is on file.',
]

export default function MissingDocsPanel({
  summary, byDetachment, typeLabels, typeKeys,
}: {
  summary: MissingByType[]
  byDetachment: MissingByDetachmentNamed[]
  typeLabels: Record<string, string>
  /** document_types.key per required type id. */
  typeKeys: Record<string, string>
}) {
  const { readParams, writeParams } = useUrlParams()
  const searchParams = useSearchParams()
  // A pasted `?types=` link paints its own selection on the first frame; with no param the remembered one is restored in the effect below.
  // `baseline` is what "Reset" returns to.
  const urlHadTypes = useRef(searchParams?.get('types') != null)
  const [baseline, setBaseline] = useState<Doc201DocSelection>(() => parseDocSelection(searchParams?.get('types')))
  const [selection, setSelection] = useState<Doc201DocSelection>(baseline)

  const skipFirstPersist = useRef(true)
  useEffect(() => {
    try {
      const rawView = localStorage.getItem(DOC201_TYPEVIEW_STORAGE_KEY)
      // An explicit `?types=` in the URL wins over the remembered choice.
      if (rawView && !urlHadTypes.current) {
        const restored = selectionFromStoredView(rawView)
        setSelection(restored)
        setBaseline(restored)
      }
    } catch {
      /* localStorage unavailable / private mode */
    }
  }, [])
  useEffect(() => {
    if (skipFirstPersist.current) { skipFirstPersist.current = false; return }
    try {
      localStorage.setItem(DOC201_TYPEVIEW_STORAGE_KEY, storedViewForSelection(selection))
    } catch {
      /* quota / private mode */
    }
  }, [selection])

  // What the tab acts on: the selection as it is, except that "every offered document ticked" reads as All and a remembered selection holding
  // only hidden documents falls back to every offered document (see effectiveMissingSelection). A narrowed preset or pasted link is never
  // widened, so its URL, file suffix, downloads and the remembered choice stay exactly what it says. Everything below reads this.
  const availability = useMemo(() => missingControlAvailability(Object.values(typeKeys)), [typeKeys])
  const effective = useMemo(() => effectiveMissingSelection(selection, availability), [selection, availability])
  const effectiveBaseline = useMemo(() => effectiveMissingSelection(baseline, availability), [baseline, availability])

  // Mirror the selection into `?types=`, shallow. Skips a no-op write so an in-flight write from a sibling control is never clobbered.
  const selectionParam = serializeDocSelection(effective)
  useEffect(() => {
    const next = selectionParam ?? ''
    if ((readParams().get('types') ?? '') === next) return
    writeParams((sp) => {
      if (selectionParam) sp.set('types', selectionParam)
      else sp.delete('types')
    }, { shallow: true })
  }, [selectionParam, readParams, writeParams])

  const typeRows = useMemo(() => selectMissingByType(summary, typeKeys, effective), [summary, typeKeys, effective])
  const narrowed = useMemo(() => selectMissingByDetachment(byDetachment, typeKeys, effective), [byDetachment, typeKeys, effective])
  const fileSuffix = docSelectionFileSuffix(effective)
  const filtered = fileSuffix !== ''

  return (
    <div className="space-y-3">
      {summary.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <DocSelectControl
            selection={effective}
            onChange={setSelection}
            onReset={() => setSelection(baseline)}
            resetDisabled={sameDocSelection(effective, effectiveBaseline)}
            hideKeys={availability.hideKeys}
            hideOther={availability.hideOther}
          />
          {filtered && (
            <span className="text-xs text-gray-500">
              The counts, rankings and downloads below cover the selected documents only.
            </span>
          )}
        </div>
      )}

      {summary.length === 0 ? (
        <p className="rounded-md border border-gray-200 bg-gray-50 px-3 py-4 text-sm text-gray-500">
          No required document types are configured yet.
        </p>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-gray-900">
              Guards missing each document
              <MetricHint label="Guards missing each document" paragraphs={COVERAGE_HELP} />
            </h3>
            <MissingByTypeExport rows={typeRows} filenameSuffix={fileSuffix} />
          </div>
          <div className="overflow-x-auto rounded-md border border-gray-200">
            <table className="min-w-full divide-y divide-gray-200 text-sm">
              <thead className="bg-gray-50">
                <tr>
                  <th scope="col" className={`${TABLE_TH} text-left`}>Document</th>
                  <th scope="col" className={`${TABLE_TH} ${TABLE_NUM}`}>Applicable</th>
                  <th scope="col" className={`${TABLE_TH} ${TABLE_NUM}`}>Missing</th>
                  <th scope="col" className={`${TABLE_TH} text-left`}>Coverage</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {typeRows.length === 0 && <TableEmptyRow colSpan={4}>No required document matches the selected documents.</TableEmptyRow>}
                {typeRows.map((m) => {
                  // A required type that applies to nobody (e.g. armed in v1, or a
                  // supervisor type at a detachment with no supervisors) is N/A —
                  // not a 0% compliance failure.
                  const notApplicable = m.applicable === 0
                  const pct = coveragePct(m.applicable, m.missing)
                  return (
                    <tr key={m.typeId}>
                      <td className="px-3 py-2 font-medium text-gray-900">{m.label}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-700">{m.applicable}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-gray-700">{m.missing}</td>
                      <td className="px-3 py-2">
                        {notApplicable ? (
                          <span className="text-xs text-gray-400">N/A — no applicable employees</span>
                        ) : (
                          <div className="flex items-center gap-2">
                            <div
                              className="h-2 w-32 flex-shrink-0 rounded bg-gray-200"
                              role="progressbar"
                              aria-valuenow={pct}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-label={`${m.label} coverage ${pct}%`}
                            >
                              <div className="h-2 rounded bg-emerald-500" style={{ width: `${pct}%` }} />
                            </div>
                            <span className="w-20 text-xs tabular-nums text-gray-600">{`${pct}%`}</span>
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {filtered && narrowed.hidden > 0 && (
        <p className="text-[11px] text-gray-500">
          {narrowed.hidden} detachment{narrowed.hidden === 1 ? '' : 's'} with no missing selected documents hidden
        </p>
      )}

      <MissingByDetachmentTable
        rows={narrowed.rows}
        typeLabels={typeLabels}
        selection={effective}
        emptyBecauseOfSelection={narrowed.rows.length === 0 && byDetachment.length > 0}
      />
    </div>
  )
}
