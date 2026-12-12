'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'

export function CountdownButton({
  retryAfter,
  returnTo,
}: {
  retryAfter: number
  returnTo: string
}) {
  const [secondsLeft, setSecondsLeft] = useState(retryAfter)
  const router = useRouter()

  useEffect(() => {
    if (secondsLeft <= 0) return
    const id = setTimeout(() => setSecondsLeft((s) => s - 1), 1000)
    return () => clearTimeout(id)
  }, [secondsLeft])

  const mins = Math.floor(secondsLeft / 60)
  const secs = secondsLeft % 60
  const label = `${mins}:${secs.toString().padStart(2, '0')}`

  return (
    <div className="space-y-4">
      <div className="text-4xl font-mono tabular-nums">{label}</div>
      <div className="flex gap-3 justify-center">
        <button
          type="button"
          onClick={() => router.back()}
          className="px-4 py-2 rounded-lg border border-gray-300 text-sm hover:bg-gray-50"
        >
          Go back
        </button>
        <button
          type="button"
          disabled={secondsLeft > 0}
          onClick={() => router.push(returnTo)}
          className="px-4 py-2 rounded-lg bg-gray-900 text-white text-sm disabled:opacity-50 disabled:cursor-not-allowed hover:bg-gray-800"
        >
          Try again
        </button>
      </div>
    </div>
  )
}
