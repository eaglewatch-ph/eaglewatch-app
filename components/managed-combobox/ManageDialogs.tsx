'use client'

import { useState } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import SearchableSelect from '@/components/SearchableSelect'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { ManagedOption } from '@/lib/option-lists/types'

export type DialogState =
  | { kind: 'rename' | 'merge'; option: ManagedOption; newLabel: string; target?: ManagedOption }
  | { kind: 'delete'; option: ManagedOption }
  | { kind: 'blocked'; option: ManagedOption; usage: number }

export const recordCount = (n: number) => (n === 1 ? '1 record' : `${n} records`)

/**
 * Called as a confirm button starts a write: the button is about to be disabled, and a browser drops focus from a
 * control that becomes disabled, so focus moves to the dialog itself (Radix makes it focusable; it holds the trap).
 */
function holdDialogFocus(e: { currentTarget: HTMLElement }) {
  e.currentTarget.closest<HTMLElement>('[role="alertdialog"]')?.focus()
}

function usageText(n: number, usageLabel?: string) {
  return usageLabel ? `${recordCount(n)} (${usageLabel})` : recordCount(n)
}

/**
 * The blocked-delete body. Its own component so the picked merge target resets
 * whenever a different option is blocked (it is keyed on the option id).
 */
function BlockedBody({
  state,
  options,
  usageLabel,
  pending,
  canMerge,
  onMergeInto,
}: {
  state: Extract<DialogState, { kind: 'blocked' }>
  options: ManagedOption[]
  usageLabel?: string
  pending: boolean
  canMerge: boolean
  onMergeInto: (target: ManagedOption) => void
}) {
  const [targetId, setTargetId] = useState('')
  const target = options.find((o) => o.id === targetId) ?? null
  const choices = options
    .filter((o) => o.id !== state.option.id)
    .map((o) => ({ value: o.id, label: o.label, count: o.count }))
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>Can’t delete “{state.option.label}”</AlertDialogTitle>
        <AlertDialogDescription>
          “{state.option.label}” is used by {usageText(state.usage, usageLabel)}, so it can’t be deleted.
          {canMerge ? ' Merge it into another entry instead — those records will change to the entry you pick.' : ''}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {canMerge && (
        <SearchableSelect
          ariaLabel="Merge into"
          placeholder="Merge into…"
          value={targetId}
          onChange={setTargetId}
          options={choices}
        />
      )}
      <AlertDialogFooter>
        <AlertDialogCancel type="button" disabled={pending} className={TAP_MD}>
          Cancel
        </AlertDialogCancel>
        {canMerge && (
          <AlertDialogAction
            type="button"
            disabled={pending || !target}
            onClick={(e) => {
              e.preventDefault()
              if (!target) return
              holdDialogFocus(e)
              onMergeInto(target)
            }}
            className={TAP_MD}
          >
            Merge
          </AlertDialogAction>
        )}
      </AlertDialogFooter>
    </>
  )
}

export function ManageDialog({
  state,
  options,
  usageLabel,
  pending,
  canMerge = true,
  onCancel,
  onCloseAutoFocus,
  onConfirmRename,
  onConfirmDelete,
  onMergeInto,
}: {
  state: DialogState | null
  options: ManagedOption[] // for the Merge-into picker
  usageLabel?: string
  pending: boolean
  /** False when the host gave no onRename, so a blocked delete has nothing to merge with. */
  canMerge?: boolean
  onCancel: () => void
  /** Where focus goes when the dialog closes (the host passes its trigger). */
  onCloseAutoFocus?: (e: Event) => void
  onConfirmRename: () => void // rename / merge
  onConfirmDelete: () => void
  onMergeInto: (target: ManagedOption) => void
}) {
  return (
    <AlertDialog
      open={state !== null}
      onOpenChange={(o) => {
        // Radix would close on Escape / overlay click; ignore that mid-write.
        if (!o && !pending) onCancel()
      }}
    >
      {/* With the Merge-into list inside, the dialog does not scroll: the list drops past the dialog's edge and would be cut off. */}
      <AlertDialogContent size="sm" className={state?.kind === 'blocked' && canMerge ? 'max-h-none overflow-visible' : undefined} onCloseAutoFocus={onCloseAutoFocus}>
        {state && (state.kind === 'rename' || state.kind === 'merge') && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {state.kind === 'merge'
                  ? `Merge “${state.option.label}” into “${state.target?.label ?? state.newLabel}”?`
                  : `Rename “${state.option.label}” to “${state.newLabel}”?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {state.kind === 'merge'
                  ? `${usageText(state.option.count ?? 0, usageLabel)} will change to “${state.target?.label ?? state.newLabel}”, and “${state.option.label}” will be removed from the list.`
                  : `${usageText(state.option.count ?? 0, usageLabel)} will be updated.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel type="button" disabled={pending} className={TAP_MD}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                type="button"
                disabled={pending}
                onClick={(e) => {
                  e.preventDefault()
                  holdDialogFocus(e)
                  onConfirmRename()
                }}
                className={TAP_MD}
              >
                {state.kind === 'merge' ? 'Merge' : 'Rename'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        )}
        {state && state.kind === 'delete' && (
          <>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete “{state.option.label}”?</AlertDialogTitle>
              <AlertDialogDescription>
                No records use it, so nothing else changes. It will be removed from the list.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel type="button" disabled={pending} className={TAP_MD}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                type="button"
                disabled={pending}
                onClick={(e) => {
                  e.preventDefault()
                  holdDialogFocus(e)
                  onConfirmDelete()
                }}
                className={TAP_MD}
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </>
        )}
        {state && state.kind === 'blocked' && (
          <BlockedBody
            key={state.option.id}
            state={state}
            options={options}
            usageLabel={usageLabel}
            pending={pending}
            canMerge={canMerge}
            onMergeInto={onMergeInto}
          />
        )}
      </AlertDialogContent>
    </AlertDialog>
  )
}
