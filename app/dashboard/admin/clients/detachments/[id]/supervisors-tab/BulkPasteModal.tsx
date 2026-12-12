'use client'

import { useState, useTransition } from 'react'
import { bulkPasteAllowance, type BulkPasteRow } from './actions'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

interface GuardLookup {
  employee_id: string
  full_name: string
}

interface Props {
  detachmentId: string
  guardCodeMap: Map<string, GuardLookup>
  onClose: () => void
  onSuccess: () => void
}

function parseLines(text: string): BulkPasteRow[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const parts = line.split(/[\t,]/).map((p) => p.trim())
      return {
        guard_code: parts[0]?.replace(/^#/, '') ?? '',
        client_subsidized: parts[1] || null,
        agency_subsidized: parts[2] || null,
      }
    })
    .filter((r) => r.guard_code)
}

interface PreviewRow extends BulkPasteRow {
  matched: boolean
  full_name: string | null
}

export default function BulkPasteModal({ detachmentId, guardCodeMap, onClose, onSuccess }: Props) {
  const [text, setText] = useState('')
  const [preview, setPreview] = useState<PreviewRow[] | null>(null)
  const [resultMsg, setResultMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [, startTransition] = useTransition()

  function handlePreview() {
    const rows = parseLines(text)
    if (!rows.length) {
      setPreview([])
      return
    }
    const enriched: PreviewRow[] = rows.map((r) => {
      const lookup = guardCodeMap.get(r.guard_code)
      return {
        ...r,
        matched: !!lookup,
        full_name: lookup?.full_name ?? null,
      }
    })
    setPreview(enriched)
    setResultMsg(null)
  }

  function handleConfirm() {
    if (!preview) return
    const matchedRows = preview.filter((r) => r.matched)
    if (!matchedRows.length) {
      setResultMsg({ kind: 'error', text: 'No matched rows to save.' })
      return
    }
    setResultMsg(null)
    startTransition(async () => {
      const result = await bulkPasteAllowance({
        detachment_id: detachmentId,
        rows: matchedRows.map((r) => ({
          guard_code: r.guard_code,
          client_subsidized: r.client_subsidized,
          agency_subsidized: r.agency_subsidized,
        })),
      })
      if ('error' in result) {
        setResultMsg({ kind: 'error', text: result.error })
      } else {
        setResultMsg({ kind: 'ok', text: `Saved ${result.updated} row${result.updated !== 1 ? 's' : ''}.` })
        setTimeout(() => {
          onSuccess()
          onClose()
        }, 1200)
      }
    })
  }

  const matchedCount = preview ? preview.filter((r) => r.matched).length : 0
  const unmatchedCount = preview ? preview.filter((r) => !r.matched).length : 0

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="sm:max-w-2xl flex flex-col max-h-[90dvh]">
        <DialogHeader>
          <DialogTitle>Bulk Paste Allowances</DialogTitle>
          <DialogDescription>
            Paste rows from a spreadsheet. Each line:{' '}
            <code className="bg-gray-100 px-1 rounded text-xs">guard_code[TAB or comma]client[TAB or comma]agency</code>.
            Leading <code className="bg-gray-100 px-1 rounded text-xs">#</code> in guard codes is stripped automatically.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto space-y-4 py-2">
          <Textarea
            value={text}
            onChange={(e) => { setText(e.target.value); setPreview(null); setResultMsg(null) }}
            rows={6}
            placeholder={"15654\t1500\t500\n#15655\t2000\t\n15656,,1000"}
            className="w-full font-mono text-sm resize-y"
          />

          {preview !== null && (
            <div>
              <div className="flex items-center gap-3 mb-2">
                <span className="text-sm text-gray-700 font-medium">Preview ({preview.length} rows)</span>
                {matchedCount > 0 && (
                  <span className="text-xs bg-green-100 text-green-700 px-2 py-0.5 rounded-full">{matchedCount} matched</span>
                )}
                {unmatchedCount > 0 && (
                  <span className="text-xs bg-red-100 text-red-700 px-2 py-0.5 rounded-full">{unmatchedCount} unmatched</span>
                )}
              </div>
              {preview.length === 0 ? (
                <p className="text-sm text-gray-400">No valid rows parsed.</p>
              ) : (
                <div className="overflow-x-auto border border-gray-200 rounded-lg">
                  <table className="min-w-full text-xs">
                    <thead className="bg-gray-50 text-gray-600">
                      <tr>
                        <th className="text-left px-3 py-2">Guard Code</th>
                        <th className="text-left px-3 py-2">Name</th>
                        <th className="text-right px-3 py-2">Client</th>
                        <th className="text-right px-3 py-2">Agency</th>
                        <th className="text-center px-3 py-2">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {preview.map((r, i) => (
                        <tr key={i} className={r.matched ? '' : 'bg-red-50'}>
                          <td className="px-3 py-1.5 font-mono">{r.guard_code}</td>
                          <td className="px-3 py-1.5 text-gray-700">{r.full_name ?? <span className="text-gray-400 italic">—</span>}</td>
                          <td className="px-3 py-1.5 text-right">{r.client_subsidized ?? <span className="text-gray-400">—</span>}</td>
                          <td className="px-3 py-1.5 text-right">{r.agency_subsidized ?? <span className="text-gray-400">—</span>}</td>
                          <td className="px-3 py-1.5 text-center">
                            {r.matched ? (
                              <span className="text-green-600 font-medium">Matched</span>
                            ) : (
                              <span className="text-red-600 font-medium">No match</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {resultMsg && (
            <p className={`text-sm font-medium ${resultMsg.kind === 'ok' ? 'text-green-700' : 'text-red-700'}`}>
              {resultMsg.text}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} className={TAP_MD}>
            Cancel
          </Button>
          <Button
            variant="outline"
            onClick={handlePreview}
            disabled={!text.trim()}
            className={cn(TAP_MD, 'text-blue-700 border-blue-200 hover:bg-blue-50')}
          >
            Preview
          </Button>
          {preview !== null && matchedCount > 0 && (
            <Button onClick={handleConfirm} className={TAP_MD}>
              Save {matchedCount} row{matchedCount !== 1 ? 's' : ''}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
