'use client'

import { useActionState } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

interface ResolveActionsProps {
  isResolved: boolean
  resolvedAt: string | null
  resolutionNotes: string | null
  action: (prevState: { error?: string; success?: boolean }, formData: FormData) => Promise<{ error?: string; success?: boolean }>
}

export default function ResolveActions({ isResolved, resolvedAt, resolutionNotes, action }: ResolveActionsProps) {
  const [state, formAction, isPending] = useActionState(action, {})

  if (isResolved) {
    return (
      <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-5">
        <div className="flex items-center gap-2 mb-2">
          <svg className="w-5 h-5 text-emerald-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <p className="text-sm font-semibold text-emerald-800">Incident Resolved</p>
        </div>
        {resolvedAt && (
          <p className="text-xs text-emerald-600 mb-1">
            <PhtDateTime value={new Date(resolvedAt)} preset="medium" />
          </p>
        )}
        {resolutionNotes && (
          <p className="text-sm text-emerald-800 whitespace-pre-wrap mt-1">{resolutionNotes}</p>
        )}
      </div>
    )
  }

  if (state.success) {
    return (
      <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 text-sm text-emerald-800 font-medium">
        Incident marked as resolved.
      </div>
    )
  }

  return (
    <form action={formAction} className="bg-white border border-gray-200 rounded-xl p-5 space-y-3">
      <p className="text-sm font-semibold text-gray-700">Mark as Resolved</p>
      <p className="text-xs text-gray-500">Confirm that this incident has been resolved in the field.</p>
      <div>
        <label className="block text-xs font-medium text-gray-600 mb-1">
          Resolution Notes <span className="text-gray-400">(optional)</span>
        </label>
        <textarea
          name="resolution_notes"
          rows={3}
          placeholder="Describe how the incident was resolved…"
          className={`${TAP_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500`}
        />
      </div>
      {state.error && (
        <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{state.error}</p>
      )}
      <button
        type="submit"
        disabled={isPending}
        className={`${TAP_MD} flex items-center gap-2 px-4 py-2 bg-emerald-600 text-white text-sm font-medium rounded-lg hover:bg-emerald-700 disabled:opacity-50 transition-colors`}
      >
        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
        {isPending ? 'Saving…' : 'Mark as Resolved'}
      </button>
    </form>
  )
}
