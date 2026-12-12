'use client'

import { useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import InspectionFormRenderer, { type AnswerMap } from '@/components/post-inspections/InspectionFormRenderer'
import type { QuestionDraft } from '@/lib/post-inspections/form'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

/** Live, interactive preview in a phone frame. Answers stay local; flag
 *  rules light up as they would on filing. Nothing is ever submitted. */
export default function PhonePreview({
  name, questions,
}: {
  name: string
  questions: QuestionDraft[]
}) {
  const [values, setValues] = useState<AnswerMap>({})
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between px-1">
        <p className="text-xs font-medium text-muted-foreground">Phone preview — tap to test flag rules</p>
        <Button size="sm" variant="ghost" className={cn('h-7 px-2 text-xs', TAP_MD)} onClick={() => setValues({})}>
          <RotateCcw className="mr-1 h-3 w-3" /> Reset
        </Button>
      </div>
      <div className="mx-auto w-[330px] rounded-[2.5rem] border-[10px] border-zinc-900 bg-zinc-900 shadow-xl">
        <div className="relative h-[620px] overflow-hidden rounded-[1.9rem] bg-muted/30">
          <div className="absolute inset-x-0 top-0 z-10 flex h-6 items-center justify-center bg-background/95">
            <div className="h-4 w-24 rounded-full bg-zinc-900" />
          </div>
          <div className="h-full overflow-y-auto px-3 pb-16 pt-8">
            <div className="mb-3">
              <p className="text-sm font-semibold">{name}</p>
              <p className="text-[11px] text-muted-foreground">
                Sample duty: Tower 1 · DS · Round 2 — guard prefilled from today’s DAR
              </p>
            </div>
            <InspectionFormRenderer
              questions={questions}
              values={values}
              onChange={(k, v) => setValues((prev) => ({ ...prev, [k]: v }))}
              showFlagHints
            />
          </div>
          <div className="absolute inset-x-0 bottom-0 border-t bg-background/95 p-2.5">
            <Button className={cn('w-full', TAP_MD)} size="sm" disabled>Submit — preview only</Button>
          </div>
        </div>
      </div>
    </div>
  )
}
