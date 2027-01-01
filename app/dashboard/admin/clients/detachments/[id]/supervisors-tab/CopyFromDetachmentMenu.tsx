'use client'

import { useRef, useState } from 'react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import type { DetachmentSearchResult } from '@/lib/detachment-search'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { loadCopySource } from './load-actions'
import { saveSupervisorAmounts, type AmountRow } from './mutations'
import { useRecordWrite } from '@/lib/ui/use-record-write'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'

interface Props {
  targetDetachmentId: string
  /** The people on this detachment, with the amounts on screen. */
  rows: ComputedSupervisorRow[]
  onClose: () => void
}

type Step = 'pick' | 'confirm' | 'done'

export default function CopyFromDetachmentMenu({ targetDetachmentId, rows, onClose }: Props) {
  const [step, setStep] = useState<Step>('pick')
  const [selected, setSelected] = useState<DetachmentSearchResult | null>(null)
  const [previewRows, setPreviewRows] = useState<(AmountRow & { name: string })[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const { write, pending, error, setError } = useRecordWrite()
  const safeRefresh = useSafeRefresh()
  const shownError = loadError ?? error
  /** The site picked now: an answer asked for another one is dropped. */
  const pickedId = useRef<string | null>(null)

  function handlePick(det: DetachmentSearchResult | null) {
    pickedId.current = det?.id ?? null
    setSelected(det)
    setLoadError(null)
    setError(null)
  }

  async function handleNext() {
    if (!selected) return
    if (selected.id === targetDetachmentId) { setLoadError('Source and target detachment must be different.'); return }
    setLoadError(null)
    setLoading(true)
    try {
      const answer = await loadCopySource(targetDetachmentId, selected.id)
      if (pickedId.current !== selected.id) return
      const here = new Map(rows.map((r) => [r.employee_id, r]))
      // Only the people the list shows are copied to.
      const source = answer.filter((r) => here.has(r.employee_id))
      if (source.length === 0) { setLoadError('No matching supervisor roles between the two detachments.'); return }
      // What the preview showed is what the save compares against.
      setPreviewRows(source.map((r) => ({
        ...r,
        name: here.get(r.employee_id)?.full_name ?? '—',
        expected_client_subsidized: here.get(r.employee_id)?.client_subsidized ?? null,
        expected_agency_subsidized: here.get(r.employee_id)?.agency_subsidized ?? null,
      })))
      setStep('confirm')
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'detachment-supervisors:copy-source')
      if (pickedId.current === selected.id) setLoadError(actionFailureText(e, loadFailedText('the amounts to copy')))
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      setLoading(false)
    }
  }

  function handleConfirm() {
    const amounts = previewRows.map((r) => ({
      employee_id: r.employee_id, client_subsidized: r.client_subsidized, agency_subsidized: r.agency_subsidized,
      expected_client_subsidized: r.expected_client_subsidized, expected_agency_subsidized: r.expected_agency_subsidized,
    }))
    write(() => saveSupervisorAmounts(targetDetachmentId, amounts), () => {
      setCopied(`Copied allowance values for ${amounts.length} supervisor${amounts.length !== 1 ? 's' : ''} from "${selected!.name}".`)
      setStep('done')
      setTimeout(onClose, 2000)
    })
  }

  return (
    <div
      // tap-ok: full-screen backdrop — the click-outside-to-close target is the whole viewport, not a control that needs a hit box
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="bg-white rounded-xl shadow-xl w-full max-w-lg mx-4">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200">
          <h2 className="text-base font-semibold text-gray-900">Copy from Another Detachment</h2>
          <button
            type="button"
            onClick={onClose}
            className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-gray-400 hover:text-gray-600 text-lg leading-none')}
            aria-label="Close"
          >
            &times;
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          {step === 'pick' && (
            <>
              <p className="text-sm text-gray-600">
                Pick a source detachment. Client and Agency values will be copied to matching supervisors (matched by position and shift). Other fields (count override, standard override) are preserved.
              </p>
              <DetachmentPicker
                name="source_detachment"
                placeholder="Search source detachment…"
                onChange={handlePick}
                recentKey="assignment"
              />
              {shownError && <p role="alert" className="text-sm font-medium text-danger-fg">{shownError}</p>}
            </>
          )}

          {step === 'confirm' && selected && (
            <>
              <p className="text-sm text-gray-700">
                Copy allowance values from <strong>{selected.name}</strong>?
              </p>
              <p className="text-sm text-gray-500">
                This will overwrite <strong>Client Subsidized</strong> and <strong>Agency Subsidized</strong> for matching supervisors. Count and standard overrides are preserved. The operation is audited.
              </p>
              <div className="overflow-x-auto border rounded-lg">
                <table className="min-w-full text-xs">
                  <thead className="bg-muted text-muted-foreground">
                    <tr>
                      <th className="text-left px-3 py-2">Supervisor</th>
                      <th className="text-right px-3 py-2">Client</th>
                      <th className="text-right px-3 py-2">Agency</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {previewRows.map((r) => (
                      <tr key={r.employee_id}>
                        <td className="px-3 py-1.5">{r.name}</td>
                        <td className="px-3 py-1.5 text-right">{r.client_subsidized ?? '—'}</td>
                        <td className="px-3 py-1.5 text-right">{r.agency_subsidized ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {shownError && <p role="alert" className="text-sm font-medium text-danger-fg">{shownError}</p>}
            </>
          )}

          {step === 'done' && <p role="status" className="text-sm font-medium text-success-fg">{copied}</p>}
        </div>

        {/* Footer */}
        {step !== 'done' && (
          <div className="flex items-center justify-end gap-3 px-5 py-4 border-t border-gray-200">
            {step === 'pick' && (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className={cn(TAP_MD, 'px-4 py-2 text-sm text-gray-600 hover:text-gray-800 border border-gray-200 rounded-lg hover:bg-gray-50')}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleNext}
                  disabled={!selected || loading}
                  className={cn(TAP_MD, 'px-4 py-2 text-sm font-medium text-blue-700 border border-blue-200 rounded-lg hover:bg-blue-50 disabled:opacity-40')}
                >
                  Next
                </button>
              </>
            )}
            {step === 'confirm' && (
              <>
                <button
                  type="button"
                  onClick={() => { setError(null); setStep('pick') }}
                  className={cn(TAP_MD, 'px-4 py-2 text-sm text-gray-600 hover:text-gray-800 border border-gray-200 rounded-lg hover:bg-gray-50')}
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={handleConfirm}
                  disabled={pending}
                  className={cn(TAP_MD, 'px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700')}
                >
                  Copy values
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
