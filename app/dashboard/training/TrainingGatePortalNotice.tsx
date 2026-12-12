import { Lock, Clock } from 'lucide-react'

export function TrainingGatePortalNotice({
  locked,
  showBanner,
  daysRemaining,
  deadlinePassed,
}: {
  locked: boolean
  showBanner: boolean
  daysRemaining: number | null
  deadlinePassed: boolean
}) {
  if (!locked && !showBanner) return null

  if (locked) {
    return (
      <div
        role="alert"
        className="flex items-start gap-3 rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-900"
      >
        <Lock className="mt-0.5 h-5 w-5 shrink-0" aria-hidden />
        <div>
          <p className="font-semibold">
            Finish your required training to unlock the rest of the app.
          </p>
          <p className="mt-1 text-red-800">
            Sound-off, DTR, settings, and notifications stay available. (Tapusin
            ang iyong required na training para ma-unlock ang ibang bahagi ng app.)
          </p>
        </div>
      </div>
    )
  }

  // Soft nudge (deployed guards in any mode, or in-process guards in soft mode).
  const overdue = deadlinePassed
  const line =
    daysRemaining === null
      ? 'Please complete your required onboarding training.'
      : overdue
        ? 'Your onboarding training is overdue — please finish it soon.'
        : `${daysRemaining} day${daysRemaining === 1 ? '' : 's'} left to finish your onboarding training.`

  return (
    <div
      role="status"
      className={`flex items-start gap-3 rounded-xl border p-4 text-sm ${
        overdue ? 'border-red-300 bg-red-50 text-red-900' : 'border-amber-300 bg-amber-50 text-amber-900'
      }`}
    >
      <Clock className="mt-0.5 h-5 w-5 shrink-0" aria-hidden />
      <p className="font-medium">{line}</p>
    </div>
  )
}
