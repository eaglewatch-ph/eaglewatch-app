'use client'

import { useLinkStatus } from 'next/link'

export default function TabPendingIndicator() {
  const { pending } = useLinkStatus()
  if (!pending) return null
  return (
    <svg
      aria-hidden="true"
      className="ml-1.5 inline h-3.5 w-3.5 animate-spin text-blue-600"
      viewBox="0 0 24 24"
      fill="none"
    >
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity="0.25" strokeWidth="4" />
      <path d="M4 12a8 8 0 018-8" stroke="currentColor" strokeWidth="4" strokeLinecap="round" />
    </svg>
  )
}
