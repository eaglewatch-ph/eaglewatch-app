// Why the decide / record buttons are missing: the 7th-Day Duty switch is off, or it could not be read (fail closed).
import { Alert, AlertDescription } from '@/components/ui/alert'

export function SevenDaySwitchAlerts({ unread, on }: { unread: boolean; on: boolean }) {
  if (unread) return <Alert role="status"><AlertDescription>We couldn&apos;t check whether 7th-Day Duty is switched on, so recording reasons and decisions is hidden for now. Reload the page to try again.</AlertDescription></Alert>
  if (!on) return <Alert role="status"><AlertDescription>7th-Day Duty is not switched on yet. Reasons and decisions can be recorded once it is.</AlertDescription></Alert>
  return null
}
