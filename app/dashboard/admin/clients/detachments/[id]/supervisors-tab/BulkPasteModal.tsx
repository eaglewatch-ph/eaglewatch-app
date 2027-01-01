'use client'

import { useState } from 'react'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import { saveSupervisorAmounts, type AmountRow } from './mutations'
import { useRecordWrite } from '@/lib/ui/use-record-write'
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

interface PastedRow {
  guard_code: string
  client_subsidized: string | null
  agency_subsidized: string | null
}

interface Props {
  detachmentId: string
  /** The people on this detachment, with the amounts on screen. */
  rows: ComputedSupervisorRow[]
  onClose: () => void
}

function parseLines(text: string): PastedRow[] {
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

interface PreviewRow extends PastedRow {
  full_name: string | null
  /** Null = no one here has that guard code. */
  save: AmountRow | null
}

export default function BulkPasteModal({ detachmentId, rows: people, onClose }: Props) {
  const [text, setText] = useState('')
  const [preview, setPreview] = useState<PreviewRow[] | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const { write, pending, error, setError } = useRecordWrite()

  function handlePreview() {
    const byCode = new Map(people.filter((r) => r.guard_code).map((r) => [r.guard_code as string, r]))
    setPreview(parseLines(text).map((r) => {
      const person = byCode.get(r.guard_code)
      return {
        ...r,
        full_name: person?.full_name ?? null,
        // What the preview showed is what the save compares against.
        save: person ? {
          employee_id: person.employee_id, client_subsidized: r.client_subsidized, agency_subsidized: r.agency_subsidized,
          expected_client_subsidized: person.client_subsidized, expected_agency_subsidized: person.agency_subsidized,
        } : null,
      }
    }))
    setError(null)
    setSaved(null)
  }

  function handleConfirm() {
    // The last line wins for a person pasted twice.
    const rows = [...new Map((preview ?? []).flatMap((r) => (r.save ? [[r.save.employee_id, r.save] as const] : []))).values()]
    write(() => saveSupervisorAmounts(detachmentId, rows), () => {
      setSaved(`Saved ${rows.length} row${rows.length !== 1 ? 's' : ''}.`)
      setTimeout(onClose, 1200)
    })
  }

  const matchedCount = preview ? preview.filter((r) => r.save).length : 0
  const unmatchedCount = preview ? preview.filter((r) => !r.save).length : 0

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="sm:max-w-2xl flex flex-col max-h-[90dvh]">
        <DialogHeader>
          <DialogTitle>Paste many allowances</DialogTitle>
          <DialogDescription>
            Paste rows from a spreadsheet. Each line:{' '}
            <code className="bg-gray-100 px-1 rounded text-xs">guard_code[TAB or comma]client[TAB or comma]agency</code>.
            Leading <code className="bg-gray-100 px-1 rounded text-xs">#</code> in guard codes is stripped automatically.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto space-y-4 py-2">
          <Textarea
            value={text}
            onChange={(e) => { setText(e.target.value); setPreview(null); setError(null); setSaved(null) }}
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
                        <tr key={i} className={r.save ? '' : 'bg-red-50'}>
                          <td className="px-3 py-1.5 font-mono">{r.guard_code}</td>
                          <td className="px-3 py-1.5 text-gray-700">{r.full_name ?? <span className="text-gray-400 italic">—</span>}</td>
                          <td className="px-3 py-1.5 text-right">{r.client_subsidized ?? <span className="text-gray-400">—</span>}</td>
                          <td className="px-3 py-1.5 text-right">{r.agency_subsidized ?? <span className="text-gray-400">—</span>}</td>
                          <td className="px-3 py-1.5 text-center">
                            {r.save ? (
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

          {error && <p role="alert" className="text-sm font-medium text-danger-fg">{error}</p>}
          {saved && <p role="status" className="text-sm font-medium text-success-fg">{saved}</p>}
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
            <Button onClick={handleConfirm} disabled={pending || !!saved} className={TAP_MD}>
              Save {matchedCount} row{matchedCount !== 1 ? 's' : ''}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
