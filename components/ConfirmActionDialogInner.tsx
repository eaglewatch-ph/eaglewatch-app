'use client'

// The AlertDialog body of ConfirmActionDialog. Lives in its own module so the
// Radix alert-dialog code is only fetched when a confirm first opens — import
// ConfirmActionDialog (the lazy wrapper), never this file directly.

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import { TAP_MD } from '@/lib/ui/tap-target'
import { dropRepeat, SOFT_DISABLED } from '@/lib/ui/soft-disabled'
import { cn } from '@/lib/utils'
// Type-only (erased): the wrapper owns the props type and imports this module lazily.
import type { ConfirmActionDialogProps } from './ConfirmActionDialog'

export default function ConfirmActionDialogInner({
  open, onOpenChange, title, description, confirmLabel, confirmVariant, pendingLabel, pending = false, softDisabled = false, confirmDisabled = false, ignoreKeyRepeat = false, secondary, children, cancelLabel = 'Cancel', hideCancel = false, hasDropdown = false, onConfirm,
  onCloseAutoFocus,
}: ConfirmActionDialogProps & {
  /** Radix restores focus only to a registered trigger; the wrapper has none, so it supplies this. */
  onCloseAutoFocus?: (e: Event) => void
}) {
  return (
    <AlertDialog open={open} onOpenChange={(o) => { if (!pending && !softDisabled) onOpenChange(o) }}>
      <AlertDialogContent
        className={hasDropdown ? 'max-h-none overflow-visible' : undefined}
        onCloseAutoFocus={onCloseAutoFocus}
        // Radix's Escape listener skips a default-prevented event, so a repeated Escape neither dismisses nor leaks to an outer layer.
        onEscapeKeyDown={ignoreKeyRepeat ? (e) => { if (e.repeat) e.preventDefault() } : undefined}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter>
          {!hideCancel && (
            <AlertDialogCancel
              disabled={pending}
              aria-disabled={softDisabled || undefined}
              // Radix closes through a composed onClick that skips itself when the event is default-prevented.
              onClick={softDisabled ? (e) => e.preventDefault() : undefined}
              onKeyDown={ignoreKeyRepeat ? dropRepeat : undefined}
              className={cn(TAP_MD, softDisabled && SOFT_DISABLED)}
            >
              {cancelLabel}
            </AlertDialogCancel>
          )}
          {secondary && (
            <AlertDialogAction
              variant="outline"
              disabled={pending}
              aria-disabled={softDisabled || undefined}
              onClick={(e) => { e.preventDefault(); if (!softDisabled) secondary.onSelect() }}
              onKeyDown={ignoreKeyRepeat ? dropRepeat : undefined}
              className={cn(TAP_MD, softDisabled && SOFT_DISABLED)}
            >
              {secondary.label}
            </AlertDialogAction>
          )}
          <AlertDialogAction
            variant={confirmVariant === 'destructive' ? 'destructive' : undefined}
            disabled={pending || confirmDisabled}
            aria-disabled={softDisabled || undefined}
            onClick={(e) => { e.preventDefault(); if (!softDisabled) onConfirm() }}
            onKeyDown={ignoreKeyRepeat ? dropRepeat : undefined}
            className={cn(TAP_MD, softDisabled && SOFT_DISABLED)}
          >
            {pending && pendingLabel ? pendingLabel : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
