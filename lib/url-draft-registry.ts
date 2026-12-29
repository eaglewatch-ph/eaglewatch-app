// The mounted debounced URL drafts (lib/use-url-draft.ts). No React here: instrumentation-client.ts puts this in every
// page's first-load bundle.

type MountedDraft = {
  /** Commit the waiting write now, if one is waiting. */
  flush: () => void
  /** Drop the waiting write. */
  cancel: () => void
}

const drafts = new Set<MountedDraft>()

export function registerUrlDraft(draft: MountedDraft): () => void {
  drafts.add(draft)
  return () => { drafts.delete(draft) }
}

/** Commit every debounced draft that has not been written yet, for an action that reads the URL right now. */
export function flushPendingUrlDrafts(): void {
  for (const draft of drafts) draft.flush()
}

/** Drop every waiting write, for a user who has moved on. */
export function cancelPendingUrlDrafts(): void {
  for (const draft of drafts) draft.cancel()
}

/** For the start of a navigation to `url`. The same pathname is a filter, sort or page write, which the search belongs to. */
export function cancelUrlDraftsOnNavigation(url: string): void {
  if (new URL(url, window.location.href).pathname !== window.location.pathname) cancelPendingUrlDrafts()
}
