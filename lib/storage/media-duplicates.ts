// Whether a photo is already on another row, whichever form either link is stored in (public link, app link, bare name).
import { sameMediaKey } from './media-ref'

const PAGE = 1000

/**
 * True when a row of `query` carries the same object as `photoUrl`. The rows are those whose stored link ends in the same
 * file name (a readable name has no encoded spelling), read in pages; `query` must order by a unique column. A failed read
 * is "no": this check is a backstop and fails open.
 */
export async function photoAlreadyUsed(
  photoUrl: string,
  query: (fileNamePattern: string, from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<boolean> {
  const wanted = sameMediaKey(photoUrl)
  const fileName = photoUrl.slice(photoUrl.lastIndexOf('/') + 1)
  const pattern = `%${fileName.replace(/[\\%_]/g, '\\$&')}`
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await query(pattern, from, from + PAGE - 1)
    if (error || !Array.isArray(data)) return false
    if ((data as { photo_url: string | null }[]).some((row) => row.photo_url !== null && sameMediaKey(row.photo_url) === wanted)) return true
    if (data.length < PAGE) return false
  }
}
