'use client'

// app/dashboard/admin/deployment/guard-request/[id]/CommentThread.tsx
//
// Comment conversation for a single guard_request. Renders existing
// comments oldest → newest with a role badge + relative timestamp, then
// a text input at the bottom for posting a new one.
//
// Server fetches the initial comments (in page.tsx) so first paint has
// the thread. New posts go through the postComment server action and
// trigger a safe refresh (useSafeRefresh) — the page is server-rendered so the
// refresh gives us back the freshly-inserted row without a separate
// client-side fetch.

import { useState, useTransition } from 'react'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { postComment } from '../actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { Panel } from '@/components/ui/panel'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { StatusChip } from '@/components/ui/status-chip'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'

export type CommentRow = {
  id: string
  author_id: string
  author_role: 'supervisor' | 'admin'
  body: string
  created_at: string
  // Joined display name from profiles (optional; falls back to "Admin"/"Supervisor")
  author_name?: string | null
}

function formatRelative(iso: string, nowMs: number): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const diffMs = nowMs - d.getTime()
  const sec = Math.round(diffMs / 1000)
  if (sec < 60) return `${sec}s ago`
  const min = Math.round(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.round(hr / 24)
  if (day < 30) return `${day}d ago`
  return d.toLocaleDateString('en-PH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Manila' })
}

function initials(name: string | null | undefined): string {
  if (!name) return '?'
  const parts = name.trim().split(/\s+/).slice(0, 2)
  return parts.map((p) => p[0]?.toUpperCase() ?? '').join('') || '?'
}

const ROLE_AVATAR: Record<'supervisor' | 'admin', string> = {
  admin: 'bg-primary text-primary-foreground',
  supervisor: 'bg-muted text-foreground',
}

const ROLE_LABEL: Record<'supervisor' | 'admin', string> = { admin: 'Admin', supervisor: 'Supervisor' }

export default function CommentThread({
  requestId,
  comments,
  canPost,
  loadFailed = false,
  cannotPostReason = 'Only the filing supervisor or an admin can comment on this request.',
  nowMs,
}: {
  requestId: string
  comments: CommentRow[]
  /** Render the composer only if the viewer is allowed to post (admin or filing supervisor). */
  canPost: boolean
  /** The comments read failed: show an alert instead of "No comments yet." and hide the composer (a reply into a thread
   *  the viewer cannot see). */
  loadFailed?: boolean
  /** Copy shown in place of the composer. The caller overrides it when the
   *  block is a classification read-only restriction rather than "wrong role",
   *  so the message matches why the composer is actually missing. */
  cannotPostReason?: string
  // Server-computed (the page) — never derive from Date.now() here, or the
  // server HTML and the device clock can disagree and fail hydration.
  nowMs: number
}) {
  const safeRefresh = useSafeRefresh()
  const [body, setBody] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, startSubmit] = useTransition()

  function onSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    const trimmed = body.trim()
    if (!trimmed) {
      setError('Comment body is required')
      return
    }
    startSubmit(async () => {
      try {
        const r = await postComment({ request_id: requestId, body: trimmed })
        // The server answered. postComment revalidates nothing, so an ok repaints below (which also covers a refresh an earlier rejection left
        // owed) and a returned error runs only a refresh that rejection owed.
        const owed = noteServerReached()
        if (!r.ok) {
          setError(r.error ?? 'Failed to post comment')
          if (owed) await safeRefresh()
          return
        }
        setBody('')
        await safeRefresh()
      } catch (e) {
        // Inside a transition a rethrow would reach the error boundary, so a redirect just ends it. Any other rejection: the comment
        // may have been saved, so say so (fixed wording), one breadcrumb, one refresh (the thread reads from props).
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'guard-request:post-comment')
        setError(actionFailureText(e, maybeDoneText('Post comment', 'posted')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  return (
    <Panel title="Comments">
      {loadFailed ? (
        <LoadFailedAlert what="the comments" />
      ) : (
        <>
          {comments.length === 0 ? (
            <p className="mb-3 text-sm text-muted-foreground">No comments yet.</p>
          ) : (
            <ol className="mb-3 space-y-3">
              {comments.map((c) => (
                <li key={c.id} className="flex gap-3">
                  <div
                    className={cn('flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-bold', ROLE_AVATAR[c.author_role])}
                    aria-hidden="true"
                  >
                    {initials(c.author_name)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="break-words font-semibold text-foreground">
                        {c.author_name ?? ROLE_LABEL[c.author_role]}
                      </span>
                      <StatusChip tone="neutral">{ROLE_LABEL[c.author_role]}</StatusChip>
                      <span className="text-xs text-muted-foreground" title={c.created_at}>
                        {formatRelative(c.created_at, nowMs)}
                      </span>
                    </div>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-sm text-foreground">
                      {c.body}
                    </p>
                  </div>
                </li>
              ))}
            </ol>
          )}

          {canPost ? (
            <form onSubmit={onSubmit} className="space-y-2">
              <label htmlFor="comment-body" className="sr-only">
                Add a comment
              </label>
              <Textarea
                id="comment-body"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                rows={3}
                disabled={submitting}
                placeholder="Add a comment for the other party…"
                className={TAP_MD}
                maxLength={4000}
              />
              {error && <p className="text-sm text-danger-fg">{error}</p>}
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">
                  {body.length}/4000
                </span>
                <Button type="submit" variant="outline" className={TAP_MD} disabled={submitting || body.trim().length === 0}>
                  {submitting ? 'Posting…' : 'Post comment'}
                </Button>
              </div>
            </form>
          ) : (
            <p className="text-sm text-muted-foreground">{cannotPostReason}</p>
          )}
        </>
      )}
    </Panel>
  )
}
