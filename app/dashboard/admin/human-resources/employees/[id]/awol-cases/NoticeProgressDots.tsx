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
          <span key={seq} className="inline-flex items-center gap-1 text-xs">
            <span
              className={
                'inline-flex size-5 items-center justify-center rounded-full text-xs font-semibold ' +
                (sent
                  ? current
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-success-solid text-white'
                  : 'border border-border text-muted-foreground')
              }
            >
              {sent && !current ? '✓' : seq}
            </span>
            <span className={sent ? 'text-foreground' : 'text-muted-foreground'}>{noticeOrdinal(seq)}</span>
          </span>
        )
      })}
    </div>
  )
}
