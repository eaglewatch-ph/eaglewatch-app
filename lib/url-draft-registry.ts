// The mounted debounced URL drafts (lib/use-url-draft.ts). No React here: instrumentation-client.ts puts this in every
// page's first-load bundle.

type MountedDraft = {
  /** Commit the waiting write now, if one is waiting. */
  flush: () => void
  /** Drop the waiting write, if one is waiting, and put the box back to what was last committed. */
  cancel: () => void
  /** Empty the box and drop the waiting write, if one is waiting. */
  clear: () => void
  /** The pathname the waiting write was typed on. */
  typedOn: () => string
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

/** For a Clear filters button about to remove the search from the URL. A search not landed yet leaves the URL value unchanged, so nothing else would empty its box. */
export function clearUrlDrafts(): void {
  for (const draft of drafts) draft.clear()
}

/** For the start of a push or replace to `url`. The same pathname is a filter, sort or page write, which the search belongs to. */
export function cancelUrlDraftsOnNavigation(url: string): void {
  const { pathname } = new URL(url, window.location.href)
  for (const draft of drafts) {
    // Against where it was typed, not against `window.location`.
    if (draft.typedOn() !== pathname) draft.cancel()
  }
}

/** For a tab link: it keeps the pathname, so the navigation cannot tell it from a filter write. A link to this very URL changes nothing, so the search stays. */
export function cancelUrlDraftsOnTab(href: string): void {
  if (new URL(href, window.location.href).href !== window.location.href) cancelPendingUrlDrafts()
}
