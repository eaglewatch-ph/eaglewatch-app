'use client'

import { Fragment, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { PhtDate } from '@/components/datetime/PhtDate'
import { headcountSummary } from '@/lib/master-sheet/headcount'
import type { MsShow } from '@/lib/master-sheet/page-params'
import { useIsMobile } from '@/lib/use-is-mobile'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import ActionMenu, { type MenuEntry } from './ActionMenu'
import FilterChips from './FilterChips'
import { HeadcountChip, HeadcountDetails } from './HeadcountBits'
import { MsChip } from './MsChip'
import MsListCard from './MsListCard'
import { siteLabel, type PairingActions, type SettledLink } from './pairing-types'
import { usePairingActions } from './usePairingActions'

export type PairedTabProps = {
  canEdit: boolean
  /** ONE page of the paired and skipped rows. */
  settled: SettledLink[]
  show: MsShow
  actions: PairingActions
  onDone?: () => void
}

const SHOW_OPTIONS: { value: MsShow; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'needs-site', label: 'Needs another site' },
  { value: 'skipped', label: 'Skipped' },
  { value: 'differs', label: 'Headcount differs' },
]

type Site = SettledLink['sites'][number]

/** How one site was paired: "Automatic" with its check state, or "By hand". */
function How({ site }: { site: Site }) {
  if (!site.auto) return <MsChip tone="neutral">By hand</MsChip>
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <MsChip tone="neutral">Automatic</MsChip>
      {site.checkedAt
        ? <span className="text-xs text-muted-foreground">checked <PhtDate instant={site.checkedAt} />{site.checkedByName ? ` by ${site.checkedByName}` : ''}</span>
        : <span className="text-xs text-muted-foreground">not checked yet</span>}
    </span>
  )
}

