'use client'

import { useMemo, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { ArrowDown, ArrowUp, Trash2, X } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import type { InspectionQuadrant, InspectionQuadrantPost, PoolPost } from '@/lib/post-inspections/types'
import {
  addPostToQuadrant, createQuadrant, deleteQuadrant,
  moveQuadrant, removePostFromQuadrant, renameQuadrant,
} from '../actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Props = {
  detachmentId: string
  quadrants: InspectionQuadrant[]
  quadrantPosts: InspectionQuadrantPost[]
  posts: PoolPost[]
  canEdit: boolean
}

type Op = { verb: string; partial: string; label: string; mayHaveWritten: boolean }
const OPS = {
  create: { verb: 'Add', partial: 'The quadrant may already be added.', label: 'post-inspections:quadrant-create', mayHaveWritten: false },
  rename: { verb: 'Rename', partial: 'The name may already be saved.', label: 'post-inspections:quadrant-rename', mayHaveWritten: false },
  move: { verb: 'Move', partial: 'The order may already have changed.', label: 'post-inspections:quadrant-move', mayHaveWritten: true },
  remove: { verb: 'Delete', partial: 'The quadrant may already be deleted.', label: 'post-inspections:quadrant-delete', mayHaveWritten: true },
  addPost: { verb: 'Assign', partial: 'The post may already be assigned.', label: 'post-inspections:quadrant-add-post', mayHaveWritten: false },
  removePost: { verb: 'Remove', partial: 'The post may already be removed.', label: 'post-inspections:quadrant-remove-post', mayHaveWritten: false },
} satisfies Record<string, Op>

