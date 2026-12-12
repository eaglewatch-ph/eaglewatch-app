'use client'

import { useRef, useTransition } from 'react'
import { toast } from 'sonner'
import { useNavGroupMemory, useNavGroupState } from '@/components/nav/NavGroupMemory'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import FavouritePagesList from './FavouritePagesList'

const UNDO_TOAST_MS = 10_000
const TOAST_ID = 'sidebar-reset'
// Sonner merges an update over the toast already shown under this id, so every update that is NOT the Undo toast must
// clear the old Undo action (and its 10 s duration) explicitly — else a later toast keeps offering a stale snapshot.
const PLAIN = { id: TOAST_ID, action: undefined, duration: undefined } as const

/** Display → Sidebar. Acts at once (not part of the Display form's Save):
 *  the live sidebar shares this state, so a change shows there immediately. */
export default function SidebarSettings() {
  const { savedLabels, persist } = useNavGroupState()
  const { reset, restore } = useNavGroupMemory()
  const [pending, startTransition] = useTransition()
  // The Undo toast outlives this render: read persist at click time (view-as may have started since).
  const persistRef = useRef(persist)
  persistRef.current = persist

  const onUndo = (previous: string[]) => {
    if (!persistRef.current) { toast.error('Not available while viewing as someone else.', PLAIN); return }
    void restore(previous).then((r) => {
      if (r.ok) toast.success('Sidebar restored.', PLAIN)
      else toast.error(r.error ?? 'Could not restore the sidebar', PLAIN)
    })
  }

  const onReset = () => {
    startTransition(async () => {
      let previous: string[] | undefined
      const r = await reset((p) => { previous = p })
      if (r.ok) {
        // Nothing was saved before → nothing to undo, so no action.
        const undoTo = previous
        toast.success('Sidebar reset.', undoTo
          ? { id: TOAST_ID, duration: UNDO_TOAST_MS, action: { label: 'Undo', onClick: () => onUndo(undoTo) } }
          : PLAIN)
      } else toast.error(r.error ?? 'Could not reset the sidebar', PLAIN)
    })
  }

  return (
    <section aria-labelledby="sidebar-settings-heading" className="space-y-4 border-t border-slate-200 pt-5">
      <h2 id="sidebar-settings-heading" className="text-sm font-semibold text-slate-700">Sidebar</h2>
      <p className="text-xs text-slate-500 -mt-2">Changes here apply right away — no need to press Save display settings.</p>
      <FavouritePagesList />
      <div>
        <h3 className="text-xs font-medium text-slate-600 mb-1.5">Groups you keep open</h3>
        {savedLabels.length === 0 ? (
          <p className="text-xs text-slate-500">None — only the group for the page you&apos;re on opens.</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {savedLabels.map((l) => (
              <li key={l} className="rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-700">{l}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={onReset}
          disabled={!persist || pending}
          className={`px-3 py-2 rounded-md border border-slate-300 bg-white text-sm text-slate-700 hover:bg-slate-50 disabled:opacity-50 ${TAP_ALWAYS}`}
        >
          {pending ? 'Resetting…' : 'Reset sidebar'}
        </button>
        {!persist && <span className="text-xs text-slate-500">Not available while viewing as someone else.</span>}
      </div>
    </section>
  )
}
