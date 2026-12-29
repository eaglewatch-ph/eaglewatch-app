// components/post-proposals/PasteDialog.tsx — paste a spreadsheet's worth of
// posts (tab- or comma-separated: code, name, shift, days, DS in, DS out, NS
// in, NS out) and preview each row's parse result before committing.
'use client'

import { useMemo, useState } from 'react'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { parsePaste } from '@/lib/post-proposals/seed'
import type { ProposalItem } from '@/lib/post-proposals/types'

export type PasteDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  existingCodes: string[]
  deactivatedCodes: string[]
  onAccept: (items: ProposalItem[]) => void
}

export function PasteDialog({ open, onOpenChange, existingCodes, deactivatedCodes, onAccept }: PasteDialogProps) {
  const [text, setText] = useState('')
  const rows = useMemo(() => (text.trim() ? parsePaste(text, existingCodes, deactivatedCodes) : []), [text, existingCodes, deactivatedCodes])
  const errorCount = rows.filter(r => r.errors.length > 0).length
  const validItems = rows.filter(r => r.item !== null).map(r => r.item as ProposalItem)

  return (
    <Dialog open={open} onOpenChange={o => { onOpenChange(o); if (!o) setText('') }}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Paste from spreadsheet</DialogTitle>
          <DialogDescription>
            Tab- or comma-separated: code, name, shift (DS/NS/BOTH), days (Daily, Mon-Fri, or Mon,Wed,Fri),
            DS in, DS out, NS in, NS out. A header row is detected and skipped automatically.
          </DialogDescription>
        </DialogHeader>

        <Textarea
          value={text}
          onChange={e => setText(e.target.value)}
          rows={6}
          placeholder={'P1\tGate Post\tDS\tDaily\t07:00\t19:00\t\t\nP2\tLobby\tNS\tMon-Fri\t\t\t19:00\t07:00'}
          className={cn(TAP_MD, 'font-mono text-xs')}
        />

        {rows.length > 0 && (
          <div className="max-h-64 overflow-y-auto rounded-md border border-zinc-200">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-zinc-50 text-zinc-500">
                <tr>
                  <th className="px-2 py-1 font-medium">Line</th>
                  <th className="px-2 py-1 font-medium">Code</th>
                  <th className="px-2 py-1 font-medium">Name</th>
                  <th className="px-2 py-1 font-medium">Shift</th>
                  <th className="px-2 py-1 font-medium">Days</th>
                  <th className="px-2 py-1 font-medium">Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.line} className={cn('border-t border-zinc-100', r.errors.length > 0 && 'bg-rose-50')}>
                    <td className="px-2 py-1 text-zinc-400">{r.line}</td>
                    <td className="px-2 py-1 font-mono">{r.item?.post_code ?? ''}</td>
                    <td className="px-2 py-1">{r.item?.post_name ?? ''}</td>
                    <td className="px-2 py-1">{r.item?.shift_filter ?? ''}</td>
                    <td className="px-2 py-1">{r.item?.days_active.length ?? 0} day{r.item && r.item.days_active.length === 1 ? '' : 's'}</td>
                    <td className="px-2 py-1">
                      {r.errors.length > 0
                        ? <span className="text-rose-700">{r.errors.join(' ')}</span>
                        : <span className="text-emerald-700">OK</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            type="button" className={TAP_MD}
            disabled={validItems.length === 0 || errorCount > 0}
            onClick={() => { onAccept(validItems); onOpenChange(false); setText('') }}
          >
            Add {validItems.length} row{validItems.length === 1 ? '' : 's'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
