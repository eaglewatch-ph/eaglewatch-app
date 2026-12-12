'use client'

import type { KeyboardEvent, ReactNode } from 'react'
import { Check, Lock, Pencil, Trash2, X } from 'lucide-react'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import type { ManagedOption } from '@/lib/option-lists/types'

const LOCKED_TITLE = 'Used by name in reports — can’t be renamed or deleted'

/** The row's small icon buttons: one class string, one place (`tone` picks the colour). */
function IconButton({
  label,
  tone,
  disabled,
  onClick,
  children,
}: {
  label: string
  tone: string
  disabled: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex items-center justify-center px-2 ${tone} hover:bg-gray-50 disabled:opacity-50 ${TAP_ICON_MD}`}
    >
      {children}
    </button>
  )
}

/**
 * One entry of the ManagedCombobox listbox: the option button with its count and lock glyph, the
 * Rename / Delete icons, or, while it is being renamed, the inline editor with Save / Cancel.
 */
export function ManagedRow({
  option,
  optionDomId,
  highlighted,
  selected,
  editing,
  editText,
  busy,
  canRename,
  canDelete,
  onEditText,
  onEditKeyDown,
  onHover,
  onPick,
  onStartRename,
  onStartDelete,
  onCommitRename,
  onCancelRename,
}: {
  option: ManagedOption
  /** The id the search box's aria-activedescendant points at. */
  optionDomId: string
  highlighted: boolean
  selected: boolean
  editing: boolean
  editText: string
  busy: boolean
  /** The host lets this user rename (a locked option never shows the icons either way). */
  canRename: boolean
  canDelete: boolean
  onEditText: (text: string) => void
  onEditKeyDown: (e: KeyboardEvent<HTMLInputElement>, option: ManagedOption) => void
  onHover: () => void
  onPick: (option: ManagedOption) => void
  onStartRename: (option: ManagedOption) => void
  onStartDelete: (option: ManagedOption) => void
  onCommitRename: (option: ManagedOption) => void
  onCancelRename: () => void
}) {
  const o = option
  return (
    <div role="presentation" className="flex items-center">
      {editing ? (
        <>
          <input
            autoFocus
            aria-label={`New name for ${o.label}`}
            value={editText}
            onChange={(e) => onEditText(e.target.value)}
            onKeyDown={(e) => onEditKeyDown(e, o)}
            disabled={busy}
            className={`min-w-0 flex-1 mx-2 my-1 text-base md:text-sm border border-gray-300 rounded-md px-2 py-1.5 text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-400 ${TAP_MD}`}
          />
          <IconButton label={`Save new name for ${o.label}`} tone="text-green-700" disabled={busy} onClick={() => onCommitRename(o)}>
            <Check aria-hidden className="size-4" />
          </IconButton>
          <IconButton label={`Cancel renaming ${o.label}`} tone="text-gray-500" disabled={busy} onClick={onCancelRename}>
            <X aria-hidden className="size-4" />
          </IconButton>
        </>
      ) : (
        <>
          <button
            id={optionDomId}
            role="option"
            aria-selected={selected}
            type="button"
            disabled={busy}
            onMouseEnter={onHover}
            onClick={() => onPick(o)}
            className={`flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-sm disabled:opacity-50 ${TAP_MD} ${
              highlighted ? 'bg-blue-50' : ''
            } ${selected ? 'font-medium text-blue-700' : 'text-gray-700'}`}
          >
            <span className="truncate">{o.label}</span>
            {o.count != null && (
              <span className="ml-auto shrink-0 text-xs tabular-nums text-gray-400">{o.count.toLocaleString('en-PH')}</span>
            )}
          </button>
          {o.locked && (
            <span
              role="img"
              aria-label={LOCKED_TITLE}
              title={LOCKED_TITLE}
              className="inline-flex shrink-0 items-center px-2 text-gray-400"
            >
              <Lock aria-hidden className="size-3.5" />
            </span>
          )}
          {!o.locked && (canRename || canDelete) && (
            <>
              {canRename && (
                <IconButton label={`Rename ${o.label}`} tone="text-gray-500" disabled={busy} onClick={() => onStartRename(o)}>
                  <Pencil aria-hidden className="size-4" />
                </IconButton>
              )}
              {canDelete && (
                <IconButton label={`Delete ${o.label}`} tone="text-red-600" disabled={busy} onClick={() => onStartDelete(o)}>
                  <Trash2 aria-hidden className="size-4" />
                </IconButton>
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}
