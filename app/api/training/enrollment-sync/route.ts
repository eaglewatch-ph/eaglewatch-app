// app/api/training/enrollment-sync/route.ts
//
// POST {} -> what syncMyEnrollments() returns. The dashboard layout's
// <EnrollmentSync /> fires it in the background on the first dashboard load of
// each 12 h window, and it is a route handler, NOT a Server Action, because a
// Server Action is dispatched through the App Router: even one whose response
// re-renders nothing makes the router re-render the tree. That lands while the
// page is still streaming, and React meets a Suspense boundary whose content has
// arrived but is not yet revealed (React 19.2 batches reveals, up to ~300 ms or a
// frame), cannot hydrate it, and client-renders it instead. The streamed copy
// then sits in its hidden `<div hidden id="S:N">` next to the client-rendered one
// until React's reveal script removes it. The e2e suite saw every element on the
// page twice in that window ("resolved to 2 elements", 2026-10-08 traces).
// Real browsers pay for a client re-render of every unrevealed boundary on that
// page load. Every Server Action also runs through Next's ONE client action
// queue, so a slow sync held up the page's own actions.
// A plain `fetch` touches no React state, so none of that happens. The cost is
// the CSRF check Next gives Server Actions for free, so the same guard as
// /api/ai-grammar/* runs first.
import { syncMyEnrollments } from '@/lib/training/sync-my-enrollments'
import { json, rejectUnsafeRequest } from '@/lib/http/route-guard'

export const dynamic = 'force-dynamic'

// authz-ok: self-scoped — syncMyEnrollments (lib/training/sync-my-enrollments.ts) takes no employee id: it resolves the signed-in user
//   ('Not signed in' otherwise) and enrolls only that user's own employee row. CSRF: rejectUnsafeRequest below.
export async function POST(request: Request) {
  const blocked = rejectUnsafeRequest(request)
  if (blocked) return blocked
  try {
    return json(await syncMyEnrollments())
  } catch (e) {
    console.error('[training] enrollment-sync route failed', e)
    return json({ ok: false, error: 'Enrollment sync failed.' }, 500)
  }
}
