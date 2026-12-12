'use client'

import { Camera } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import {
  CINA_CHOICES, YES_NO_CHOICES, evaluateFlagRule, flagValueChoices,
  groupBySection, type QuestionDraft,
} from '@/lib/post-inspections/form'

export type AnswerMap = Record<string, string>

export default function InspectionFormRenderer({
  questions,
  values,
  onChange,
  disabled = false,
  showFlagHints = false,
  renderPhoto,
  errors,
  showErrors = false,
}: {
  questions: QuestionDraft[]
  values: AnswerMap
  onChange?: (questionKey: string, value: string) => void
  disabled?: boolean
  showFlagHints?: boolean
  /** Filing-mode photo control (PR3). Absent = builder-preview placeholder. */
  renderPhoto?: (q: QuestionDraft) => React.ReactNode
  /** Per-field error messages keyed by question_key (PR5). Only shown when showErrors is true. */
  errors?: Record<string, string | null>
  /** Opt-in live inline validation (PR5). Default false keeps the builder preview (PR2) and read-only drawer (PR4) unchanged. */
  showErrors?: boolean
}) {
  const groups = groupBySection(questions)
  if (questions.length === 0) {
    return <p className="p-4 text-center text-sm text-muted-foreground">No questions yet.</p>
  }
  return (
    <div className="space-y-4">
      {groups.map((group) => (
        <section key={group.label} className="rounded-lg border bg-card">
          {group.label && (
            <h3 className="border-b px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {group.label}
            </h3>
          )}
          <div className="divide-y">
            {group.items.map(({ q }) => (
              <QuestionField
                key={q.question_key}
                q={q}
                value={values[q.question_key] ?? ''}
                onChange={(v) => onChange?.(q.question_key, v)}
                disabled={disabled}
                showFlagHints={showFlagHints}
                renderPhoto={renderPhoto}
                errors={errors}
                showErrors={showErrors}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}

function QuestionField({
  q, value, onChange, disabled, showFlagHints, renderPhoto, errors, showErrors,
}: {
  q: QuestionDraft
  value: string
  onChange: (v: string) => void
  disabled: boolean
  showFlagHints: boolean
  renderPhoto?: (q: QuestionDraft) => React.ReactNode
  errors?: Record<string, string | null>
  showErrors: boolean
}) {
  const flagged = showFlagHints && evaluateFlagRule(q.flag_rule, value)
  const error = showErrors ? (errors?.[q.question_key] ?? null) : null
  const describedById = error ? `pi-err-${q.question_key}` : undefined
  return (
    <div className="space-y-2 p-3">
      <p className="text-sm font-medium">
        {q.label || <span className="text-muted-foreground">Untitled question</span>}
        {q.required && <span className="ml-0.5 text-destructive">*</span>}
      </p>
      <AnswerControl
        q={q}
        value={value}
        onChange={onChange}
        disabled={disabled}
        renderPhoto={renderPhoto}
        invalid={!!error}
        describedById={describedById}
      />
      {flagged && q.flag_rule && (
        <p className={`text-xs font-medium ${q.flag_rule.severity === 'serious' ? 'text-destructive' : 'text-amber-600'}`}>
          ⚑ This answer would raise a {q.flag_rule.severity} finding.
        </p>
      )}
      {error && <p id={describedById} role="alert" className="text-xs text-rose-600">{error}</p>}
    </div>
  )
}

function AnswerControl({
  q, value, onChange, disabled, renderPhoto, invalid, describedById,
}: {
  q: QuestionDraft
  value: string
  onChange: (v: string) => void
  disabled: boolean
  renderPhoto?: (q: QuestionDraft) => React.ReactNode
  invalid?: boolean
  describedById?: string
}) {
  switch (q.type) {
    case 'checklist_cina':
    case 'yes_no':
    case 'choice': {
      const choices =
        q.type === 'checklist_cina' ? [...CINA_CHOICES]
        : q.type === 'yes_no' ? [...YES_NO_CHOICES]
        : (flagValueChoices(q) ?? [])
      return (
        // 44px-tall segments + 8px gaps: this is the primary one-tap control
        // on a phone, filed outdoors — touch-target minimums matter here.
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          className="flex flex-wrap justify-start gap-2"
          value={value}
          onValueChange={(v) => { if (v) onChange(v) }}
          disabled={disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={describedById}
        >
          {choices.map((c) => (
            <ToggleGroupItem
              key={c.value}
              value={c.value}
              className={cn(TAP_ALWAYS, 'rounded-full px-4 text-sm')}
            >
              {c.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      )
    }
    case 'time':
      return (
        <input
          type="time"
          className="h-11 rounded-md border bg-background px-2 text-base md:text-sm"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={invalid || undefined}
          aria-describedby={describedById}
        />
      )
    case 'number':
      return (
        <Input
          type="number"
          inputMode="numeric"
          className="h-11 max-w-[10rem]"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={invalid || undefined}
          aria-describedby={describedById}
        />
      )
    case 'short_text':
      return (
        <Input
          className="h-11"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={invalid || undefined}
          aria-describedby={describedById}
        />
      )
    case 'long_text':
      return (
        <Textarea
          rows={3}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={invalid || undefined}
          aria-describedby={describedById}
        />
      )
    case 'photo':
      if (renderPhoto) return <>{renderPhoto(q)}</>
      return (
        // tap-ok: a permanently `disabled` placeholder, not a control — the real
        // camera button is whatever `renderPhoto` supplies at the filing call site.
        <button
          type="button"
          disabled
          className="flex w-full items-center justify-center gap-2 rounded-md border border-dashed px-3 py-4 text-xs text-muted-foreground"
        >
          <Camera className="h-4 w-4" />
          Camera opens here when filing
        </button>
      )
  }
}
