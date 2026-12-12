// Shared by the "a photo that errored must not grey out Submit" form tests (#2080). Used from a `vi.mock` factory:
//   vi.mock('@/components/reports/EagerUploader', async () => await import('@/__tests__/helpers/errored-photo-uploader'))
// The stand-in EagerUploader reports an ERRORED photo (state.hasError + an error item that still holds its File, exactly as
// useEagerUploads keeps it for Retry) for the `photo_url(s)` field only; any other uploader on the form (CCTV, video) stays empty.
// Which kind of error is chosen per test with `photoError.kind` (set it BEFORE render; reset it in beforeEach):
//   'network'    a transient failure (no signal): the offline queue may carry the Blob            -> hasUnsendableError false
//   'pending'    a photo still uploading (state.pending, no item)                                   -> Submit disabled while it is part of the filing
//   'uploading'  a picked photo whose upload has started (state.pending + an 'uploading' item holding its File) -> offline it may ride the queue (#2186)
//   'compressing' a picked photo still being compressed (state.pending + a 'compressing' item with the ORIGINAL File) -> never queued
//   'replacing'  an ERRORED photo A (network) plus a replacement B still being compressed by PhotoInput (state.pending + state.compressing, no item for B) -> never queued
//   'none'       no photo picked at all (the uploader reports nothing: empty urls, no item)
//   'unsendable' a refusal a retry will not fix (here: "File is too large", errorCode 'rejected') -> hasUnsendableError true
import { useEffect, useRef } from 'react'

export const ERRORED_PHOTO = new File(['x'], 'broken.jpg', { type: 'image/jpeg' })
export const photoError: { kind: 'network' | 'unsendable' | 'pending' | 'uploading' | 'compressing' | 'replacing' | 'none' } = { kind: 'network' }

interface Props {
  name: string
  onStateChange?: (s: { pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[]; compressing?: boolean }) => void
  onItemsChange?: (items: unknown[]) => void
}

export default function ErroredPhotoUploader({ name, onStateChange, onItemsChange }: Props) {
  // Latest callbacks in a ref, like the real EagerUploader: the emit effect then runs once, whatever the callers' identities.
  const cbs = useRef({ onStateChange, onItemsChange })
  useEffect(() => { cbs.current = { onStateChange, onItemsChange } })
  useEffect(() => {
    if (!name.startsWith('photo')) return
    if (photoError.kind === 'none') return
    if (photoError.kind === 'uploading' || photoError.kind === 'compressing') {
      cbs.current.onStateChange?.({ pending: true, hasError: false, hasUnsendableError: false, urls: [] })
      cbs.current.onItemsChange?.([{ id: 'eu1', name: 'broken.jpg', status: photoError.kind, progress: 0, isImage: true, file: ERRORED_PHOTO }])
      return
    }
    if (photoError.kind === 'replacing') {
      cbs.current.onStateChange?.({ pending: true, hasError: true, hasUnsendableError: false, urls: [], compressing: true })
      cbs.current.onItemsChange?.([{ id: 'eu1', name: 'broken.jpg', status: 'error', progress: 0, isImage: true, file: ERRORED_PHOTO, error: 'No connection', errorCode: 'network' }])
      return
    }
    if (photoError.kind === 'pending') { cbs.current.onStateChange?.({ pending: true, hasError: false, hasUnsendableError: false, urls: [] }); return }   // a photo still uploading
    const unsendable = photoError.kind === 'unsendable'
    cbs.current.onStateChange?.({ pending: false, hasError: true, hasUnsendableError: unsendable, urls: [] })
    cbs.current.onItemsChange?.([{
      id: 'eu1', name: 'broken.jpg', status: 'error', progress: 0, isImage: true, file: ERRORED_PHOTO,
      ...(unsendable ? { error: 'File is too large (9.0 MB, max 4 MB).', errorCode: 'rejected' } : { error: 'No connection', errorCode: 'network' }),
    }])
  }, [name])
  return null
}