export default function PairedTab({ canEdit, settled, show, actions, onDone }: PairedTabProps) {
  const { busy, message, run, sendBack } = usePairingActions(actions, onDone)
  const { writeParams } = useUrlParams()
  const mobile = useIsMobile()
  const [open, setOpen] = useState<Record<string, boolean>>({})
  // The "Add another site" picker is open for one paired row at a time; it mounts empty, so a closed one forgets its pick.
  const [adding, setAdding] = useState<string | null>(null)
  const [addPick, setAddPick] = useState('')
  // The add picker belongs to a paired row on screen: when that row has no site any more (its last one was removed) or has left the page, the picker is gone,
  // and so is what it held, or the row would come back paired again with an empty picker and an enabled "Add site" that submits the old pick.
  if (adding !== null && !settled.some((l) => l.sheetRowId === adding && l.sites.length > 0)) {
    setAdding(null)
    setAddPick('')
  }
  // The table and the card layouts mount different pickers: crossing the breakpoint remounts the picker empty, so the pick it held goes with it.
  const [wasMobile, setWasMobile] = useState(mobile)
  if (wasMobile !== mobile) {
    setWasMobile(mobile)
    setAddPick('')
  }

  const entries = (l: SettledLink): MenuEntry[] => {
    if (!canEdit) return []
    const out: MenuEntry[] = []
    if (l.sites.length === 0) out.push({ key: 'undo-skip', label: 'Undo skip', ariaLabel: `Undo skip for ${l.sheetName}`, onSelect: () => void run(() => actions.unpair(l.sheetRowId, null, l.skipReason)) })
    for (const site of l.sites) {
      if (site.auto && site.checkedAt && site.linkId) {
        const checkedAt = site.checkedAt
        const linkId = site.linkId
        out.push({ key: `back-${site.detachmentId}`, label: l.sites.length > 1 ? `Send back to review: ${siteLabel(site)}` : 'Send back to review', ariaLabel: `Send back to review: ${siteLabel(site)} for ${l.sheetName}`,
          onSelect: () => void sendBack({ linkId, sheetRowId: l.sheetRowId, detachmentId: site.detachmentId }, checkedAt) })
      }
    }
    if (l.sites.length > 0) out.push({ key: 'add', label: 'Add another site', ariaLabel: `Add another site to ${l.sheetName}`, onSelect: () => { setAdding(l.sheetRowId); setAddPick('') } })
    for (const site of l.sites) out.push({ key: `remove-${site.detachmentId}`, label: `Remove ${siteLabel(site)}`, ariaLabel: `Remove ${siteLabel(site)} from ${l.sheetName}`, destructive: true, onSelect: () => void run(() => actions.unpair(l.sheetRowId, site.detachmentId, null)) })
    return out
  }

  const addRow = (l: SettledLink) => (
    <div className="flex flex-wrap items-center gap-2">
      <div className="min-w-64"><DetachmentPicker name={`add-${l.sheetRowId}`} placeholder="Search the other site by name…" onChange={(d) => setAddPick(d?.id ?? '')} /></div>
      <Button type="button" variant="outline" size="sm" className={cn(TAP_MD, 'md:min-h-8')} disabled={busy || !addPick} aria-label={`Add site to ${l.sheetName}`}
        onClick={() => void run(async () => { const res = await actions.addSite(l.sheetRowId, addPick); if ('ok' in res) { setAdding(null); setAddPick('') } return res })}>
        Add site
      </Button>
      <Button type="button" variant="ghost" size="sm" className={cn(TAP_MD, 'md:min-h-8')} disabled={busy} onClick={() => { setAdding(null); setAddPick('') }}>Cancel</Button>
    </div>
  )

  return (
    <div className="space-y-3">
      <FilterChips label="Show" value={show} options={SHOW_OPTIONS} onChange={(v) => writeParams((sp) => { if (v === 'all') sp.delete('show'); else sp.set('show', v); sp.set('page', '1') }, { push: true })} />
      {message && <p role="status" className="text-sm">{message}</p>}
      {settled.length === 0 ? null : mobile ? (
        <ul className="space-y-2">
          {settled.map((l) => (
            <MsListCard key={l.sheetRowId} title={l.sheetName} label={l.sheetName}
              chips={<>{l.sites.length === 0 ? <MsChip tone="neutral">Skipped</MsChip> : <HeadcountChip view={l.headcount} />}{l.combinedHint && <MsChip tone="warning">Needs another site</MsChip>}</>}
              fact={l.sites.length === 0 ? `Skipped: ${l.skipReason ?? ''}` : l.sites.map(siteLabel).join(' · ')}
              actions={<ActionMenu label={l.sheetName} items={entries(l)} disabled={busy} />}
              extra={adding === l.sheetRowId ? addRow(l) : undefined}
              details={<>
                {l.combinedHint && <p className="text-amber-900">Combined row — add the other sites?</p>}
                {l.sites.map((site) => <div key={site.detachmentId} className="space-y-1"><div>{siteLabel(site)}</div><How site={site} /></div>)}
                {l.sites.length > 0 && l.headcount && <><p className="text-xs text-muted-foreground">{headcountSummary(l.headcount)}</p><HeadcountDetails view={l.headcount} /></>}
              </>} />
          ))}
        </ul>
      ) : (
        <Table>
          <TableHeader>
            <TableRow><TableHead>Sheet row</TableHead><TableHead>App detachment</TableHead><TableHead>Headcount</TableHead><TableHead>How</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {settled.map((l) => (
              <Fragment key={l.sheetRowId}>
                <TableRow>
                  <TableCell className="font-medium whitespace-normal">{l.sheetName}</TableCell>
                  <TableCell className="whitespace-normal">
                    {l.sites.length === 0 ? <span className="text-muted-foreground">—</span> : l.sites.map((site) => <div key={site.detachmentId}>{siteLabel(site)}</div>)}
                    {l.combinedHint && <div className="text-xs text-amber-900">Combined row — add the other sites?</div>}
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    {l.sites.length > 0 && l.headcount ? (
                      <div className="space-y-1">
                        <HeadcountChip view={l.headcount} />
                        <div className="text-xs text-muted-foreground">{headcountSummary(l.headcount)}</div>
                        <Button type="button" variant="ghost" size="xs" className={TAP_MD} aria-expanded={open[l.sheetRowId] === true} aria-label={`Headcount details for ${l.sheetName}`}
                          onClick={() => setOpen((o) => ({ ...o, [l.sheetRowId]: !o[l.sheetRowId] }))}>
                          Headcount details <ChevronDown aria-hidden="true" className={cn('transition-transform', open[l.sheetRowId] && 'rotate-180')} />
                        </Button>
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    {l.sites.length === 0
                      ? <span className="inline-flex flex-wrap items-center gap-1"><MsChip tone="neutral">Skipped</MsChip><span className="text-xs text-muted-foreground">{l.skipReason ?? ''}</span></span>
                      : l.sites.map((site) => <div key={site.detachmentId}><How site={site} /></div>)}
                  </TableCell>
                  <TableCell><div className="flex justify-end"><ActionMenu label={l.sheetName} items={entries(l)} disabled={busy} /></div></TableCell>
                </TableRow>
                {adding === l.sheetRowId && <TableRow><TableCell colSpan={5} className="whitespace-normal">{addRow(l)}</TableCell></TableRow>}
                {open[l.sheetRowId] === true && l.headcount && <TableRow><TableCell colSpan={5} className="whitespace-normal"><HeadcountDetails view={l.headcount} /></TableCell></TableRow>}
              </Fragment>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  )
}
