"use client"

import * as React from "react"
import { Command as CommandPrimitive } from "cmdk"
import { SearchIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import { TAP_MD } from "@/lib/ui/tap-target"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"

function Command({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive>) {
  return (
    <CommandPrimitive
      data-slot="command"
      className={cn(
        "flex h-full w-full flex-col overflow-hidden rounded-md bg-popover text-popover-foreground",
        className
      )}
      {...props}
    />
  )
}

function CommandDialog({
  title = "Command Palette",
  description = "Search for a command to run...",
  children,
  className,
  showCloseButton = true,
  onCloseAutoFocus,
  onKeyDown,
  commandRef,
  onPointerMove,
  ...props
}: React.ComponentProps<typeof Dialog> & {
  title?: string
  description?: string
  className?: string
  showCloseButton?: boolean
  /** Radix composes this before its own handler; preventDefault() there stops
   *  its (unset) DialogTrigger focus so the caller can place focus itself. */
  onCloseAutoFocus?: (e: Event) => void
  /** Forwarded to cmdk's root. cmdk calls it BEFORE its own arrow/Enter
   *  handling and skips that handling when it calls preventDefault(). */
  onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>
  /** cmdk's root element (e.g. to send it a key it handles natively). */
  commandRef?: React.Ref<HTMLDivElement>
  /** Forwarded to cmdk's root; hovering a row is how a mouse moves the highlight. */
  onPointerMove?: React.PointerEventHandler<HTMLDivElement>
}) {
  return (
    <Dialog {...props}>
      <DialogContent
        className={cn(
          "overflow-hidden p-0",
          // The close button defaults to top-4 right-4, which is off the 48px (h-12) input row on a phone.
          // Pin it to the row instead — a 48px square flush top-right, so the icon centres on the input and
          // the tap target stays >= 44px at every width — and (below) reserve that room on the input.
          // CommandDialog's only consumer is the Cmd-K palette, so this is the shared behaviour, not a fork.
          showCloseButton && "[&>[data-slot=dialog-close]]:top-0 [&>[data-slot=dialog-close]]:right-0 [&>[data-slot=dialog-close]]:size-12",
          className
        )}
        showCloseButton={showCloseButton}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {/* Title/description live INSIDE DialogContent so Radix associates them
            with the portaled content (satisfies the a11y title requirement). */}
        <DialogHeader className="sr-only">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {/* shouldFilter={false}: the Cmd-K consumer (CmdKResults) does ALL
            filtering itself — server-side searchEmployees/searchDetachments
            (which match on city / client name / guard_code, not just the
            visible label) plus client-side page/command filtering. Leaving
            cmdk's built-in fuzzy filter on would re-score against each item's
            `value` and silently drop those server hits AND empty the `>`
            command mode (the `>` prefix isn't in any item value). */}
        <Command
          shouldFilter={false}
          onKeyDown={onKeyDown}
          ref={commandRef}
          onPointerMove={onPointerMove}
          className={cn(
            "**:data-[slot=command-input-wrapper]:h-12 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group]]:px-2 [&_[cmdk-group]:not([hidden])_~[cmdk-group]]:pt-0 [&_[cmdk-input-wrapper]_svg]:h-5 [&_[cmdk-input-wrapper]_svg]:w-5 [&_[cmdk-input]]:h-12 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-3 [&_[cmdk-item]_svg]:h-5 [&_[cmdk-item]_svg]:w-5",
            showCloseButton && "**:data-[slot=command-input-wrapper]:pr-12"
          )}
        >
          {children}
        </Command>
      </DialogContent>
    </Dialog>
  )
}

function CommandInput({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Input>) {
  return (
    <div
      data-slot="command-input-wrapper"
      className="flex h-9 items-center gap-2 border-b px-3"
    >
      <SearchIcon className="size-4 shrink-0 opacity-50" />
      <CommandPrimitive.Input
        data-slot="command-input"
        className={cn(
          "flex h-10 w-full rounded-md bg-transparent py-3 text-sm outline-hidden placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50",
          className
        )}
        {...props}
      />
    </div>
  )
}

function CommandList({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.List>) {
  return (
    <CommandPrimitive.List
      data-slot="command-list"
      className={cn(
        "max-h-[300px] scroll-py-1 overflow-x-hidden overflow-y-auto",
        className
      )}
      {...props}
    />
  )
}

function CommandEmpty({
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Empty>) {
  return (
    <CommandPrimitive.Empty
      data-slot="command-empty"
      className="py-6 text-center text-sm"
      {...props}
    />
  )
}

function CommandGroup({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Group>) {
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      className={cn(
        "overflow-hidden p-1 text-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

function CommandSeparator({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Separator>) {
  return (
    <CommandPrimitive.Separator
      data-slot="command-separator"
      className={cn("-mx-1 h-px bg-border", className)}
      {...props}
    />
  )
}

// `px-2 py-1.5` over a `text-sm` line is ~32px, with no size prop to raise it.
//
// The one call site today (`components/cmdk/CmdKItem.tsx`) renders inside
// `CommandDialog`, which overrides items to `py-3` ≈ 44px — so this is very
// nearly a no-op right now, and is here for the same reason the seven
// no-interactive-tag files are on QUEUE_SHELL_FILES: the next `<CommandItem>`
// someone adds outside that dialog is 32px, and the Cmd-K palette is reachable
// from a phone (`CmdKMobileTrigger` in the shell top bar).
function CommandItem({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Item>) {
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      className={cn(
        TAP_MD,
        "relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

function CommandShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="command-shortcut"
      className={cn(
        "ml-auto text-xs tracking-widest text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  Command,
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandShortcut,
  CommandSeparator,
}
