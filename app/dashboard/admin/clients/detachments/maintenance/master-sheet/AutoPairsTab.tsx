'use client'

import { Fragment, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { PhtDate } from '@/components/datetime/PhtDate'
import { headcountSummary } from '@/lib/master-sheet/headcount'
import { useIsMobile } from '@/lib/use-is-mobile'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import ActionMenu from './ActionMenu'
import { HeadcountChip, HeadcountDetails } from './HeadcountBits'
import MsListCard from './MsListCard'
import { siteLabel, type AutoPairedLink, type AutoPairRef, type PairingActions } from './pairing-types'
import { usePairingActions } from './usePairingActions'

export type AutoPairsTabProps = {
  canEdit: boolean
  /** ONE page of the automatic pairs nobody has checked yet. */
  autoPaired: AutoPairedLink[]
  /** Every unchecked automatic pair on every page: what "Mark all N as checked" sends. */
  autoAllRefs: AutoPairRef[]
  actions: PairingActions
  onDone?: () => void
}

const ref = (a: AutoPairedLink): AutoPairRef => ({ linkId: a.linkId, sheetRowId: a.sheetRowId, detachmentId: a.detachmentId })

export default function AutoPairsTab({ canEdit, autoPaired, autoAllRefs, actions, onDone }: AutoPairsTabProps) {
  const { busy, message, run, markChecked } = usePairingActions(actions, onDone)
  const mobile = useIsMobile()
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const menu = (a: AutoPairedLink) => (canEdit
    ? [{ key: 'unpair', label: 'Unpair', ariaLabel: `Unpair ${siteLabel(a)} from ${a.sheetName}`, onSelect: () => void run(() => actions.unpair(a.sheetRowId, a.detachmentId, null)), destructive: true }]
    : [])
  const looksRight = (a: AutoPairedLink) => (canEdit && (
    <Button type="button" variant="outline" size="sm" className={cn(TAP_MD, 'md:min-h-8')} disabled={busy} aria-label={`Looks right: ${siteLabel(a)} for ${a.sheetName}`} onClick={() => void markChecked([ref(a)])}>
      Looks right
    </Button>
  ))
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-3xl text-sm text-muted-foreground">These matched by exact name. Press Looks right when a pair is correct; Unpair a wrong one (it won&apos;t be paired again).</p>
        {canEdit && autoAllRefs.length > 0 && (
          <Button type="button" variant="outline" className={cn(TAP_MD, 'md:min-h-9')} disabled={busy} onClick={() => void markChecked(autoAllRefs)}>
            Mark all {autoAllRefs.length} as checked
          </Button>
        )}
      </div>
      {message && <p role="status" className="text-sm">{message}</p>}
      {mobile ? (
        <ul className="space-y-2">
          {autoPaired.map((a) => (
            <MsListCard key={a.linkId} title={a.sheetName} label={a.sheetName} chips={<HeadcountChip view={a.headcount} />}
              fact={<>Paired <PhtDate instant={a.pairedAt} /></>}
              actions={<>{looksRight(a)}<ActionMenu label={a.sheetName} items={menu(a)} disabled={busy} /></>}
              details={<><p>{siteLabel(a)}</p>{a.headcount && <p className="text-xs text-muted-foreground">{headcountSummary(a.headcount)}</p>}<HeadcountDetails view={a.headcount} /></>} />
          ))}
        </ul>
      ) : (
        <Table>
          <TableHeader>
            <TableRow><TableHead>Sheet row</TableHead><TableHead>App detachment</TableHead><TableHead>Headcount</TableHead><TableHead>Paired on</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {autoPaired.map((a) => (
              <Fragment key={a.linkId}>
                <TableRow>
                  <TableCell className="font-medium">{a.sheetName}</TableCell>
                  <TableCell className="whitespace-normal">
                    <div>{a.detachmentName}</div>
                    {a.detail && <div className="text-xs text-muted-foreground">{a.detail}</div>}
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    {a.headcount ? (
                      <div className="space-y-1">
                        <HeadcountChip view={a.headcount} />
                        <div className="text-xs text-muted-foreground">{headcountSummary(a.headcount)}</div>
                        <Button type="button" variant="ghost" size="xs" className={TAP_MD} aria-expanded={open[a.linkId] === true} aria-label={`Headcount details for ${a.sheetName}`}
                          onClick={() => setOpen((o) => ({ ...o, [a.linkId]: !o[a.linkId] }))}>
                          Headcount details <ChevronDown aria-hidden="true" className={cn('transition-transform', open[a.linkId] && 'rotate-180')} />
                        </Button>
                      </div>
                    ) : <span className="text-xs text-muted-foreground">Nothing to compare</span>}
                  </TableCell>
                  <TableCell><PhtDate instant={a.pairedAt} /></TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-1">
                      {looksRight(a)}
                      <ActionMenu label={a.sheetName} items={menu(a)} disabled={busy} />
                    </div>
                  </TableCell>
                </TableRow>
                {open[a.linkId] === true && a.headcount && (
                  <TableRow><TableCell colSpan={5} className="whitespace-normal"><HeadcountDetails view={a.headcount} /></TableCell></TableRow>
                )}
              </Fragment>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  )
}
