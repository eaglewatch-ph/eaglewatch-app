'use client'

import { useState, useTransition } from 'react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import type { DetachmentSearchResult } from '@/lib/detachment-search'
import { copyFromDetachment, type CopyPreviewRow } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'

interface Props {
  targetDetachmentId: string
  onClose: () => void
  onSuccess: () => void
}

type Step = 'pick' | 'confirm' | 'done'

export default function CopyFromDetachmentMenu({ targetDetachmentId, onClose, onSuccess }: Props) {
  const [step, setStep] = useState<Step>('pick')
  const [selected, setSelected] = useState<DetachmentSearchResult | null>(null)
  const [resultMsg, setResultMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [previewRows, setPreviewRows] = useState<CopyPreviewRow[]>([])
  const [, startTransition] = useTransition()

  function handlePick(det: DetachmentSearchResult | null) {
    setSelected(det)
    setResultMsg(null)
  }

  function handleConfirm() {
    if (!selected) return
    setResultMsg(null)
    startTransition(async () => {
      const result = await copyFromDetachment({
        target_detachment_id: targetDetachmentId,
        source_detachment_id: selected.id,
      })
      if ('error' in result) {
        setResultMsg({ kind: 'error', text: result.error })
      } else {
        setPreviewRows(result.preview)
        setResultMsg({
          kind: 'ok',
          text: `Copied allowance values for ${result.updated} supervisor${result.updated !== 1 ? 's' : ''} from "${selected.name}".`,
        })
        setStep('done')
        setTimeout(() => {
          onSuccess()
          onClose()
        }, 2000)
      }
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
              {resultMsg && (
                <p className={`text-sm font-medium ${resultMsg.kind === 'ok' ? 'text-green-700' : 'text-red-700'}`}>
                  {resultMsg.text}
                </p>
              )}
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
              {resultMsg && (
                <p className={`text-sm font-medium ${resultMsg.kind === 'ok' ? 'text-green-700' : 'text-red-700'}`}>
                  {resultMsg.text}
                </p>
              )}
            </>
          )}

          {step === 'done' && (
            <>
              {resultMsg && (
                <p className={`text-sm font-medium ${resultMsg.kind === 'ok' ? 'text-green-700' : 'text-red-700'}`}>
                  {resultMsg.text}
                </p>
              )}
              {previewRows.length > 0 && (
                <div className="overflow-x-auto border border-gray-200 rounded-lg">
                  <table className="min-w-full text-xs">
                    <thead className="bg-gray-50 text-gray-600">
                      <tr>
                        <th className="text-left px-3 py-2">Supervisor</th>
                        <th className="text-right px-3 py-2">Client</th>
                        <th className="text-right px-3 py-2">Agency</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {previewRows.map((r) => (
                        <tr key={r.target_employee_id}>
                          <td className="px-3 py-1.5 text-gray-800">{r.target_name}</td>
                          <td className="px-3 py-1.5 text-right">{r.client ?? <span className="text-gray-400">—</span>}</td>
                          <td className="px-3 py-1.5 text-right">{r.agency ?? <span className="text-gray-400">—</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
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
                  onClick={() => { if (selected) setStep('confirm') }}
                  disabled={!selected}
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
                  onClick={() => setStep('pick')}
                  className={cn(TAP_MD, 'px-4 py-2 text-sm text-gray-600 hover:text-gray-800 border border-gray-200 rounded-lg hover:bg-gray-50')}
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={handleConfirm}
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
