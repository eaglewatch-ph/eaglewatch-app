'use client'

// The side panel for one item: from the bottom on a phone, beside the list from md up.

import type { ReactNode } from 'react'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { cn } from '@/lib/utils'

export default function OneItemSheet({ title, description, onClose, wide, children }: {
  title: string
  description: ReactNode
  onClose: () => void
  /** A table inside needs the room. */
  wide?: boolean
  children: ReactNode
}) {
  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose() }}>
      <SheetContent
        side="right"
        className={cn(
          'w-full gap-0 overflow-y-auto',
          wide ? 'sm:max-w-3xl' : 'sm:max-w-md',
          'max-md:inset-x-0 max-md:top-auto max-md:bottom-0 max-md:h-auto max-md:max-h-[92dvh] max-md:w-full max-md:!max-w-none max-md:border-t max-md:border-l-0 max-md:pb-[env(safe-area-inset-bottom)]',
        )}
      >
        <SheetHeader className="pr-14">
          <SheetTitle className="break-words">{title}</SheetTitle>
          <SheetDescription>{description}</SheetDescription>
        </SheetHeader>
        <div className="space-y-4 px-4 pb-4">{children}</div>
      </SheetContent>
    </Sheet>
  )
}
