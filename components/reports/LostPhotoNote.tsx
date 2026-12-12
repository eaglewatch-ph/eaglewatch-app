// Shown instead of a photo, thumbnail or "View" link when the sound-off's photo file is not available (photo_lost_at set).
// photo_url is kept on the row, so without this the page would render a broken image or a link to a 404.
// photo_lost_reason says why (migration 20261019121900): NULL = the 2026-10-09 cleanup (legacy), 'retention' = removed after 3 years
// (part C), 'retired_before_save' = the file was cleaned up before this report reached the server (offline queue replayed too late).

export type PhotoLostReason = 'retention' | 'retired_before_save' | null | undefined

const TEXT: Record<'legacy' | 'retention' | 'retired_before_save', { label: string; title: string }> = {
  legacy: {
    label: 'Photo no longer available',
    title: "This photo was removed by an automatic storage cleanup and can't be recovered. The record itself is unchanged.",
  },
  retention: {
    label: 'Photo removed after 3 years',
    title: 'Photos are kept for 3 years and then removed. The record itself is unchanged.',
  },
  retired_before_save: {
    label: 'Photo was cleaned up before this report reached the server.',
    title: "The photo file was removed by an automatic storage cleanup before this report was saved, and can't be recovered. The time record itself is unchanged.",
  },
}

export default function LostPhotoNote({ className = '', reason }: { className?: string; reason?: PhotoLostReason }) {
  const t = TEXT[reason === 'retention' || reason === 'retired_before_save' ? reason : 'legacy']
  return (
    <span className={`inline-block text-xs italic text-gray-500 ${className}`} title={t.title}>
      {t.label}
    </span>
  )
}
