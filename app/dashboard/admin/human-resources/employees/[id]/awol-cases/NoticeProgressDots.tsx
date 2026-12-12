// Compact 4-step AWOL notice tracker for OPEN cases on the employee profile.
// Intentionally simple history view — does NOT reuse the Active tab's
// computeSteps/StepBox, which encode operational "due/blocked" tones that are
// meaningless here.
import { noticeOrdinal } from '@/lib/awol/profile-history'

export default function NoticeProgressDots({ currentSequence }: { currentSequence: number }) {
  const steps = [1, 2, 3, 4]
  return (
    <div className="flex items-center gap-3" aria-label="Notice progress">
      {steps.map((seq) => {
        const sent = seq <= currentSequence
        const current = seq === currentSequence
        return (
          <span key={seq} className="inline-flex items-center gap-1 text-[11px]">
            <span
              className={
                'inline-flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-semibold ' +
                (sent
                  ? current
                    ? 'bg-blue-600 text-white'
                    : 'bg-emerald-500 text-white'
                  : 'border border-gray-300 text-gray-400')
              }
            >
              {sent && !current ? '✓' : seq}
            </span>
            <span className={sent ? 'text-gray-700' : 'text-gray-400'}>{noticeOrdinal(seq)}</span>
          </span>
        )
      })}
    </div>
  )
}
