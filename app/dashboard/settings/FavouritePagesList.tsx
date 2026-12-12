'use client'

import { useEffect, useRef, useState } from 'react'
import { GripVertical, MoreHorizontal } from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useFavourites, useFavouriteActions } from '@/components/nav/FavouritesProvider'
import { navIcon } from '@/components/nav/nav-icons'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { useFavouriteShortcutLabel } from '@/lib/ui/platform'
import { cn } from '@/lib/utils'

/** Settings → Display → Sidebar → Favourite pages. Desktop drag reuses the
 *  native pattern of ColumnControls; the ⋯ menu is the touch, keyboard and
 *  single-pointer route (WCAG 2.5.7). Changes save at once. */
export default function FavouritePagesList() {
  const { favourites, persist } = useFavourites()
  const { move, remove } = useFavouriteActions()
  const shortcut = useFavouriteShortcutLabel()
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dropIndex, setDropIndex] = useState<number | null>(null)
  const last = favourites.length - 1
  const triggers = useRef(new Map<string, HTMLButtonElement>())
  const heading = useRef<HTMLHeadingElement>(null)
  // Remove unmounts the row that owns the menu, so Radix's focus-restore would
  // target a removed node and focus would fall to <body>. Remember where focus
  // should go (next row, else previous, else the heading) and apply it once the
  // row is gone.
  const focusAfter = useRef<string | null | undefined>(undefined)

  useEffect(() => {
    const target = focusAfter.current
    if (target === undefined) return
    focusAfter.current = undefined
    const el = target === null ? heading.current : triggers.current.get(target)
    el?.focus()
  }, [favourites])

  const removeAndKeepFocus = (idx: number) => {
    focusAfter.current = (favourites[idx + 1] ?? favourites[idx - 1])?.href ?? null
    remove(favourites[idx].href)
  }

  return (
    <div>
      <h3 ref={heading} tabIndex={-1} className="text-xs font-medium text-slate-600 mb-1.5 focus:outline-none">Favourite pages</h3>
      {favourites.length === 0 ? (
        // Viewing as someone else: the note below is the whole story — the hint would invite an action they cannot take.
        persist && <p className="text-xs text-slate-500">Use ☆ beside a page&apos;s title, or press {shortcut} on a page in Cmd-K, to pin it here.</p>
      ) : (
        <ul className="divide-y divide-slate-100 rounded-md border border-slate-200">
          {favourites.map((f, idx) => (
            <li
              key={f.href}
              draggable={persist}
              onDragStart={(e) => {
                // Firefox starts no native drag without a payload.
                if (e.dataTransfer) { e.dataTransfer.setData('text/plain', f.href); e.dataTransfer.effectAllowed = 'move' }
                setDragIndex(idx); setDropIndex(null)
              }}
              onDragOver={(e) => { if (dragIndex === null) return; e.preventDefault(); setDropIndex(idx) }}
              onDragEnd={() => { setDragIndex(null); setDropIndex(null) }}
              onDrop={() => {
                if (dragIndex !== null && dragIndex !== idx) move(favourites[dragIndex].href, idx)
                setDragIndex(null); setDropIndex(null)
              }}
              className={cn(
                'flex items-center gap-2 px-2 text-sm text-slate-700',
                TAP_MD,
                // Whole row drags (md+ only, like the grip); the ⋯ button keeps its own cursor.
                persist && 'md:cursor-grab md:active:cursor-grabbing',
                dropIndex === idx && dragIndex !== null && dragIndex !== idx && 'bg-blue-50',
              )}
            >
              {persist && <GripVertical className="hidden md:block size-4 shrink-0 cursor-grab text-slate-300" aria-hidden="true" />}
              <span className="w-5 h-5 shrink-0 text-slate-500">{navIcon(f.icon)}</span>
              <span className="flex-1 truncate">{f.label}</span>
              {persist && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      ref={(el) => { if (el) triggers.current.set(f.href, el); else triggers.current.delete(f.href) }}
                      type="button"
                      aria-label={`${f.label} actions`}
                      className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center rounded text-slate-500 hover:bg-slate-100 md:cursor-default')}
                    >
                      <MoreHorizontal className="size-4" aria-hidden="true" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    // The row is about to unmount: don't let Radix restore focus to the removed trigger (see focusAfter).
                    onCloseAutoFocus={(e) => { if (focusAfter.current !== undefined) e.preventDefault() }}
                  >
                    <DropdownMenuItem disabled={idx === 0} onSelect={() => move(f.href, idx - 1)}>Move up</DropdownMenuItem>
                    <DropdownMenuItem disabled={idx === last} onSelect={() => move(f.href, idx + 1)}>Move down</DropdownMenuItem>
                    <DropdownMenuItem disabled={idx === 0} onSelect={() => move(f.href, 0)}>Move to top</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => removeAndKeepFocus(idx)}>Remove</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </li>
          ))}
        </ul>
      )}
      {!persist && <p className="mt-1.5 text-xs text-slate-500">Not available while viewing as someone else.</p>}
    </div>
  )
}
