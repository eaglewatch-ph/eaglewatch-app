'use client'

import { useMemo, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { Trash2 } from 'lucide-react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Checkbox } from '@/components/ui/checkbox'
import type {
  InspectionAssignment, InspectionQuadrant, InspectionQuadrantPost, InspectionShift, PoolPost,
} from '@/lib/post-inspections/types'
import { TAP_ICON_MD, TAP_MD, TAP_SELECT_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { postMatchesShift, suggestedRequiredChecks } from '@/lib/post-inspections/settings'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { createAssignment, deleteAssignment, updateAssignment } from '../actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Props = {
  detachmentId: string
  assignments: InspectionAssignment[]
  quadrants: InspectionQuadrant[]
  quadrantPosts: InspectionQuadrantPost[]
  posts: PoolPost[]
  canEdit: boolean
}

type Draft = {
  supervisoryPostId: string
  coversAll: boolean
  quadrantIds: string[]
  roundsPerShift: string
  requiredChecksPerShift: string
}

type Op = { verb: string; partial: string; label: string }
// Resolves when the action has settled (never rejects), so a caller can hold its own pending state across it.
type RunFn = (fn: () => Promise<{ ok?: true; error?: string; stale?: true }>, op: Op) => Promise<void>
const OPS = {
  create: { verb: 'Add', partial: 'The assignment may already be added.', label: 'post-inspections:assignment-create' },
  update: { verb: 'Update', partial: 'The change may already be saved.', label: 'post-inspections:assignment-update' },
  remove: { verb: 'Delete', partial: 'The assignment may already be deleted.', label: 'post-inspections:assignment-delete' },
} satisfies Record<string, Op>

const EMPTY_DRAFT: Draft = {
  supervisoryPostId: '', coversAll: true, quadrantIds: [], roundsPerShift: '1', requiredChecksPerShift: '',
}

export default function AssignmentsEditor({
  detachmentId, assignments, quadrants, quadrantPosts, posts, canEdit,
}: Props) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  const postById = useMemo(() => new Map(posts.map((p) => [p.id, p])), [posts])
  const quadrantById = useMemo(() => new Map(quadrants.map((q) => [q.id, q])), [quadrants])

  // The three assignment actions no longer revalidatePath: run is the one repaint. Each is a single
  // statement, so a returned error wrote nothing, except updateAssignment's stale-token conflict
  // (a.updated_at is stale and every retry fails until a repaint). A rejection may follow a write.
  const exec = async (fn: Parameters<RunFn>[0], op: Op): Promise<void> => {
    let repaint = false
    try {
      const res = await fn()
      // The server answered: a connection-lost toast the user followed is stale. A returned error revalidated nothing, so a refresh owed by an
      // earlier rejected save (it may have committed) is repainted now; an ok result repaints below (bare, after a result).
      const refreshOwed = noteServerReached()
      if (res?.error) { toast.error(res.error); repaint = res.stale === true || refreshOwed; return }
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
  // Returns the in-flight promise too: the delete dialog awaits it to keep its own pending state
  // true from the Confirm click until the action settles.
  const run: RunFn = (fn, op) => {
    let done: Promise<void> = Promise.resolve()
    startTransition(() => {
      done = exec(fn, op)
      return done
    })
    return done
  }

  const suggestionFor = (a: {
    coversAll: boolean; quadrantIds: string[]; shift: InspectionShift
    supervisoryPostId: string; roundsPerShift: number
  }) => suggestedRequiredChecks(a, posts, quadrantPosts)

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Inspection assignments</CardTitle>
        <p className="text-sm text-muted-foreground">
          Who inspects what, per shift. The supervisory post is a post in the DAR Post
          Pool — the day&apos;s DAR names the responsible person. Required checks default
          to covered posts × rounds but are fully overridable (e.g. ANE&apos;s DC files 16).
        </p>
      </CardHeader>
      <CardContent className="space-y-6">
        {(['DS', 'NS'] as const).map((shift) => (
          <ShiftSection
            key={shift}
            shift={shift}
            detachmentId={detachmentId}
            rows={assignments.filter((a) => a.shift === shift)}
            quadrants={quadrants}
            posts={posts}
            postById={postById}
            quadrantById={quadrantById}
            canEdit={canEdit}
            pending={pending}
            run={run}
            suggestionFor={suggestionFor}
          />
        ))}
      </CardContent>
    </Card>
  )
}

function ShiftSection({
  shift, detachmentId, rows, quadrants, posts, postById, quadrantById,
  canEdit, pending, run, suggestionFor,
}: {
  shift: InspectionShift
  detachmentId: string
  rows: InspectionAssignment[]
  quadrants: InspectionQuadrant[]
  posts: PoolPost[]
  postById: Map<string, PoolPost>
  quadrantById: Map<string, InspectionQuadrant>
  canEdit: boolean
  pending: boolean
  run: RunFn
  suggestionFor: (a: {
    coversAll: boolean; quadrantIds: string[]; shift: InspectionShift
    supervisoryPostId: string; roundsPerShift: number
  }) => number
}) {
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [adding, setAdding] = useState(false)
  // Delete confirm: the target stays in its own state and a separate boolean drives `open`, so the
  // dialog never blanks while it animates closed. Its own transition (one per dialog) holds the
  // pending state across the awaited delete; `run` additionally disables every other control.
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, startDelete] = useTransition()
  function runDelete() {
    const id = deleteId
    if (!id) return
    startDelete(async () => {
      try {
        await run(() => deleteAssignment(id), OPS.remove)
      } finally {
        setDeleteOpen(false)
      }
    })
  }
  const [editingCoverageId, setEditingCoverageId] = useState<string | null>(null)
  const [coverageDraft, setCoverageDraft] = useState<{ coversAll: boolean; quadrantIds: string[] }>({
    coversAll: true, quadrantIds: [],
  })
  // Supervisory-post choices: active pool posts available on this shift and
  // not already assigned for it.
  const takenPostIds = new Set(rows.map((r) => r.supervisory_post_id))
  const choices = posts.filter(
    (p) => p.is_active && postMatchesShift(p.shift_filter, shift) && !takenPostIds.has(p.id),
  )

  const draftSuggestion = draft.supervisoryPostId
    ? suggestionFor({
        coversAll: draft.coversAll, quadrantIds: draft.quadrantIds, shift,
        supervisoryPostId: draft.supervisoryPostId,
        roundsPerShift: Number(draft.roundsPerShift) || 0,
      })
    : null

  return (
    <div>
      <h3 className="mb-2 text-sm font-semibold">
        {shift === 'DS' ? 'Day shift' : 'Night shift'}
      </h3>
      {rows.length === 0 && (
        <p className="mb-2 text-sm text-muted-foreground">No assignments for this shift.</p>
      )}
      <div className="space-y-2">
        {rows.map((a) => {
          const post = postById.get(a.supervisory_post_id)
          const suggested = suggestionFor({
            coversAll: a.covers_all, quadrantIds: a.quadrant_ids, shift,
            supervisoryPostId: a.supervisory_post_id, roundsPerShift: a.rounds_per_shift,
          })
          const coverage = a.covers_all
            ? 'All quadrants'
            : a.quadrant_ids.map((id) => quadrantById.get(id)?.name ?? '?').join(', ') || '—'
          return (
            <div key={a.id} className={`rounded-md border p-3 ${a.is_active ? '' : 'opacity-60'}`}>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">
                    {post ? `${post.post_code} — ${post.post_name}` : 'Unknown post'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Covers: {coverage}
                    {canEdit && editingCoverageId !== a.id && (
                      // tap-ok: inline prose link mid-sentence inside the "Covers: …" line
                      <Button
                        variant="link" size="sm" className="h-auto px-1 text-xs" disabled={pending}
                        onClick={() => {
                          setCoverageDraft({ coversAll: a.covers_all, quadrantIds: a.quadrant_ids })
                          setEditingCoverageId(a.id)
                        }}
                      >
                        Edit
                      </Button>
                    )}
                  </p>
                </div>
                <label className="flex items-center gap-1.5 text-xs">
                  Rounds
                  <Input
                    key={`rounds-${a.updated_at}`}
                    type="number" min={1} max={24}
                    className={cn('h-8 w-16', TAP_MD)}
                    defaultValue={a.rounds_per_shift}
                    disabled={!canEdit || pending}
                    onBlur={(e) => {
                      const n = Number(e.target.value)
                      if (n !== a.rounds_per_shift) {
                        run(() => updateAssignment(a.id, { roundsPerShift: n }, a.updated_at), OPS.update)
                      }
                    }}
                  />
                </label>
                <label className="flex items-center gap-1.5 text-xs">
                  Required / shift
                  <Input
                    key={`required-${a.updated_at}`}
                    type="number" min={0} max={500}
                    className={cn('h-8 w-20', TAP_MD)}
                    defaultValue={a.required_checks_per_shift}
                    disabled={!canEdit || pending}
                    onBlur={(e) => {
                      const n = Number(e.target.value)
                      if (n !== a.required_checks_per_shift) {
                        run(() => updateAssignment(a.id, { requiredChecksPerShift: n }, a.updated_at), OPS.update)
                      }
                    }}
                  />
                </label>
                <span className="text-xs text-muted-foreground">
                  Suggested: {suggested}
                  {canEdit && suggested !== a.required_checks_per_shift && (
                    // tap-ok: inline prose link mid-sentence inside the "Suggested: …" line
                    <Button
                      variant="link" size="sm" className="h-auto px-1 text-xs" disabled={pending}
                      onClick={() => run(() => updateAssignment(a.id, { requiredChecksPerShift: suggested }, a.updated_at), OPS.update)}
                    >
                      Use
                    </Button>
                  )}
                </span>
                {canEdit && (
                  <span className="flex items-center gap-2">
                    <label className={cn(TAP_MD, 'flex items-center gap-1.5 text-xs')}>
                      Active
                      <Switch
                        className={TAP_SLOP_FIXED_MD}
                        checked={a.is_active}
                        disabled={pending}
                        onCheckedChange={(v) => run(() => updateAssignment(a.id, { isActive: v }, a.updated_at), OPS.update)}
                      />
                    </label>
                    <Button
                      size="icon" variant="ghost" className={cn('h-7 w-7 text-destructive', TAP_ICON_MD)} disabled={pending}
                      aria-label="Delete assignment"
                      onClick={() => { setDeleteId(a.id); setDeleteOpen(true) }}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </span>
                )}
              </div>
              {editingCoverageId === a.id && (
                <div className="mt-2 space-y-2 border-t pt-2">
                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <label className={cn(TAP_MD, 'flex items-center gap-1.5')}>
                      <Checkbox
                        className={TAP_SLOP_FIXED_MD}
                        checked={coverageDraft.coversAll}
                        onCheckedChange={(v) => setCoverageDraft({ ...coverageDraft, coversAll: v === true })}
                      />
                      Covers all quadrants
                    </label>
                    {!coverageDraft.coversAll && quadrants.map((q) => (
                      <label key={q.id} className={cn(TAP_MD, 'flex items-center gap-1.5')}>
                        <Checkbox
                          className={TAP_SLOP_FIXED_MD}
                          checked={coverageDraft.quadrantIds.includes(q.id)}
                          onCheckedChange={(v) =>
                            setCoverageDraft({
                              ...coverageDraft,
                              quadrantIds: v === true
                                ? [...coverageDraft.quadrantIds, q.id]
                                : coverageDraft.quadrantIds.filter((id) => id !== q.id),
                            })
                          }
                        />
                        {q.name}
                      </label>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      className={TAP_MD}
                      disabled={pending}
                      onClick={() => run(async () => {
                        const res = await updateAssignment(a.id, {
                          coversAll: coverageDraft.coversAll,
                          quadrantIds: coverageDraft.coversAll ? [] : coverageDraft.quadrantIds,
                        }, a.updated_at)
                        // A stale conflict closes the editor too: the repaint brings the other admin's
                        // coverage, and an open draft would hide it and overwrite it on the next Save.
                        if (!res?.error || res.stale) setEditingCoverageId(null)
                        return res
                      }, OPS.update)}
                    >
                      Save
                    </Button>
                    <Button size="sm" variant="ghost" className={TAP_MD} onClick={() => setEditingCoverageId(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>

      {canEdit && !adding && (
        <Button variant="outline" size="sm" className={cn('mt-2', TAP_MD)} onClick={() => setAdding(true)}>
          + Add {shift} assignment
        </Button>
      )}
      {canEdit && adding && (
        <div className="mt-2 space-y-3 rounded-md border border-dashed p-3">
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs">
              Supervisory post
              <select
                className={cn('mt-1 block rounded-md border bg-background px-2 text-base md:text-sm', TAP_SELECT_MD, 'md:h-8')}
                value={draft.supervisoryPostId}
                onChange={(e) => setDraft({ ...draft, supervisoryPostId: e.target.value })}
              >
                <option value="">Pick a post…</option>
                {choices.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.post_code} — {p.post_name}
                    {p.command_role ? ` (${p.command_role.toUpperCase()})` : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs">
              Rounds / shift
              <Input
                type="number" min={1} max={24} className={cn('mt-1 h-8 w-20', TAP_MD)}
                value={draft.roundsPerShift}
                onChange={(e) => setDraft({ ...draft, roundsPerShift: e.target.value })}
              />
            </label>
            <label className="text-xs">
              Required / shift
              <Input
                type="number" min={0} max={500} className={cn('mt-1 h-8 w-24', TAP_MD)}
                placeholder={draftSuggestion !== null ? String(draftSuggestion) : undefined}
                value={draft.requiredChecksPerShift}
                onChange={(e) => setDraft({ ...draft, requiredChecksPerShift: e.target.value })}
              />
            </label>
            {draftSuggestion !== null && (
              <span className="pb-1 text-xs text-muted-foreground">Suggested: {draftSuggestion}</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <label className={cn(TAP_MD, 'flex items-center gap-1.5')}>
              <Checkbox
                className={TAP_SLOP_FIXED_MD}
                checked={draft.coversAll}
                onCheckedChange={(v) => setDraft({ ...draft, coversAll: v === true })}
              />
              Covers all quadrants
            </label>
            {!draft.coversAll && quadrants.map((q) => (
              <label key={q.id} className={cn(TAP_MD, 'flex items-center gap-1.5')}>
                <Checkbox
                  className={TAP_SLOP_FIXED_MD}
                  checked={draft.quadrantIds.includes(q.id)}
                  onCheckedChange={(v) =>
                    setDraft({
                      ...draft,
                      quadrantIds: v === true
                        ? [...draft.quadrantIds, q.id]
                        : draft.quadrantIds.filter((id) => id !== q.id),
                    })
                  }
                />
                {q.name}
              </label>
            ))}
          </div>
          <div className="flex gap-2">
            <Button
              size="sm"
              className={TAP_MD}
              disabled={pending || !draft.supervisoryPostId}
              onClick={() => {
                const required = draft.requiredChecksPerShift === ''
                  ? (draftSuggestion ?? 0)
                  : Number(draft.requiredChecksPerShift)
                run(async () => {
                  const res = await createAssignment({
                    detachmentId,
                    supervisoryPostId: draft.supervisoryPostId,
                    shift,
                    coversAll: draft.coversAll,
                    quadrantIds: draft.quadrantIds,
                    roundsPerShift: Number(draft.roundsPerShift) || 1,
                    requiredChecksPerShift: required,
                  })
                  if (!res?.error) {
                    setDraft(EMPTY_DRAFT)
                    setAdding(false)
                  }
                  return res
                }, OPS.create)
              }}
            >
              Add assignment
            </Button>
            <Button size="sm" variant="ghost" className={TAP_MD} onClick={() => { setAdding(false); setDraft(EMPTY_DRAFT) }}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete this assignment?"
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={deleting}
        onConfirm={runDelete}
      />
    </div>
  )
}
