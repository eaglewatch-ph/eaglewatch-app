// lib/offline/handlers/inject-photos.ts
// Shared by every FormData-style replay handler (PR3c). The runner returns
// `uploadedUrls: Record<field, string[]>` — done URLs + freshly-uploaded blobs,
// keyed by PendingPhoto.field. We must write each field back into the replayed
// FormData with the SAME shape the form posts online: a `multiple` field is a
// JSON array string; a scalar field is a single URL string. The per-field
// `multiple` flag is recovered from the queue item's doneUrls/pendingPhotos
// groups (the form tagged each group when it built the item).

import type { QueueItem } from '../queue'

export function injectPhotoUrls(
  fd: FormData,
  item: QueueItem,
  uploadedUrls: Record<string, string[]>,
): void {
  const multipleByField = new Map<string, boolean>()
  for (const g of item.doneUrls) multipleByField.set(g.field, g.multiple)
  for (const p of item.pendingPhotos) multipleByField.set(p.field, p.multiple)

  for (const field of Object.keys(uploadedUrls)) {
    const urls = uploadedUrls[field] ?? []
    const multiple = multipleByField.get(field) ?? false
    if (multiple) fd.set(field, JSON.stringify(urls))
    else fd.set(field, urls[0] ?? '')
  }
}
