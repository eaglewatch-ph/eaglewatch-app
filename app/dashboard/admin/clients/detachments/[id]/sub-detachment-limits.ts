// Shared by the 'use server' sub-detachment actions and their tests: a 'use server' module may export only async functions.
/** One click of "Add selected" links at most this many (sequential writes; the checklist never offers more at once in practice). */
export const MAX_LINK_BATCH = 50
export type LinkItemResult = { id: string; ok: true } | { id: string; ok: false; error: string }
