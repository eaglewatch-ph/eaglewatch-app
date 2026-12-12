'use client'

import { useId } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { headcountSummary } from '@/lib/master-sheet/headcount'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { HeadcountChip, HeadcountDetails } from './HeadcountBits'
import { MsChip } from './MsChip'
import { siteLabel, type PairingSuggestion } from './pairing-types'

/** The radio value that opens the shared detachment picker (the ranked candidates stay as quick choices). */
export const OTHER = '__other'

export type PairCardProps = {
  s: PairingSuggestion
  canEdit: boolean
  busy: boolean
  /** This card's own write is running ("Pairing…"). */
  pairing: boolean
  /** The result of the last write on THIS row (an error stays under the card it is about). */
  message: string | null
  /** The radio that is on: a candidate id, OTHER, or '' (none chosen yet: Pair stays off). */
  chosen: string
  /** The detachment the picker holds ('' = none) and its name, once picked. */
  otherId: string
  otherName: string
  reason: string
  skipping: boolean
  detailsOpen: boolean
  onChoose: (value: string) => void
  onOther: (d: { id: string; name?: string } | null) => void
  onReason: (value: string) => void
  onToggleSkipping: () => void
  onToggleDetails: () => void
  onPair: () => void
  onSkip: () => void
}

/** One sheet row to pair, as a single question: which app detachment is this? One radio per candidate, then "Another detachment…". */
export default function PairCard(p: PairCardProps) {
  const { s, canEdit, busy } = p
  const uid = useId()
  const picked = s.candidates.find((c) => c.id === p.chosen)
  const targetName = picked ? picked.name : p.otherName
  const target = p.chosen === OTHER ? p.otherId : p.chosen
  const view = picked?.headcount ?? null
  const reasonId = `${uid}-reason`
  const detailsId = `${uid}-details`
  const detailsBtn = view ? (
    <Button type="button" variant="ghost" size="sm" className={cn(TAP_MD, 'md:min-h-8')} aria-expanded={p.detailsOpen} aria-controls={detailsId} onClick={p.onToggleDetails}>
      Headcount details <ChevronDown aria-hidden="true" className={cn('transition-transform', p.detailsOpen && 'rotate-180')} />
    </Button>
  ) : null
  return (
    <li className="space-y-3 rounded-lg border bg-card p-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">{s.sheetName}</h3>
        {s.sheetName.includes('/') && <MsChip tone="info">Combined row</MsChip>}
        {s.confidence === 'exact' && <MsChip tone="success">Exact name match</MsChip>}
      </div>
      <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-medium">Which app detachment is this?</legend>
        <RadioGroup value={p.chosen} onValueChange={p.onChoose} aria-label={`Detachment for ${s.sheetName}`}>
          {s.candidates.map((c) => {
            const nameId = `${uid}-${c.id}-name`
            const noteId = `${uid}-${c.id}-note`
            return (
              <div key={c.id} className={cn('flex items-start gap-3 rounded-md border p-3', TAP_MD, p.chosen === c.id && 'border-primary')}>
                <RadioGroupItem value={c.id} id={`${uid}-${c.id}`} aria-labelledby={nameId} aria-describedby={c.headcount ? noteId : undefined} className="mt-0.5" />
                <label htmlFor={`${uid}-${c.id}`} className="grid min-w-0 flex-1 gap-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span id={nameId} className="font-medium">{siteLabel({ detachmentName: c.name, detail: c.detail })}</span>
                    <HeadcountChip view={c.headcount} />
                  </span>
                  {c.headcount && <span id={noteId} className="text-xs text-muted-foreground">{headcountSummary(c.headcount)}</span>}
                </label>
              </div>
            )
          })}
          {canEdit && (
            <div className={cn('rounded-md border p-3', TAP_MD, p.chosen === OTHER && 'border-primary')}>
              <div className="flex items-center gap-3">
                <RadioGroupItem value={OTHER} id={`${uid}-other`} />
                <label htmlFor={`${uid}-other`} className="font-medium">Another detachment…</label>
              </div>
              {p.chosen === OTHER && (
                <div className="mt-2 min-w-64">
                  <DetachmentPicker name={`pair-${s.sheetRowId}`} placeholder="Search detachment by name…" onChange={(d) => p.onOther(d ? { id: d.id, name: d.name } : null)} />
                </div>
              )}
            </div>
          )}
        </RadioGroup>
      </fieldset>
      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" className={cn(TAP_MD, 'md:min-h-8')} disabled={busy || !target} onClick={p.onPair}>
            {p.pairing ? 'Pairing…' : targetName ? `Pair with ${targetName}` : 'Pair'}
          </Button>
          <Button type="button" variant="ghost" size="sm" className={cn(TAP_MD, 'md:min-h-8')} aria-expanded={p.skipping} onClick={p.onToggleSkipping}>
            Not in the app…
          </Button>
          {detailsBtn}
        </div>
      )}
      {!canEdit && detailsBtn}
      {p.detailsOpen && view && <div id={detailsId}><HeadcountDetails view={view} /></div>}
      {canEdit && p.skipping && (
        <div className="space-y-2">
          <Label htmlFor={reasonId}>Why is it not in the app?</Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input id={reasonId} value={p.reason} onChange={(e) => p.onReason(e.target.value)} className={cn(TAP_MD, 'max-w-sm md:h-9')} />
            <Button type="button" variant="outline" size="sm" className={cn(TAP_MD, 'md:min-h-8')} disabled={busy || !p.reason.trim()} onClick={p.onSkip}>
              Save as not in the app
            </Button>
          </div>
        </div>
      )}
      {p.message && <p role="status" className="text-sm">{p.message}</p>}
    </li>
  )
}
