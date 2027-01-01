'use client'

// What the marks of a day mean.
import { Clock, Pencil, TriangleAlert, type LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { TAP_MD } from '@/lib/ui/tap-target'

const MARKS: { shows: string; icon?: LucideIcon; means: string }[] = [
  { shows: '12, 10', means: "Counted hours, from the guard's sound-off." },
  { shows: '12', icon: Pencil, means: 'With a hand mark: filled in or changed by a person.' },
  { shows: 'x', means: 'Day off, absent or on leave.' },
  { shows: '?', means: 'The day is over and nothing is on record at any store. Never counted, never treated as off.' },
  { shows: 'other store', means: "The guard's record that day is at another store. Counts 0 here." },
  { shows: 'No End, No Start', means: 'The duty is over but half of the sound-off is missing.' },
  {
    shows: '12',
    icon: TriangleAlert,
    means: 'With a warning mark: needs a decision, and is in no total yet. A Look again day (the record changed after it was saved) ' +
      'keeps its saved hours in the total until somebody decides, unless they are above the order.',
  },
  { shows: '12', icon: Clock, means: 'With a waiting mark: somebody else must answer first. In no total yet.' },
  { shows: 'Empty', means: 'A day still to come, or a duty still running.' },
]

export default function MarksLegend() {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" className={TAP_MD}>What the marks mean</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-[70dvh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto">
        <dl className="space-y-2 text-sm">
          {MARKS.map(({ shows, icon: Icon, means }) => (
            <div key={means} className="grid grid-cols-[6rem_1fr] gap-2">
              <dt className="flex items-start gap-1 font-semibold">
                {shows}
                {Icon && <Icon aria-hidden="true" className="size-4 shrink-0" />}
              </dt>
              <dd className="min-w-0 break-words">{means}</dd>
            </div>
          ))}
        </dl>
      </PopoverContent>
    </Popover>
  )
}
