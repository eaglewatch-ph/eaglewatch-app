// A person's position history on their profile; it stays after they leave. The caller renders it only for a viewer of
// supervisor records (view of Clients or of Human Resources).
import { PhtDate } from '@/components/datetime/PhtDate'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { loadPersonHistory } from '@/lib/employees/position-history'
import { tenureText } from '@/lib/employees/supervisor-periods'
import ProfilePositionHistory from './ProfilePositionHistory'

interface Props { employeeId: string; joinedOn: string | null; today: string; supervisorRecord: boolean; canEdit: boolean }

export default async function PositionHistory({ employeeId, joinedOn, today, supervisorRecord, canEdit }: Props) {
  const history = await loadPersonHistory(employeeId).catch((e: unknown) => {
    console.error('[employee-profile] could not read the position history', { employeeId, error: e })
    return null
  })
  if (!history) return <LoadFailedAlert what="the position history" />
  // Someone who never held a supervisor position has no history to show.
  if (history.periods.length === 0 && !supervisorRecord) return null

  return (
    <section aria-labelledby="position-history" className="space-y-3 rounded-lg border bg-card p-4">
      <div>
        <h3 id="position-history" className="text-sm font-semibold">Position history</h3>
        <p className="text-xs text-muted-foreground">
          {joinedOn && <>In Eaglewatch since <PhtDate ymd={joinedOn} /> · </>}Tenure: {tenureText(joinedOn, history.supervisorSince, today)}
        </p>
      </div>
      <ProfilePositionHistory employeeId={employeeId} history={{ ...history, joinedOn }} today={today} canEdit={canEdit} />
    </section>
  )
}
