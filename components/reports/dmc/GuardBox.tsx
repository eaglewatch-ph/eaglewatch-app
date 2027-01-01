'use client'

// One box per guard on the Sound-off pages: "This duty" (the sound-off card) and "UIR". A third tab (History) fits later.
import { useRef, useState } from 'react'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PhtDate } from '@/components/datetime/PhtDate'
import type { UirMark } from '@/app/dashboard/reports/securityassistant/_shared/soundoff-board-types'
import SoundoffCellCard, { type CardCloseState, type SoundoffCellTarget, type ViewerContext } from './SoundoffCellCard'
import GuardUirTab from './GuardUirTab'

export type GuardBoxProps = {
  target: SoundoffCellTarget
  storeId: string
  storeName: string
  shiftLabel: string
  /** The duty's UIR date and mark; null = no duty line (a day off, say). */
  uir: UirMark | null
  client: 'mcdonalds' | 'planet-sports'
  /** SA or admin tier. False = no UIR tab at all. */
  canSeeUir: boolean
  phone: string | null
  initialTab?: 'duty' | 'uir'
  layout: 'phone' | 'laptop'
  revalidatePath: string
  /** File End on ONE open Start: its sound-off id. */
  closesStartId?: string
  /** The shift a new filing starts on: the board shift the box was opened from. */
  formShift?: 'DS' | 'NS'
  /** The board already calls this guard's day short: the UIR tab says so too. */
  uirShort?: boolean
  /** refresh = the page behind must re-read (something was saved, or the card could not load). */
  onClose: (refresh: boolean) => void
  /** Who is looking, for the card's buttons. */
  viewer?: ViewerContext
  /** Which side of the duty the card opens on. */
  dutySide?: 'start' | 'end'
  /** False = the create action would refuse this guard's day: the card offers no Create. */
  canFile?: boolean
}

export default function GuardBox({
  target, storeId, storeName, shiftLabel, uir, client, canSeeUir, phone, initialTab = 'duty', layout,
  revalidatePath, closesStartId, onClose, viewer, dutySide, canFile, formShift, uirShort,
}: GuardBoxProps) {
  const [tab, setTab] = useState<string>(canSeeUir ? initialTab : 'duty')
  const cardState = useRef<CardCloseState>({ pending: false, refresh: false })
  // The sheet has no trigger element of its own, so focus is sent back to whatever opened the box.
  const [opener] = useState(() => (typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)))

  // Escape, the backdrop and the close button all come here. A write in flight keeps the box open.
  function close() {
    if (!cardState.current.pending) onClose(cardState.current.refresh)
  }

  const card = (
    // The card's few 10-11 px marks (flags, "Pending", photo badges) read at 12 px in the box.
    <div className="[&_.rounded]:text-xs [&_.uppercase]:text-xs">
      <SoundoffCellCard
        target={target}
        revalidatePath={revalidatePath}
        onClose={onClose}
        hideDtrFooter
        initialTab={dutySide}
        viewer={viewer}
        closesStartId={closesStartId}
        formShift={formShift}
        canFile={canFile}
        inBox={(state) => { cardState.current = state }}
      />
    </div>
  )

  return (
    <Sheet open onOpenChange={(open) => { if (!open) close() }}>
      <SheetContent
        side={layout === 'phone' ? 'bottom' : 'right'}
        className={layout === 'phone' ? 'max-h-[90dvh] gap-0 overflow-y-auto rounded-t-2xl' : 'w-full gap-0 overflow-y-auto sm:max-w-xl'}
        onCloseAutoFocus={(e) => { e.preventDefault(); opener?.focus() }}
      >
        <SheetHeader className="border-b pr-16">
          <SheetTitle className="break-words">{target.guardName}</SheetTitle>
          <SheetDescription className="break-words">
            {storeName} · {shiftLabel} · <PhtDate ymd={target.workDate} />
          </SheetDescription>
        </SheetHeader>
        {canSeeUir ? (
          <Tabs value={tab} onValueChange={setTab} className="gap-0">
            <TabsList className="mx-4 mt-3 w-auto self-stretch">
              <TabsTrigger value="duty">This duty</TabsTrigger>
              <TabsTrigger value="uir">UIR</TabsTrigger>
            </TabsList>
            {/* Stays mounted, so a half-typed edit survives a look at the UIR tab. */}
            <TabsContent value="duty" forceMount className="data-[state=inactive]:hidden">{card}</TabsContent>
            <TabsContent value="uir">
              <GuardUirTab guardId={target.guardId} storeId={storeId} date={uir?.date ?? target.workDate} uir={uir} client={client} shiftLabel={shiftLabel} phone={phone} boardShort={uirShort} />
            </TabsContent>
          </Tabs>
        ) : card}
      </SheetContent>
    </Sheet>
  )
}
