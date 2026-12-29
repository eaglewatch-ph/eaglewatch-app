// next/image for a stored photo. The image optimizer fetches without the viewer's session and next.config.ts allows public storage
// links only, so the app's own photo link and a signed link are handed to the browser as they are.
import Image, { type ImageProps } from 'next/image'
import { isAppMediaRef } from '@/lib/storage/media-href'

export default function PhotoImage({ alt, unoptimized, ...props }: ImageProps) {
  const src: unknown = props.src
  const direct = typeof src === 'string' && (src.includes('/storage/v1/object/sign/') || isAppMediaRef(src))
  return <Image {...props} alt={alt} unoptimized={unoptimized || direct} />
}
