import { notFound } from 'next/navigation'
import EwdsPreview from './EwdsPreview'

export const metadata = { title: 'EWDS preview' }

// Development-only showcase of the EWDS shared pieces (#2788). It does not exist in production; the admin layout above it
// already requires an admin sign-in.
export default function EwdsPreviewPage() {
  if (process.env.NODE_ENV === 'production') notFound()
  return <EwdsPreview />
}
