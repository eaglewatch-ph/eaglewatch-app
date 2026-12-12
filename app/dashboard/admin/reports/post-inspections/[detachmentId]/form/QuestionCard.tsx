'use client'

import { useState } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Copy, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { TAP_ICON_MD, TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  FLAG_OPERATOR_LABELS, QUESTION_TYPES, QUESTION_TYPE_META,
  flagRuleSummary, flagValueChoices,
  type FlagOperator, type QuestionDraft, type QuestionType,
} from '@/lib/post-inspections/form'

export default function QuestionCard({
  q, canEdit, isFirst, isLast, onChange, onMove, onDuplicate, onDelete,
}: {
  q: QuestionDraft
  canEdit: boolean
  isFirst: boolean
  isLast: boolean
  onChange: (next: QuestionDraft) => void
  onMove: (dir: 'up' | 'down') => void
  onDuplicate: () => void
  onDelete: () => void
}) {
  const [open, setOpen] = useState(!q.label)
  const meta = QUESTION_TYPE_META[q.type]
  const flagSummary = flagRuleSummary(q)

  const setType = (type: QuestionType) => {
    const nextMeta = QUESTION_TYPE_META[type]
    onChange({
      ...q,
      type,
      options: nextMeta.hasOptions ? (q.options.length ? q.options : ['', '']) : [],
      // Flag rules rarely survive a type change coherently — reset.
      flag_rule: null,
    })
  }

  return (
    <div className="rounded-md border bg-background">
      <div className="flex items-center gap-2 px-2 py-1.5">
        <button
          type="button"
          className={cn('flex min-w-0 flex-1 items-center gap-2 text-left', TAP_MD)}
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
        >
          {open ? <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
          <span className="truncate text-sm">
            {q.label.trim() || <span className="italic text-muted-foreground">Untitled question</span>}
            {q.required && <span className="ml-0.5 text-destructive">*</span>}
          </span>
          <Badge variant="secondary" className="shrink-0 text-[10px]">{meta.label}</Badge>
          {flagSummary && (
            <Badge variant="outline" className="hidden shrink-0 text-[10px] text-amber-700 sm:inline-flex">
              ⚑ {flagSummary}
            </Badge>
          )}
        </button>
        {canEdit && (
          <div className="flex shrink-0 items-center">
            <Button size="icon" variant="ghost" className={cn('h-7 w-7', TAP_ICON_MD)} disabled={isFirst} aria-label="Move up" onClick={() => onMove('up')}><ArrowUp className="h-4 w-4" /></Button>
            <Button size="icon" variant="ghost" className={cn('h-7 w-7', TAP_ICON_MD)} disabled={isLast} aria-label="Move down" onClick={() => onMove('down')}><ArrowDown className="h-4 w-4" /></Button>
            <Button size="icon" variant="ghost" className={cn('h-7 w-7', TAP_ICON_MD)} aria-label="Duplicate" onClick={onDuplicate}><Copy className="h-4 w-4" /></Button>
            <Button size="icon" variant="ghost" className={cn('h-7 w-7 text-destructive', TAP_ICON_MD)} aria-label="Delete question" onClick={onDelete}><Trash2 className="h-4 w-4" /></Button>
          </div>
        )}
      </div>

      {open && (
        <div className="space-y-3 border-t px-3 py-3">
          <div className="grid gap-3 sm:grid-cols-[1fr,190px]">
            <div>
              <Label htmlFor={`qlabel-${q.question_key}`} className="text-xs">Question label</Label>
              <Input
                id={`qlabel-${q.question_key}`}
                className={cn('mt-1 h-9', TAP_MD)}
                value={q.label}
                disabled={!canEdit}
                placeholder="e.g. Firearm"
                onChange={(e) => onChange({ ...q, label: e.target.value })}
              />
            </div>
            <div>
              <Label htmlFor={`qtype-${q.question_key}`} className="text-xs">Type</Label>
              <Select value={q.type} disabled={!canEdit} onValueChange={(v) => setType(v as QuestionType)}>
                <SelectTrigger id={`qtype-${q.question_key}`} className={cn(TAP_MD, 'mt-1 h-9')}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {QUESTION_TYPES.map((t) => (
                    <SelectItem key={t} value={t}>{QUESTION_TYPE_META[t].label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="mt-1 text-[11px] text-muted-foreground">{meta.hint}</p>
            </div>
          </div>

          {meta.hasOptions && (
            <div>
              <Label className="text-xs">Options</Label>
              <div className="mt-1 space-y-1.5">
                {q.options.map((opt, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <Input
                      className={cn('h-8', TAP_MD)}
                      value={opt}
                      disabled={!canEdit}
                      placeholder={`Option ${i + 1}`}
                      onChange={(e) =>
                        onChange({ ...q, options: q.options.map((o, j) => (j === i ? e.target.value : o)) })
                      }
                    />
                    {canEdit && (
                      <Button
                        size="icon" variant="ghost" className={cn('h-7 w-7 shrink-0 text-destructive', TAP_ICON_MD)}
                        aria-label={`Remove option ${i + 1}`}
                        onClick={() => onChange({ ...q, options: q.options.filter((_, j) => j !== i) })}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                ))}
                {canEdit && (
                  <Button size="sm" variant="outline" className={TAP_MD} onClick={() => onChange({ ...q, options: [...q.options, ''] })}>
                    + Add option
                  </Button>
                )}
              </div>
            </div>
          )}

          <div className="flex items-center gap-2">
            <Switch
              id={`req-${q.question_key}`}
              className={TAP_SLOP_FIXED_MD}
              checked={q.required}
              disabled={!canEdit}
              onCheckedChange={(v) => onChange({ ...q, required: v })}
            />
            <Label htmlFor={`req-${q.question_key}`} className={cn(TAP_MD, 'text-xs')}>Required</Label>
          </div>

          <FlagRuleEditor q={q} canEdit={canEdit} onChange={onChange} />
        </div>
      )}
    </div>
  )
}

function FlagRuleEditor({
  q, canEdit, onChange,
}: {
  q: QuestionDraft
  canEdit: boolean
  onChange: (next: QuestionDraft) => void
}) {
  const operators = QUESTION_TYPE_META[q.type].flagOperators
  if (operators.length === 0) {
    return <p className="text-[11px] text-muted-foreground">Flag rules aren’t available for this type.</p>
  }
  const rule = q.flag_rule
  const choices = flagValueChoices(q)
  return (
    <div className="rounded-md border border-dashed p-2.5">
      <div className="flex items-center gap-2">
        <Switch
          id={`flag-${q.question_key}`}
          className={TAP_SLOP_FIXED_MD}
          checked={!!rule}
          disabled={!canEdit}
          onCheckedChange={(v) =>
            onChange({
              ...q,
              flag_rule: v
                ? { when: operators[0], value: choices?.[0]?.value ?? 0, severity: 'warning' }
                : null,
            })
          }
        />
        <Label htmlFor={`flag-${q.question_key}`} className={cn(TAP_MD, 'text-xs font-medium')}>
          Flag rule — raise a finding when the answer matches
        </Label>
      </div>
      {rule && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Select
            value={rule.when}
            disabled={!canEdit}
            onValueChange={(v) => onChange({ ...q, flag_rule: { ...rule, when: v as FlagOperator } })}
          >
            <SelectTrigger className={cn(TAP_MD, 'h-8 w-[110px]')}><SelectValue /></SelectTrigger>
            <SelectContent>
              {operators.map((op) => (
                <SelectItem key={op} value={op}>{FLAG_OPERATOR_LABELS[op]}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {(rule.when === 'equals' || rule.when === 'not_equals') && choices ? (
            <Select
              value={String(rule.value)}
              disabled={!canEdit}
              onValueChange={(v) => onChange({ ...q, flag_rule: { ...rule, value: v } })}
            >
              <SelectTrigger className={cn(TAP_MD, 'h-8 w-[170px]')}><SelectValue placeholder="Pick a value" /></SelectTrigger>
              <SelectContent>
                {choices.map((c) => (
                  <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <Input
              type="number"
              className={cn('h-8 w-[110px]', TAP_MD)}
              value={String(rule.value)}
              disabled={!canEdit}
              onChange={(e) => onChange({ ...q, flag_rule: { ...rule, value: Number(e.target.value) } })}
            />
          )}
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={rule.severity}
            onValueChange={(v) => { if (v) onChange({ ...q, flag_rule: { ...rule, severity: v as 'warning' | 'serious' } }) }}
            disabled={!canEdit}
          >
            <ToggleGroupItem value="warning" className={cn(TAP_MD, 'h-8 px-2.5 text-xs data-[state=on]:bg-amber-100 data-[state=on]:text-amber-900')}>Warning</ToggleGroupItem>
            <ToggleGroupItem value="serious" className={cn(TAP_MD, 'h-8 px-2.5 text-xs data-[state=on]:bg-red-100 data-[state=on]:text-red-900')}>Serious</ToggleGroupItem>
          </ToggleGroup>
        </div>
      )}
    </div>
  )
}
