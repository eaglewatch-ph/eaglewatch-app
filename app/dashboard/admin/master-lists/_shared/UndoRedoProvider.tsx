'use client'

import { createContext, useCallback, useContext, useRef, useState, useTransition, type ReactNode } from 'react'
import { toast } from 'sonner'
import { saveSlot, moveSlot, type SlotGuard } from './slot-actions'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { cn } from '@/lib/utils'

// A save records what the slot held and what the save PERSISTED (the database trims and uses the employee's canonical
// name / phone, so that can differ from what was typed or picked). A move records the guard it moved and the guard it
// displaced (null = the destination was empty). Either way undo / redo replay as a compare-and-swap instead of blindly
// by coordinates.
export type SlotOpInput =
  | {
      kind: 'save'
      detId: string
      slot: number
      prev: { name: string | null; phone: string | null; employeeId?: string | null }
      next: { name: string | null; phone: string | null; employeeId?: string | null }
    }
  | { kind: 'move'; detId: string; from: number; to: number; guard: SlotGuard; displaced: SlotGuard | null }

/** A recorded op: the input plus the id the provider uses to take exactly this op off a stack. */
export type SlotOp = SlotOpInput & { id: number }

interface Ctx {
  recordOp: (op: SlotOpInput) => void
  undo: () => void
  redo: () => void
  canUndo: boolean
  canRedo: boolean
  isApplying: boolean
}

const UndoRedoCtx = createContext<Ctx | null>(null)

const asGuard = (g: { name: string | null; phone: string | null; employeeId?: string | null }): SlotGuard => ({
  name: g.name,
  phone: g.phone,
  employeeId: g.employeeId ?? null,
})

type Direction = 'undo' | 'redo'

export function UndoRedoProvider({ children }: { children: ReactNode }) {
  const [undoStack, setUndoStack] = useState<SlotOp[]>([])
  const [redoStack, setRedoStack] = useState<SlotOp[]>([])
  const [isApplying, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()
  // Synchronous guard: two clicks in one tick must never run the same op twice (state is read from a stale closure).
  const inFlight = useRef(false)
  // Bumped by every recorded edit (which also clears redo): an undo / redo that lands after a newer edit must not
  // push its op onto the other stack.
  const generation = useRef(0)
  const nextId = useRef(1)

  const recordOp = useCallback((op: SlotOpInput) => {
    generation.current += 1
    const recorded = { ...op, id: nextId.current++ } as SlotOp
    setUndoStack((s) => [...s.slice(-49), recorded])
    setRedoStack([])
  }, [])

  // Replays an op in one direction. The op comes off its stack at once (BY ID, so an edit recorded meanwhile
  // stays), and goes on the other stack only if the write landed and nothing newer was recorded. A rejection means
  // the outcome is unknown, so the op is dropped rather than re-offered (except a signed-out one: nothing ran, so it goes back); a stale answer means the slot changed since.
  // A landed save write goes on the other stack with the identity the write PERSISTED in place of the side it just
  // restored, so the next replay (the opposite direction) expects exactly what the database now holds.
  const apply = useCallback((dir: Direction, op: SlotOp | undefined) => {
    if (!op || inFlight.current) return
    inFlight.current = true
    const fromStack = dir === 'undo' ? setUndoStack : setRedoStack
    const toStack = dir === 'undo' ? setRedoStack : setUndoStack
    const gen = generation.current
    fromStack((s) => s.filter((o) => o.id !== op.id))
    startTransition(async () => {
      try {
        let stale = false
        let replayed: SlotOp = op
        if (op.kind === 'save') {
          const target = dir === 'undo' ? op.prev : op.next
          const expected = dir === 'undo' ? op.next : op.prev
          const result = await saveSlot(op.detId, op.slot, target.name, target.phone, target.employeeId ?? null, { expect: asGuard(expected) })
          if (result.status === 'rate_limited') {
            // The pick limit refused: nothing was written, so the op goes back on the stack it came off for a retry after the wait.
            // A refresh an earlier rejected replay left owed was just cleared and nothing revalidated, so it runs here.
            const owed = noteServerReached()
            toast.error(result.message)
            if (generation.current === gen) fromStack((s) => [...s, op])
            if (owed) await safeRefresh()
            return
          }
          stale = result.status === 'stale'
          replayed = dir === 'undo' ? { ...op, prev: result.persisted } : { ...op, next: result.persisted }
        } else {
          const [from, to] = dir === 'undo' ? [op.to, op.from] : [op.from, op.to]
          const result = await moveSlot(op.detId, from, to, { src: op.guard, dst: op.displaced })
          stale = result.status !== 'moved'
        }
        // The server answered: dismiss a connection-lost toast. A landed write revalidated the page itself.
        noteServerReached()
        if (stale) {
          toast.error(dir === 'undo' ? 'That slot changed since — nothing was undone.' : 'That slot changed since — nothing was redone.')
          await safeRefresh()
          return
        }
        if (generation.current === gen) toStack((s) => [...s, replayed])
      } catch (e) {
        if (isNextRedirect(e)) return
        // Never the caught text (production redacts it); the write may have landed, so the op is not re-offered and
        // one refresh shows the truth.
        addBreadcrumbLazy('action.rejected', `undo-redo:${dir}`)
        toast.error(actionFailureText(e, dir === 'undo'
          ? 'Undo failed — check the slot; it may already be undone.'
          : 'Redo failed — check the slot; it may already be redone.'))
        // Signed out or turned away by an account gate: the write is KNOWN not to have run (the 401 / 403 / throwSignedOut
        // come before it), so the op goes back on the stack it came off and a later retry replays the SAME op, not an older
        // one. A re-read would be a GET the middleware sends to /login or the gate's page (#2066, #724).
        if (isSignedOutRejection(e)) {
          if (generation.current === gen) fromStack((s) => [...s, op])
        } else await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      } finally {
        inFlight.current = false
      }
    })
  }, [safeRefresh])

  const undo = useCallback(() => apply('undo', undoStack[undoStack.length - 1]), [apply, undoStack])
  const redo = useCallback(() => apply('redo', redoStack[redoStack.length - 1]), [apply, redoStack])

  return (
    <UndoRedoCtx.Provider value={{
      recordOp, undo, redo,
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      isApplying,
    }}>
      {children}
    </UndoRedoCtx.Provider>
  )
}

export function useUndoRedo(): Ctx {
  const ctx = useContext(UndoRedoCtx)
  if (!ctx) throw new Error('useUndoRedo must be used inside UndoRedoProvider')
  return ctx
}

export function UndoRedoToolbar() {
  const { undo, redo, canUndo, canRedo, isApplying } = useUndoRedo()
  return (
    <div className="flex items-center gap-2">
      <button type="button" onClick={undo} disabled={!canUndo || isApplying}
        className={cn(TAP_MD, 'inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-slate-700 border border-slate-800 rounded-lg shadow-sm hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors')}>
        <span className="text-sm leading-none" aria-hidden>↶</span>Undo
      </button>
      <button type="button" onClick={redo} disabled={!canRedo || isApplying}
        className={cn(TAP_MD, 'inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-slate-700 border border-slate-800 rounded-lg shadow-sm hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors')}>
        <span className="text-sm leading-none" aria-hidden>↷</span>Redo
      </button>
      {isApplying && (
        <span className="text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-full px-2.5 py-1">
          Applying…
        </span>
      )}
    </div>
  )
}
