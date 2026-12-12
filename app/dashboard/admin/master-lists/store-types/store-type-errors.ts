// Plain module on purpose: a 'use server' file may export only async functions.

/**
 * Maps a Postgres/PostgREST write error on store_types to copy a person can act
 * on. 23503 means different things by operation: on DELETE it is
 * stores.store_type_id ... ON DELETE RESTRICT (the caller passes the type's name
 * and how many stores still use it); on ADD / UPDATE it is a stale client_id
 * (the chosen client was deleted since the page loaded).
 */
export type StoreTypeOp = 'add' | 'update' | 'delete'

export function storeTypeWriteError(
  error: { code?: string; message?: string },
  op: StoreTypeOp,
  ctx?: { name?: string; usage?: number },
): string {
  if (error.code === '23505') return 'A store type with that name already exists.'
  if (error.code === '23503' && op !== 'delete') return 'That client no longer exists — reload the page.'
  if (error.code === '23503') {
    const name = ctx?.name ? `“${ctx.name}”` : 'This store type'
    const used = ctx?.usage === undefined
      ? 'still used by stores'
      : `still used by ${ctx.usage} ${ctx.usage === 1 ? 'store' : 'stores'}`
    return `${name} is ${used}. Pick another type on those stores first.`
  }
  // Unmapped: never show the database's own text. Log it, say something a person can act on.
  console.error('[store-types] write failed', { op, error })
  return STORE_TYPE_SAVE_FAILED
}

/** Shown for any unmapped store-type write error (the raw error is logged, never shown). */
export const STORE_TYPE_SAVE_FAILED = 'Couldn’t save the store type — try again.'

/** Under the title of every store-type "Recent changes" dialog (the picker's and the Store Types page's). */
export const STORE_TYPE_HISTORY_DESCRIPTION =
  'Merges are kept here and can be undone, newest first. Plain renames and deletes are not recorded.'
