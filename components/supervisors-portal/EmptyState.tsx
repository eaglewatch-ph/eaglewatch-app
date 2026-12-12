import type { ReactNode } from 'react'

export default function EmptyState({
  title, body, children,
}: {
  title: string
  body: string
  /** Optional actions under the message (e.g. one-tap detachment choices). */
  children?: ReactNode
}) {
  return (
    <div className="max-w-2xl mx-auto px-6 py-12">
      <div className="bg-white border border-gray-200 rounded-lg p-6 text-center">
        <h2 className="text-base font-semibold text-gray-800">{title}</h2>
        <p className="mt-1 text-sm text-gray-500">{body}</p>
        {children && <div className="mt-4">{children}</div>}
      </div>
    </div>
  )
}
