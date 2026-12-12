// Single source of truth for inline form/field error UI. Use:
//   <InlineFieldError message={state.error} onRetry={state.retry} />
// Renders nothing when message is null/undefined/empty.

type Props = {
  message: string | null | undefined
  onRetry?: () => void
  /** Optional override for the retry button label (default: "Retry"). */
  retryLabel?: string
}

export default function InlineFieldError({ message, onRetry, retryLabel = 'Retry' }: Props) {
  if (!message) return null
  return (
    <p className="mt-1 text-xs text-red-700">
      {message}
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="ml-2 underline text-red-800 hover:text-red-900"
        >
          {retryLabel}
        </button>
      )}
    </p>
  )
}