export default function QuadrantBoard({ detachmentId, quadrants, quadrantPosts, posts, canEdit }: Props) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const [newName, setNewName] = useState('')
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)

  const postById = useMemo(() => new Map(posts.map((p) => [p.id, p])), [posts])
  const membersByQuadrant = useMemo(() => {
    const m = new Map<string, string[]>()
    for (const qp of quadrantPosts) {
      m.set(qp.quadrant_id, [...(m.get(qp.quadrant_id) ?? []), qp.post_id])
    }
    return m
  }, [quadrantPosts])
  const assignedPostIds = useMemo(() => new Set(quadrantPosts.map((qp) => qp.post_id)), [quadrantPosts])
  const unassigned = posts.filter((p) => p.is_active && !assignedPostIds.has(p.id))

  // The six quadrant actions no longer revalidatePath: run is the one repaint. A returned error
  // wrote nothing except for the `mayHaveWritten` ops (move: two parallel updates; delete: the
  // delete commits before the scrub, whose throw becomes { error }) and the stale-token conflict
  // (renameQuadrant: q.updated_at is stale until a repaint). A rejection may follow a write.
  const exec = async (fn: () => Promise<{ ok?: true; error?: string; stale?: true }>, op: Op): Promise<void> => {
    let repaint = false
    try {
      const res = await fn()
      // The server answered: a connection-lost toast the user followed is stale. A returned error revalidated nothing, so a refresh owed by an
      // earlier rejected save (it may have committed) is repainted now; an ok result repaints below (bare, after a result).
      const refreshOwed = noteServerReached()
      if (res?.error) { toast.error(res.error); repaint = op.mayHaveWritten || res.stale === true || refreshOwed; return }
      repaint = true
    } catch (e) {
      // A redirect() rejection means the navigation is already underway — not a failure to report.
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', op.label)
      toast.error(actionFailureText(e, `${op.verb} failed — check your connection and try again. ${op.partial}`))
      if (!isSignedOutRejection(e)) repaint = true
    } finally {
      // Awaited: `run` holds the transition (the controls stay locked) until the refresh settles (h34).
      if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition })
    }
  }
  // Returns the in-flight promise too (never rejects): the delete dialog awaits it to keep its own
  // pending state true from the Confirm click until the action settles.
  const run = (fn: () => Promise<{ ok?: true; error?: string; stale?: true }>, op: Op): Promise<void> => {
    let done: Promise<void> = Promise.resolve()
    startTransition(() => {
      done = exec(fn, op)
      return done
    })
    return done
  }

  // Delete confirm: the target (id + name for the title) stays in its own state and a separate
  // boolean drives `open`, so the title does not blank while the dialog animates closed. Its own
  // transition (one per dialog) holds the pending state across the awaited delete; `run` also
  // disables every other control.
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, startDelete] = useTransition()
  function runDelete() {
    const target = deleteTarget
    if (!target) return
    startDelete(async () => {
      try {
        await run(() => deleteQuadrant(target.id), OPS.remove)
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Quadrants</CardTitle>
        <p className="text-sm text-muted-foreground">
          Group the DAR Post Pool into named areas. Quadrant membership defines what an
          assignment can cover — posts left unassigned (e.g. the supervisory posts
          themselves) are not counted in suggested totals.
        </p>
      </CardHeader>
      <CardContent className="space-y-4">
        {quadrants.length === 0 && (
          <p className="text-sm text-muted-foreground">No quadrants yet.</p>
        )}
        {quadrants.map((q, idx) => {
          const memberIds = membersByQuadrant.get(q.id) ?? []
          return (
            <div key={q.id} className="rounded-md border p-3">
              <div className="flex items-center gap-2">
                {renaming?.id === q.id ? (
                  <>
                    <Input
                      value={renaming.name}
                      className={cn('h-8 max-w-xs', TAP_MD)}
                      onChange={(e) => setRenaming({ id: q.id, name: e.target.value })}
                    />
                    <Button size="sm" variant="outline" disabled={pending} className={TAP_MD}
                      onClick={() => run(async () => {
                        const res = await renameQuadrant(q.id, renaming.name, q.updated_at)
                        // A stale conflict closes the input too: the repaint brings the other admin's
                        // name, and an open draft would hide it and overwrite it on the next Save.
                        if (!res?.error || res.stale) setRenaming(null)
                        return res
                      }, OPS.rename)}>
                      Save
                    </Button>
                    <Button size="sm" variant="ghost" className={TAP_MD} onClick={() => setRenaming(null)}>Cancel</Button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={cn('font-medium hover:underline disabled:no-underline', TAP_MD)}
                    disabled={!canEdit}
                    onClick={() => setRenaming({ id: q.id, name: q.name })}
                    title={canEdit ? 'Rename' : undefined}
                  >
                    {q.name}
                  </button>
                )}
                <span className="text-xs text-muted-foreground">
                  {memberIds.length} post{memberIds.length === 1 ? '' : 's'}
                </span>
                {canEdit && (
                  <span className="ml-auto flex items-center gap-1">
                    <Button size="icon" variant="ghost" className={cn('h-7 w-7', TAP_ICON_MD)} disabled={pending || idx === 0}
                      onClick={() => run(() => moveQuadrant(q.id, 'up'), OPS.move)} aria-label="Move up">
                      <ArrowUp className="h-4 w-4" />
                    </Button>
                    <Button size="icon" variant="ghost" className={cn('h-7 w-7', TAP_ICON_MD)} disabled={pending || idx === quadrants.length - 1}
                      onClick={() => run(() => moveQuadrant(q.id, 'down'), OPS.move)} aria-label="Move down">
                      <ArrowDown className="h-4 w-4" />
                    </Button>
                    <Button size="icon" variant="ghost" className={cn('h-7 w-7 text-destructive', TAP_ICON_MD)} disabled={pending}
                      onClick={() => { setDeleteTarget({ id: q.id, name: q.name }); setDeleteOpen(true) }}
                      aria-label="Delete quadrant">
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </span>
                )}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {memberIds.map((pid) => {
                  const p = postById.get(pid)
                  if (!p) return null
                  return (
                    <Badge key={pid} variant="secondary" className="gap-1">
                      {p.post_code} — {p.post_name}
                      {!p.is_active && <span className="text-muted-foreground">(inactive)</span>}
                      {canEdit && (
                        <button type="button" className={TAP_ICON_MD} aria-label={`Remove ${p.post_code}`} disabled={pending}
                          onClick={() => run(() => removePostFromQuadrant(pid, detachmentId), OPS.removePost)}>
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </Badge>
                  )
                })}
                {canEdit && unassigned.length > 0 && (
                  <select
                    className={cn('rounded-md border bg-background px-2 text-base md:text-xs', TAP_SELECT_MD)}
                    disabled={pending}
                    value=""
                    onChange={(e) => {
                      if (e.target.value) run(() => addPostToQuadrant(q.id, e.target.value), OPS.addPost)
                    }}
                  >
                    <option value="">+ Add post…</option>
                    {unassigned.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.post_code} — {p.post_name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>
          )
        })}

        {canEdit && (
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (!newName.trim()) return
              run(async () => {
                const res = await createQuadrant(detachmentId, newName)
                if (!res?.error) setNewName('')
                return res
              }, OPS.create)
            }}
          >
            <Input
              placeholder="New quadrant name (e.g. Tower 1)"
              className={cn('h-8 max-w-xs', TAP_MD)}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <Button type="submit" size="sm" variant="outline" className={TAP_MD} disabled={pending || !newName.trim()}>
              Add quadrant
            </Button>
          </form>
        )}

        {unassigned.length > 0 && (
          <div className="rounded-md border border-dashed p-3">
            <p className="mb-1.5 text-xs font-medium text-muted-foreground">
              Unassigned active posts ({unassigned.length})
            </p>
            <div className="flex flex-wrap gap-1.5">
              {unassigned.map((p) => (
                <Badge key={p.id} variant="outline">
                  {p.post_code} — {p.post_name}
                  {p.command_role ? ` · ${p.command_role.toUpperCase()}` : ''}
                </Badge>
              ))}
            </div>
          </div>
        )}
      </CardContent>
      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete quadrant "${deleteTarget?.name ?? ''}"?`}
        description="Its posts become unassigned."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={deleting}
        onConfirm={runDelete}
      />
    </Card>
  )
}
