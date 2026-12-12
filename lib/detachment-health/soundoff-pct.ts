// Pure derivation of the 7-day sound-off figure from one row of the SQL function
// soundoff_starts_vs_posts(). Shared by the single-store reader
// (getDetachmentSoundoffCompliance7d) and the batch reader (getDetachmentsSoundoffCompliance7d)
// so both give the same number and the same "no verdict" cases. Not a server-action file, so it
// can export a plain synchronous function.

export type SoundoffStartsVsPostsRow = {
  detachment_id?: string
  posts: number | string
  started: number | string
  on_soundoff: boolean
  is_sub?: boolean
}

/** Whole-percent compliance for one detachment, or null when it gets no verdict: no row, a sub-detachment
 *  (pooled under another one), a site not on sound-off, or no posts in the window. */
export function soundoffPctFromRow(row: SoundoffStartsVsPostsRow | null | undefined): number | null {
  if (!row || row.is_sub || !row.on_soundoff) return null
  const posts = Number(row.posts)
  if (!(posts > 0)) return null
  return Math.round((100 * Number(row.started)) / posts)
}
