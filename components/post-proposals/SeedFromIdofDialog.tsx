// components/post-proposals/SeedFromIdofDialog.tsx — generate `create` items
// straight from the IDOF ledger (lib/post-proposals/seed.ts:seedFromIdof).
// This is how Eton gets from 0 posts to 76 DS + 58 NS in one sitting.
'use client'

import { useMemo, useState } from 'react'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { IdofEntry } from '@/types/master-lists'
import { seedFromIdof } from '@/lib/post-proposals/seed'
import type { ProposalItem } from '@/lib/post-proposals/types'

export type SeedFromIdofDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  idofs: IdofEntry[]
  todayStr: string
  /** Codes the new posts must step over (held by deactivated posts). */
  takenCodes: string[]
  onAccept: (items: ProposalItem[], mode: 'replace' | 'append') => void
}

export function SeedFromIdofDialog({ open, onOpenChange, idofs, todayStr, takenCodes, onAccept }: SeedFromIdofDialogProps) {
  const [dsPrefix, setDsPrefix] = useState('DS')
  const [nsPrefix, setNsPrefix] = useState('NS')
  const [mode, setMode] = useState<'replace' | 'append'>('append')

  const preview = useMemo(
    () => seedFromIdof(idofs, todayStr, { codePrefix: { DS: dsPrefix || 'DS', NS: nsPrefix || 'NS' }, takenCodes }),
    [idofs, todayStr, dsPrefix, nsPrefix, takenCodes],
  )
  const dsCount = preview.filter(i => i.shift_filter === 'DS').length
  const nsCount = preview.filter(i => i.shift_filter === 'NS').length

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Seed posts from IDOF</DialogTitle>
          <DialogDescription>
            Generates one post per authorized permanent slot on each shift, using the busiest weekday from the
            detachment&apos;s IDOF ledger. Each post is marked active only on the days it is actually authorized.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-4">
          <label className="text-sm">
            <span className="text-zinc-600">Day-shift code prefix</span>
            <Input value={dsPrefix} onChange={e => setDsPrefix(e.target.value)} className={cn(TAP_MD, 'mt-1')} />
          </label>
          <label className="text-sm">
            <span className="text-zinc-600">Night-shift code prefix</span>
            <Input value={nsPrefix} onChange={e => setNsPrefix(e.target.value)} className={cn(TAP_MD, 'mt-1')} />
          </label>
        </div>

        <div className="rounded-md border border-zinc-200 bg-zinc-50 p-3 text-sm">
          <p className="font-medium text-zinc-900">Will generate {dsCount} day-shift + {nsCount} night-shift posts.</p>
          {preview.length === 0 ? (
            <p className="mt-1 text-zinc-500">No authorized permanent slots found on this detachment&apos;s IDOF ledger.</p>
          ) : (
            <div className="mt-2 max-h-40 overflow-y-auto rounded border border-zinc-200 bg-white p-2">
              <div className="flex flex-wrap gap-1">
                {preview.map(i => (
                  <span key={i.clientKey} className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[11px] text-zinc-700">
                    {i.post_code}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        <fieldset className="space-y-2 text-sm">
          <legend className="mb-1 text-zinc-600">If posts already exist in this draft</legend>
          <label className={cn('flex items-center gap-2', TAP_MD)}>
            {/* tap-ok: native radio — the wrapping <label> carries TAP_MD and forwards the tap */}
            <input type="radio" name="seed-mode" checked={mode === 'append'} onChange={() => setMode('append')} />
            Append — keep existing rows, add these after them
          </label>
          <label className={cn('flex items-center gap-2', TAP_MD)}>
            {/* tap-ok: native radio — the wrapping <label> carries TAP_MD and forwards the tap */}
            <input type="radio" name="seed-mode" checked={mode === 'replace'} onChange={() => setMode('replace')} />
            Replace — clear every row in this draft first
          </label>
        </fieldset>

        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            type="button" className={TAP_MD}
            disabled={preview.length === 0}
            onClick={() => { onAccept(preview, mode); onOpenChange(false) }}
          >
            Generate {preview.length} post{preview.length === 1 ? '' : 's'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
